// The autonomous payables agent. It finds invoices addressed to its vault, reviews them, and pays
// the acceptable ones by signing an EIP-712 intent with its session key. A relayer submits the
// intent, so the agent key never needs gas and never holds funds.
import {
  publicClient,
  vaultAbi,
  bookAbi,
  getLogsChunked,
  vaultDomain,
  PAY_INVOICE_TYPES,
  PAY_TYPES,
  reason32,
  send,
  explain,
  usd,
} from "./lib.mjs";
import { decodeEventLog } from "viem";
import { reviewInvoice, llmVeto } from "./policy.mjs";

const INVOICE_CREATED = bookAbi.find((x) => x.type === "event" && x.name === "InvoiceCreated");

export async function readVault(vault) {
  const [book, owner, paused, balance] = await Promise.all([
    publicClient.readContract({ address: vault, abi: vaultAbi, functionName: "invoiceBook" }),
    publicClient.readContract({ address: vault, abi: vaultAbi, functionName: "owner" }),
    publicClient.readContract({ address: vault, abi: vaultAbi, functionName: "paused" }),
    publicClient.readContract({ address: vault, abi: vaultAbi, functionName: "balance" }),
  ]);
  return { book, owner, paused, balance };
}

export async function openInvoicesFor(vault, book, fromBlock) {
  const logs = await getLogsChunked({ address: book, event: INVOICE_CREATED, args: { payer: vault }, fromBlock });
  const out = [];
  for (const l of logs) {
    const id = l.args.invoiceId;
    const inv = await publicClient.readContract({ address: book, abi: bookAbi, functionName: "getInvoice", args: [id] });
    const queued = await publicClient.readContract({ address: vault, abi: vaultAbi, functionName: "invoiceQueued", args: [id] });
    if (inv.status === 1 && !queued) out.push({ id, ...inv, memo: l.args.memo });
  }
  return out;
}

/** Sign a PayInvoice intent with the agent's session key. */
export async function signInvoiceIntent(agentAccount, vault, invoiceId, reason, ttlSec = 600) {
  const s = await publicClient.readContract({ address: vault, abi: vaultAbi, functionName: "getSession", args: [agentAccount.address] });
  const deadline = BigInt(Math.floor(Date.now() / 1000) + ttlSec);
  const message = { session: agentAccount.address, invoiceId, reason, nonce: s.nonce, deadline };
  const signature = await agentAccount.signTypedData({ domain: await vaultDomain(vault), types: PAY_INVOICE_TYPES, primaryType: "PayInvoice", message });
  return { deadline, signature };
}

export async function signPayIntent(agentAccount, vault, payee, amount, reason, ttlSec = 600) {
  const s = await publicClient.readContract({ address: vault, abi: vaultAbi, functionName: "getSession", args: [agentAccount.address] });
  const deadline = BigInt(Math.floor(Date.now() / 1000) + ttlSec);
  const message = { session: agentAccount.address, payee, amount, reason, nonce: s.nonce, deadline };
  const signature = await agentAccount.signTypedData({ domain: await vaultDomain(vault), types: PAY_TYPES, primaryType: "Pay", message });
  return { deadline, signature };
}

/** Parse the vault's events out of a receipt into "sent" / "queued". */
export function outcome(receipt, vault) {
  for (const log of receipt.logs) {
    if (log.address.toLowerCase() !== vault.toLowerCase()) continue;
    try {
      const ev = decodeEventLog({ abi: vaultAbi, data: log.data, topics: log.topics });
      if (ev.eventName === "AgentPaid") return { kind: "sent", amount: ev.args.amount };
      if (ev.eventName === "PaymentQueued") return { kind: "queued", pendingId: ev.args.pendingId, amount: ev.args.amount };
    } catch {}
  }
  return { kind: "unknown" };
}

/**
 * One pass of the agent. `forceAttempt` simulates a compromised / prompt-injected agent that
 * ignores its own policy, to prove the vault still refuses on-chain.
 */
export async function runOnce({ vault, agentAccount, relayer, fromBlock, forceAttempt = false, broadcastReverts = false, log = console.log }) {
  const { book, paused } = await readVault(vault);
  if (paused) {
    log("Vault is frozen by the owner. Agent is idle.");
    return [];
  }
  const session = await publicClient.readContract({ address: vault, abi: vaultAbi, functionName: "getSession", args: [agentAccount.address] });
  const spendable = await publicClient.readContract({ address: vault, abi: vaultAbi, functionName: "spendableNow", args: [agentAccount.address] });
  const results = [];
  for (const inv of await openInvoicesFor(vault, book, fromBlock)) {
    const payee = await publicClient.readContract({ address: vault, abi: vaultAbi, functionName: "getPayee", args: [inv.payee] });
    const review = reviewInvoice({ memo: inv.memo, amount: inv.amount, payeeVerified: payee.verified, spendable, perTxCap: session.perTxCap });
    const veto = review.decision === "pay" ? await llmVeto({ memo: inv.memo, amount: usd(inv.amount), payee: payee.name }) : null;
    log(`\nInvoice #${inv.id}: ${usd(inv.amount)} to ${payee.verified ? `"${payee.name}"` : inv.payee} — memo: ${JSON.stringify(inv.memo)}`);
    if (review.decision === "skip" || veto?.veto) {
      log(`  policy: SKIP (${[...review.flags, veto?.why].filter(Boolean).join("; ")})`);
      if (!forceAttempt) {
        results.push({ invoiceId: inv.id, kind: "skipped", flags: review.flags });
        continue;
      }
      log("  forceAttempt=true: acting like a compromised agent and trying anyway…");
    } else {
      log(`  policy: PAY (${inv.amount > session.reviewAbove ? "above review threshold, will queue for owner" : "auto-pay"})`);
    }
    const reason = reason32(`inv-${inv.id}`);
    const { deadline, signature } = await signInvoiceIntent(agentAccount, vault, inv.id, reason);
    try {
      const r = await send(relayer, {
        address: vault,
        abi: vaultAbi,
        functionName: "payInvoiceBySig",
        args: [agentAccount.address, inv.id, reason, deadline, signature],
        label: `relay agent intent for invoice #${inv.id}`,
      });
      const o = outcome(r.receipt, vault);
      log(`  result: ${o.kind}${o.pendingId !== undefined ? ` (pending #${o.pendingId})` : ""}`);
      results.push({ invoiceId: inv.id, hash: r.hash, ...o });
    } catch (e) {
      const x = explain(e);
      log(`  vault refused: ${x.name} — ${x.message}`);
      const res = { invoiceId: inv.id, kind: "refused", error: x };
      if (broadcastReverts) {
        // Land the refused attempt on-chain anyway so the rejection is publicly auditable.
        const r = await send(relayer, {
          address: vault, abi: vaultAbi, functionName: "payInvoiceBySig",
          args: [agentAccount.address, inv.id, reason, deadline, signature], gas: 400_000n,
          label: `(evidence) refused attempt on invoice #${inv.id} — expected to revert`,
        });
        res.hash = r.hash;
      }
      results.push(res);
    }
  }
  return results;
}
