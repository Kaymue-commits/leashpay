#!/usr/bin/env node
// LeashPay command line for owners and merchants.
//   node src/cli.mjs status [vault]
//   node src/cli.mjs create-vault                       (OWNER_KEY)
//   node src/cli.mjs deposit <vault> <amount>           (OWNER_KEY: approve + deposit)
//   node src/cli.mjs verify-payee <vault> <addr> <name> (OWNER_KEY)
//   node src/cli.mjs grant <vault> <agent> <perTx> <perDay> <total> <reviewAbove> <days> [label]
//   node src/cli.mjs allow <vault> <agent> <payee>      (OWNER_KEY)
//   node src/cli.mjs revoke|pause|unpause <vault> [agent]
//   node src/cli.mjs approve|reject <vault> <pendingId>
//   node src/cli.mjs invoice <payerVault> <amount> <memo>   (MERCHANT_KEY)
import { decodeEventLog } from "viem";
import {
  publicClient, walletFor, loadAccount, deployments, vaultAbi, bookAbi, factoryAbi, erc20Abi, TUSD8,
  send, explain, usd, toUnits, addrLink, getAddress,
} from "./lib.mjs";

const [cmd, ...a] = process.argv.slice(2);
const d = deployments();
const V = (x) => getAddress(x ?? d.demoVault);
const owner = () => walletFor(loadAccount("OWNER_KEY"));
const call = (w, address, abi, functionName, args, label) => send(w, { address, abi, functionName, args, label });

async function status(vault) {
  const rd = (functionName, args = []) => publicClient.readContract({ address: vault, abi: vaultAbi, functionName, args });
  const [owner_, paused, bal, keys, nPending] = await Promise.all([rd("owner"), rd("paused"), rd("balance"), rd("sessionKeys"), rd("pendingCount")]);
  console.log(`Vault ${vault}\n  ${addrLink(vault)}\n  owner ${owner_}\n  balance ${usd(bal)}${paused ? "\n  ⚠ FROZEN" : ""}`);
  for (const k of keys) {
    const s = await rd("getSession", [k]);
    const left = await rd("spendableNow", [k]);
    const st = s.revoked ? "revoked" : Number(s.validUntil) * 1000 < Date.now() ? "expired" : "active";
    console.log(`  agent ${k} "${s.label}" [${st}] spendable now ${usd(left)} | per-tx ${usd(s.perTxCap)} per-window ${usd(s.periodCap)} total ${usd(s.totalSpent)}/${usd(s.totalCap)} review>${usd(s.reviewAbove)} until ${new Date(Number(s.validUntil) * 1000).toISOString()}`);
  }
  for (let i = 0n; i < nPending; i++) {
    const p = await rd("getPending", [i]);
    console.log(`  request #${i} ${["", "PENDING", "approved", "rejected"][p.state]} ${usd(p.amount)} → ${p.payee}${p.invoiceId ? ` (invoice #${p.invoiceId})` : ""}`);
  }
}

try {
  switch (cmd) {
    case "status": await status(V(a[0])); break;
    case "create-vault": {
      const r = await call(owner(), getAddress(d.factory), factoryAbi, "createVault", [], "create vault");
      const l = r.receipt.logs.find((x) => x.address.toLowerCase() === d.factory.toLowerCase());
      console.log("vault", decodeEventLog({ abi: factoryAbi, data: l.data, topics: l.topics }).args.vault);
      break;
    }
    case "deposit": {
      const w = owner(), amt = toUnits(a[1]);
      await call(w, TUSD8, erc20Abi, "approve", [V(a[0]), amt], `approve ${usd(amt)}`);
      await call(w, V(a[0]), vaultAbi, "deposit", [amt], `deposit ${usd(amt)}`);
      break;
    }
    case "verify-payee": await call(owner(), V(a[0]), vaultAbi, "verifyPayee", [getAddress(a[1]), a.slice(2).join(" ")], "verify payee"); break;
    case "grant": {
      const [vault, agent, perTx, perDay, total, review, days, ...label] = a;
      const p = { validUntil: BigInt(Math.floor(Date.now() / 1000) + Number(days) * 86400), period: 86400, perTxCap: toUnits(perTx), periodCap: toUnits(perDay), totalCap: toUnits(total), reviewAbove: toUnits(review), restrictPayees: false, label: label.join(" ") || "agent" };
      await call(owner(), V(vault), vaultAbi, "grantSession", [getAddress(agent), p], "grant session");
      break;
    }
    case "allow": await call(owner(), V(a[0]), vaultAbi, "setSessionPayee", [getAddress(a[1]), getAddress(a[2]), true], "allow payee"); break;
    case "revoke": await call(owner(), V(a[0]), vaultAbi, "revokeSession", [getAddress(a[1])], "revoke session"); break;
    case "pause": await call(owner(), V(a[0]), vaultAbi, "pause", [], "freeze vault"); break;
    case "unpause": await call(owner(), V(a[0]), vaultAbi, "unpause", [], "unfreeze vault"); break;
    case "approve": await call(owner(), V(a[0]), vaultAbi, "approvePending", [BigInt(a[1])], "approve"); break;
    case "reject": await call(owner(), V(a[0]), vaultAbi, "rejectPending", [BigInt(a[1])], "reject"); break;
    case "invoice": await call(walletFor(loadAccount("MERCHANT_KEY")), getAddress(d.invoiceBook), bookAbi, "createInvoice", [V(a[0]), toUnits(a[1]), 0n, a.slice(2).join(" ")], "create invoice"); break;
    default: console.log("Commands: status, create-vault, deposit, verify-payee, grant, allow, revoke, pause, unpause, approve, reject, invoice");
  }
} catch (e) {
  const x = explain(e);
  console.error(`✗ ${x.name}: ${x.message}`);
  process.exit(1);
}
