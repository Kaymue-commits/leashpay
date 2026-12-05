// Shared plumbing for the LeashPay CLI, agent and demo: chain config, ABIs, safe tx sending,
// chunked log reads and plain-language errors.
import { readFileSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import {
  createPublicClient,
  createWalletClient,
  defineChain,
  http,
  decodeErrorResult,
  BaseError,
  ContractFunctionRevertedError,
  formatUnits,
  parseUnits,
  getAddress,
  keccak256,
  toHex,
  stringToHex,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";

const here = dirname(fileURLToPath(import.meta.url));
export const ROOT = join(here, "..", "..");

export const RPC_URL = process.env.AEVUM_RPC ?? "https://rpc-test.qday.info";
export const EXPLORER = "https://explorer-test.qday.info";
export const TUSD8 = getAddress("0x456569838f1d43009A91ebA4263147Afd7233483");
export const DECIMALS = 6;
export const MAX_LOG_RANGE = 1000n; // Aevum rejects eth_getLogs over more than 1,000 blocks

export const CHAIN_ID = Number(process.env.AEVUM_CHAIN_ID ?? 44005);
export const aevum = defineChain({
  id: CHAIN_ID,
  name: "QDay Aevum Testnet",
  nativeCurrency: { name: "QDAY", symbol: "tQDAY", decimals: 18 },
  rpcUrls: { default: { http: [RPC_URL] } },
  blockExplorers: { default: { name: "Aevum Explorer", url: EXPLORER } },
  testnet: true,
});

const abi = (name) => JSON.parse(readFileSync(join(ROOT, "abi", `${name}.json`), "utf8"));
export const vaultAbi = abi("LeashVault");
export const bookAbi = abi("InvoiceBook");
export const factoryAbi = abi("LeashFactory");
export const erc20Abi = [
  { type: "function", name: "balanceOf", stateMutability: "view", inputs: [{ name: "a", type: "address" }], outputs: [{ type: "uint256" }] },
  { type: "function", name: "approve", stateMutability: "nonpayable", inputs: [{ name: "s", type: "address" }, { name: "v", type: "uint256" }], outputs: [{ type: "bool" }] },
  { type: "function", name: "transfer", stateMutability: "nonpayable", inputs: [{ name: "to", type: "address" }, { name: "v", type: "uint256" }], outputs: [{ type: "bool" }] },
  { type: "function", name: "DOMAIN_SEPARATOR", stateMutability: "view", inputs: [], outputs: [{ type: "bytes32" }] },
];
const allErrorsAbi = [...vaultAbi, ...bookAbi].filter((x) => x.type === "error");

export const publicClient = createPublicClient({ chain: aevum, transport: http(RPC_URL, { retryCount: 4, retryDelay: 800 }) });

export function deployments() {
  const f = join(ROOT, "deployments", "aevum.json");
  return existsSync(f) ? JSON.parse(readFileSync(f, "utf8")) : {};
}

/** Load a private key from an env var or a file path env var. Never logs the key. */
export function loadAccount(envName) {
  let pk = process.env[envName];
  const file = process.env[`${envName}_FILE`];
  if (!pk && file) pk = readFileSync(file, "utf8").trim();
  if (!pk) throw new Error(`Set ${envName} or ${envName}_FILE (a TESTNET-ONLY key).`);
  if (!pk.startsWith("0x")) pk = `0x${pk}`;
  return privateKeyToAccount(pk);
}

export function walletFor(account) {
  return createWalletClient({ account, chain: aevum, transport: http(RPC_URL, { retryCount: 4, retryDelay: 800 }) });
}

export const usd = (v) => `${formatUnits(BigInt(v), DECIMALS)} tUSD8`;
export const toUnits = (s) => parseUnits(String(s), DECIMALS);
export const txLink = (h) => `${EXPLORER}/tx/${h}`;
export const addrLink = (a) => `${EXPLORER}/address/${a}`;
export const reason32 = (s) => stringToHex(s.slice(0, 31), { size: 32 });
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ------------------------------------------------------------ plain-language errors

const PLAIN = {
  NotOwner: () => "Only the vault owner can do this.",
  VaultPaused: () => "The vault is frozen by its owner (kill switch). No agent can pay until it is unfrozen.",
  UnknownSession: (a) => `Key ${a[0]} has no session on this vault.`,
  SessionIsRevoked: (a) => `The owner revoked agent key ${a[0]}.`,
  SessionExpired: (a) => `This agent session expired at ${new Date(Number(a[1]) * 1000).toISOString()}.`,
  BadSessionParams: () => "Session limits are inconsistent (need per-tx ≤ per-period ≤ total, expiry within 90 days).",
  PayeeNotVerified: (a) => `Payee ${a[0]} is not on the owner's verified list (Confirmation of Payee failed).`,
  PayeeNotAllowedForSession: (a) => `This agent may not pay ${a[1]}: not on its allowlist.`,
  OverPerTxCap: (a) => `Amount ${usd(a[0])} is above this agent's per-payment cap of ${usd(a[1])}.`,
  OverPeriodCap: (a) => `Amount ${usd(a[0])} would exceed today's budget; only ${usd(a[1])} left in this window.`,
  OverTotalCap: (a) => `Amount ${usd(a[0])} would exceed the session's lifetime budget; ${usd(a[1])} left.`,
  InvoiceNotPayable: (a) => `Invoice #${a[0]} is not open or is addressed to someone else.`,
  InvoiceAlreadyQueued: (a) => `Invoice #${a[0]} is already waiting for owner approval.`,
  NotPending: (a) => `Request #${a[0]} is not pending any more.`,
  IntentExpired: () => "The signed payment intent expired. Ask the agent to sign a fresh one.",
  BadSignature: () => "Signature does not match the agent key (or it was already used).",
  NotOpen: (a) => `Invoice #${a[0]} is no longer open.`,
  NotPayee: () => "Only the invoice issuer can cancel it.",
  NotAllowedPayer: (a) => `Invoice can only be paid by ${a[0]}.`,
  ZeroAmount: () => "Amount must be greater than zero.",
  MemoTooLong: () => "Memo is longer than 280 characters.",
  ERC20InsufficientBalance: () => "Not enough tUSD8 in the vault.",
};

/** Turn any viem error into { name, message } with a human sentence. */
export function explain(err) {
  if (err instanceof BaseError) {
    const revert = err.walk((e) => e instanceof ContractFunctionRevertedError);
    if (revert?.data?.errorName) {
      const n = revert.data.errorName;
      return { name: n, message: PLAIN[n] ? PLAIN[n](revert.data.args ?? []) : n };
    }
    const raw = err.walk((e) => typeof e?.data === "string" && e.data.startsWith("0x"));
    if (raw?.data && raw.data.length >= 10) {
      try {
        const d = decodeErrorResult({ abi: allErrorsAbi, data: raw.data });
        return { name: d.errorName, message: PLAIN[d.errorName] ? PLAIN[d.errorName](d.args ?? []) : d.errorName };
      } catch {}
    }
    if (/insufficient funds/i.test(err.message)) return { name: "NoGas", message: "The sending wallet has no tQDAY for gas. Claim some at https://faucet.qday.info" };
    return { name: err.name, message: err.shortMessage ?? err.message };
  }
  return { name: "Error", message: String(err?.message ?? err) };
}

// ------------------------------------------------------------ transactions

/**
 * Simulate, then send a legacy tx (what QDay's own tooling uses), then wait for the receipt.
 * Retries transient RPC failures; never retries a revert.
 */
export async function send(wallet, { address, abi: a, functionName, args = [], value, label, gas }) {
  const account = wallet.account;
  let request;
  if (!gas) {
    const sim = await publicClient.simulateContract({ account, address, abi: a, functionName, args, value });
    request = sim.request;
  } else {
    request = { account, address, abi: a, functionName, args, value, gas };
  }
  let hash;
  for (let attempt = 1; ; attempt++) {
    try {
      hash = await wallet.writeContract({ ...request, type: "legacy" });
      break;
    } catch (e) {
      const transient = /timeout|ECONNRESET|fetch failed|nonce too low|replacement/i.test(String(e?.message));
      if (!transient || attempt >= 4) throw e;
      await sleep(1500 * attempt);
    }
  }
  const receipt = await publicClient.waitForTransactionReceipt({ hash, timeout: 120_000, pollingInterval: 1_500, retryCount: 10 });
  const ok = receipt.status === "success";
  if (label) console.log(`${ok ? "✓" : "✗"} ${label}\n    tx ${hash}\n    ${txLink(hash)}`);
  return { hash, receipt, ok };
}

/** eth_getLogs over any range in ≤1,000-block chunks (Aevum's limit). */
export async function getLogsChunked({ address, event, args, fromBlock, toBlock }) {
  const end = toBlock ?? (await publicClient.getBlockNumber());
  const out = [];
  for (let start = BigInt(fromBlock); start <= end; start += MAX_LOG_RANGE) {
    const stop = start + MAX_LOG_RANGE - 1n > end ? end : start + MAX_LOG_RANGE - 1n;
    out.push(...(await publicClient.getLogs({ address, event, args, fromBlock: start, toBlock: stop })));
  }
  return out;
}

// ------------------------------------------------------------ EIP-712 intents (agent session keys)

export async function vaultDomain(vault) {
  return { name: "LeashVault", version: "1", chainId: aevum.id, verifyingContract: vault };
}

export const PAY_TYPES = {
  Pay: [
    { name: "session", type: "address" },
    { name: "payee", type: "address" },
    { name: "amount", type: "uint256" },
    { name: "reason", type: "bytes32" },
    { name: "nonce", type: "uint256" },
    { name: "deadline", type: "uint256" },
  ],
};
export const PAY_INVOICE_TYPES = {
  PayInvoice: [
    { name: "session", type: "address" },
    { name: "invoiceId", type: "uint256" },
    { name: "reason", type: "bytes32" },
    { name: "nonce", type: "uint256" },
    { name: "deadline", type: "uint256" },
  ],
};

export const RECEIVE_TYPES = {
  ReceiveWithAuthorization: [
    { name: "from", type: "address" },
    { name: "to", type: "address" },
    { name: "value", type: "uint256" },
    { name: "validAfter", type: "uint256" },
    { name: "validBefore", type: "uint256" },
    { name: "nonce", type: "bytes32" },
  ],
};
export const TUSD8_DOMAIN = { name: "tUSD8", version: "2", chainId: CHAIN_ID, verifyingContract: TUSD8 };

export { keccak256, toHex, getAddress };
