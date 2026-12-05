// LeashPay dashboard. Plain ES modules + viem, no build step. Works read-only without a wallet.
import {
  createPublicClient, createWalletClient, custom, http, defineChain, formatUnits, parseUnits, getAddress,
  isAddress, decodeErrorResult, BaseError, ContractFunctionRevertedError, keccak256, toBytes,
} from "https://esm.sh/viem@2.58.10";
import CONFIG from "./config.js";

const qs = new URLSearchParams(location.search);
const RPC = qs.get("rpc") ?? CONFIG.rpc;
const CHAIN_ID = Number(qs.get("chain") ?? CONFIG.chainId);
const EXPLORER = CONFIG.explorer;
const TUSD8 = getAddress(CONFIG.tusd8);
const MAX_RANGE = 1000n;
const chain = defineChain({
  id: CHAIN_ID, name: "QDay Aevum Testnet",
  nativeCurrency: { name: "QDAY", symbol: "tQDAY", decimals: 18 },
  rpcUrls: { default: { http: [RPC] } }, blockExplorers: { default: { name: "Explorer", url: EXPLORER } }, testnet: true,
});
const pc = createPublicClient({ chain, transport: http(RPC, { retryCount: 3 }) });
const [vaultAbi, bookAbi, factoryAbi] = await Promise.all(
  ["LeashVault", "InvoiceBook", "LeashFactory"].map((n) => fetch(`./abi/${n}.json`).then((r) => r.json())),
);
const erc20Abi = [
  { type: "function", name: "approve", stateMutability: "nonpayable", inputs: [{ name: "s", type: "address" }, { name: "v", type: "uint256" }], outputs: [{ type: "bool" }] },
  { type: "function", name: "allowance", stateMutability: "view", inputs: [{ name: "o", type: "address" }, { name: "s", type: "address" }], outputs: [{ type: "uint256" }] },
];
const errorsAbi = [...vaultAbi, ...bookAbi].filter((x) => x.type === "error");

const $ = (id) => document.getElementById(id);
const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text !== undefined) e.textContent = text; return e; };
const usd = (v) => `${formatUnits(BigInt(v), 6)} tUSD8`;
const units = (s) => parseUnits(String(s || "0"), 6);
const short = (a) => `${a.slice(0, 6)}…${a.slice(-4)}`;
const txUrl = (h) => `${EXPLORER}/tx/${h}`;
const addrUrl = (a) => `${EXPLORER}/address/${a}`;
const link = (href, text) => { const a = el("a", "", text); a.href = href; a.target = "_blank"; a.rel = "noopener"; return a; };

const state = { vault: null, owner: null, account: null, wallet: null, book: getAddress(CONFIG.invoiceBook || "0x0000000000000000000000000000000000000000"), fromBlock: BigInt(qs.get("from") ?? CONFIG.deployBlock ?? 0) };

// ------------------------------------------------------------ status + errors

const PLAIN = {
  NotOwner: () => "Only the vault owner can do this. Connect the owner wallet.",
  VaultPaused: () => "The vault is frozen. Unfreeze it first.",
  UnknownSession: () => "That key has no session on this vault.",
  SessionIsRevoked: () => "That agent key was revoked.",
  SessionExpired: () => "That agent session has expired.",
  BadSessionParams: () => "Limits must satisfy per payment ≤ per day ≤ lifetime, and expiry within 90 days.",
  PayeeNotVerified: () => "That payee is not verified yet.",
  NotPending: () => "This request was already handled.",
  NotOpen: () => "The invoice is no longer open (paid or cancelled), so it can't be paid.",
  ZeroAmount: () => "Enter an amount above zero.",
  MemoTooLong: () => "Memo must be 280 characters or fewer.",
  ERC20InsufficientBalance: () => "Not enough tUSD8.",
};
function explain(e) {
  if (e instanceof BaseError) {
    const r = e.walk((x) => x instanceof ContractFunctionRevertedError);
    if (r?.data?.errorName) return PLAIN[r.data.errorName]?.() ?? r.data.errorName;
    const raw = e.walk((x) => typeof x?.data === "string" && x.data.startsWith("0x"));
    if (raw?.data?.length >= 10) { try { const d = decodeErrorResult({ abi: errorsAbi, data: raw.data }); return PLAIN[d.errorName]?.() ?? d.errorName; } catch {} }
    if (/User rejected|denied/i.test(e.message)) return "You cancelled the request in your wallet.";
    if (/insufficient funds/i.test(e.message)) return "Your wallet needs a little tQDAY for gas. Claim it at faucet.qday.info.";
    return e.shortMessage ?? e.message;
  }
  return e?.message ?? String(e);
}
function status(msg, kind = "", href) {
  const s = $("status"); s.className = `status ${kind}`; s.textContent = msg;
  if (href) { s.append(" "); s.append(link(href, "View on explorer ↗")); }
}

// ------------------------------------------------------------ wallet

async function connect() {
  if (!window.ethereum) return status("No browser wallet found. Install MetaMask or Rabby, or use the read-only view.", "err");
  try {
    const [addr] = await window.ethereum.request({ method: "eth_requestAccounts" });
    const hex = `0x${CHAIN_ID.toString(16)}`;
    try { await window.ethereum.request({ method: "wallet_switchEthereumChain", params: [{ chainId: hex }] }); }
    catch { await window.ethereum.request({ method: "wallet_addEthereumChain", params: [{ chainId: hex, chainName: chain.name, nativeCurrency: chain.nativeCurrency, rpcUrls: [RPC], blockExplorerUrls: [EXPLORER] }] }); }
    state.account = getAddress(addr);
    state.wallet = createWalletClient({ account: state.account, chain, transport: custom(window.ethereum) });
    $("connect").textContent = short(state.account);
    $("createVault").disabled = false; $("createVault").title = "";
    await loadMyVaults(); applyPermissions();
  } catch (e) { status(explain(e), "err"); }
}

async function tx(label, { address, abi, functionName, args = [] }) {
  if (!state.wallet) { status("Connect a wallet first.", "err"); return null; }
  try {
    status(`${label}: checking…`);
    const { request } = await pc.simulateContract({ account: state.account, address, abi, functionName, args });
    status(`${label}: confirm in your wallet…`);
    const hash = await state.wallet.writeContract({ ...request, type: "legacy" });
    status(`${label}: submitted, waiting for confirmation…`, "", txUrl(hash));
    const rc = await pc.waitForTransactionReceipt({ hash, pollingInterval: 1500, timeout: 120_000 });
    if (rc.status !== "success") throw new Error("Transaction reverted on-chain.");
    status(`${label}: confirmed in block ${rc.blockNumber}.`, "ok", txUrl(hash));
    await refresh();
    return rc;
  } catch (e) { status(`${label} failed: ${explain(e)}`, "err"); return null; }
}

function applyPermissions() {
  const isOwner = state.account && state.owner && state.account.toLowerCase() === state.owner.toLowerCase();
  document.querySelectorAll(".owner-only").forEach((b) => { b.disabled = !isOwner; b.title = isOwner ? "" : "Owner wallet only"; });
  document.querySelectorAll(".needs-wallet").forEach((b) => { b.disabled = !state.account || !state.vault; b.title = state.account ? "" : "Connect a wallet first"; });
}

// ------------------------------------------------------------ reads

const rv = (functionName, args = []) => pc.readContract({ address: state.vault, abi: vaultAbi, functionName, args });
async function logs(address, eventName, abi, args) {
  const event = abi.find((x) => x.type === "event" && x.name === eventName);
  const end = await pc.getBlockNumber();
  const out = [];
  for (let s = state.fromBlock; s <= end; s += MAX_RANGE) {
    const e = s + MAX_RANGE - 1n > end ? end : s + MAX_RANGE - 1n;
    out.push(...(await pc.getLogs({ address, event, args, fromBlock: s, toBlock: e })));
  }
  return out;
}

async function loadMyVaults() {
  if (!CONFIG.factory || !state.account) return;
  const vs = await pc.readContract({ address: CONFIG.factory, abi: factoryAbi, functionName: "vaultsOf", args: [state.account] });
  const sel = $("myVaults"); sel.replaceChildren();
  if (!vs.length) return sel.classList.add("hidden");
  sel.append(el("option", "", "My vaults…"));
  vs.forEach((v) => { const o = el("option", "", short(v)); o.value = v; sel.append(o); });
  sel.classList.remove("hidden");
}

async function refresh() {
  if (!state.vault) return;
  try {
    const [owner, paused, bal, keys, n, book] = await Promise.all([rv("owner"), rv("paused"), rv("balance"), rv("sessionKeys"), rv("pendingCount"), rv("invoiceBook")]);
    state.owner = owner; state.book = book;
    $("balance").textContent = usd(bal);
    $("frozen").textContent = paused ? "❄ Frozen" : "● Live";
    $("frozen").style.color = paused ? "var(--danger)" : "var(--accent)";
    $("owner").replaceChildren(link(addrUrl(owner), owner));
    await Promise.all([renderAgents(keys), renderPending(n), renderPayees(), renderInvoices(), renderActivity()]);
    applyPermissions();
  } catch (e) { status(`Could not read this vault: ${explain(e)}`, "err"); }
}

async function renderAgents(keys) {
  const box = $("agents"); box.replaceChildren();
  if (!keys.length) box.append(el("div", "card empty", "No agent keys yet. Grant one below."));
  for (const k of keys) {
    const [s, left] = await Promise.all([rv("getSession", [k]), rv("spendableNow", [k])]);
    const expired = Number(s.validUntil) * 1000 < Date.now();
    const st = s.revoked ? "revoked" : expired ? "expired" : "active";
    const c = el("div", "card agent");
    const h = el("h3", "", s.label || "agent"); h.append(el("span", `st ${st}`, st)); c.append(h);
    const m = el("div", "meta mono"); m.append(link(addrUrl(k), k)); c.append(m);
    const lim = el("div", "limits");
    for (const [label, v] of [["Spendable now", usd(left)], ["Per payment ≤", usd(s.perTxCap)], ["Ask owner above", usd(s.reviewAbove)], ["Expires", new Date(Number(s.validUntil) * 1000).toLocaleString()]]) {
      const d = el("div", "", label); d.prepend(el("b", "", v)); lim.append(d);
    }
    c.append(lim);
    const winStart = Number(s.periodStart), winOver = Date.now() / 1000 >= winStart + Number(s.period);
    const spentWin = winOver ? 0n : s.spentInPeriod;
    for (const [label, used, cap] of [["Today", spentWin, s.periodCap], ["Lifetime", s.totalSpent, s.totalCap]]) {
      c.append(el("div", "muted", `${label}: ${usd(used)} of ${usd(cap)}`));
      const bar = el("div", "bar"), fill = el("div"); fill.style.width = `${cap ? Number((used * 100n) / cap) : 0}%`; bar.append(fill); c.append(bar);
    }
    if (s.restrictPayees) c.append(el("div", "muted", "Restricted to its own payee allowlist."));
    if (!s.revoked) {
      const b = el("button", "btn danger sm owner-only", "Revoke now");
      b.onclick = () => confirm(`Revoke ${s.label}? It stops working immediately.`) && tx("Revoke agent key", { address: state.vault, abi: vaultAbi, functionName: "revokeSession", args: [k] });
      c.append(b);
    }
    box.append(c);
  }
}

async function renderPending(n) {
  const box = $("pending"); box.replaceChildren();
  let open = 0;
  const memos = new Map();
  for (let i = n - 1n; i >= 0n && i >= n - 50n; i--) {
    const p = await rv("getPending", [i]);
    const payee = await rv("getPayee", [p.payee]);
    const c = el("div", "card");
    const label = ["", "Waiting for you", "Approved", "Rejected"][p.state];
    const h = el("h3", "", `Request #${i}: ${usd(p.amount)} to ${payee.name || short(p.payee)}`); h.append(el("span", `st ${p.state === 1 ? "pending" : p.state === 2 ? "active" : "revoked"}`, label)); c.append(h);
    const meta = el("div", "meta"); meta.append(`From agent ${short(p.session)} · ${new Date(Number(p.createdAt) * 1000).toLocaleString()}`);
    if (p.invoiceId) meta.append(` · invoice #${p.invoiceId}`);
    c.append(meta);
    if (p.invoiceId) {
      if (!memos.has(p.invoiceId)) memos.set(p.invoiceId, await pc.readContract({ address: state.book, abi: bookAbi, functionName: "memoOf", args: [p.invoiceId] }));
      c.append(el("div", "memo", memos.get(p.invoiceId)));
    }
    if (p.state === 1) {
      open++;
      const row = el("div", "row");
      const a = el("button", "btn primary sm owner-only", "Approve & pay"); a.onclick = () => tx(`Approve request #${i}`, { address: state.vault, abi: vaultAbi, functionName: "approvePending", args: [i] });
      const r = el("button", "btn danger sm owner-only", "Reject"); r.onclick = () => tx(`Reject request #${i}`, { address: state.vault, abi: vaultAbi, functionName: "rejectPending", args: [i] });
      row.append(a, r); c.append(row);
    }
    box.append(c);
  }
  if (n === 0n) box.append(el("div", "card empty", "Nothing waiting. Payments above an agent's review threshold will appear here."));
  $("pendingBadge").textContent = open; $("pendingBadge").classList.toggle("hidden", open === 0);
}

async function renderPayees() {
  const box = $("payees"); box.replaceChildren();
  const seen = new Map();
  for (const l of await logs(state.vault, "PayeeVerified", vaultAbi)) seen.set(l.args.payee, true);
  for (const l of await logs(state.vault, "PayeeRemoved", vaultAbi)) seen.set(l.args.payee, false);
  let any = false;
  for (const [addr] of seen) {
    const p = await rv("getPayee", [addr]);
    if (!p.verified) continue;
    any = true;
    const it = el("div", "item"); const left = el("div"); left.append(el("div", "", p.name)); const m = el("div", "meta mono"); m.append(link(addrUrl(addr), addr)); left.append(m);
    it.append(left, el("div", "meta", `verified ${new Date(Number(p.verifiedAt) * 1000).toLocaleDateString()}`));
    box.append(it);
  }
  if (!any) box.append(el("div", "empty", "No verified payees yet."));
}

async function renderInvoices() {
  const box = $("invoices"); box.replaceChildren();
  const ls = (await logs(state.book, "InvoiceCreated", bookAbi, { payer: state.vault })).reverse().slice(0, 30);
  for (const l of ls) {
    const inv = await pc.readContract({ address: state.book, abi: bookAbi, functionName: "getInvoice", args: [l.args.invoiceId] });
    const payee = await rv("getPayee", [inv.payee]);
    const it = el("div", "item"); const left = el("div");
    left.append(el("div", "", `#${l.args.invoiceId} · ${usd(inv.amount)} · ${payee.verified ? payee.name : "unverified issuer " + short(inv.payee)}`));
    left.append(el("div", "memo", l.args.memo));
    const stName = ["", "open", "paid", "cancelled"][inv.status];
    it.append(left, el("span", `st ${inv.status === 2 ? "active" : inv.status === 1 ? "pending" : "revoked"}`, stName));
    box.append(it);
  }
  if (!ls.length) box.append(el("div", "empty", "No invoices addressed to this vault yet."));
}

const DESCRIBE = {
  Deposited: (a) => `Deposit ${usd(a.amount)}${a.viaAuthorization ? " (gasless EIP-3009)" : ""}`,
  Withdrawn: (a) => `Owner withdrew ${usd(a.amount)}`,
  PayeeVerified: (a) => `Payee verified: ${a.name}`,
  PayeeRemoved: (a) => `Payee removed ${short(a.payee)}`,
  SessionGranted: (a) => `Agent key granted "${a.label}" (≤ ${usd(a.perTxCap)} per payment, ≤ ${usd(a.periodCap)} per day)`,
  SessionPayeeSet: (a) => `Agent ${short(a.key)} ${a.allowed ? "may" : "may not"} pay ${short(a.payee)}`,
  SessionRevoked: (a) => `Agent key revoked ${short(a.key)}`,
  AgentPaid: (a, nm) => `Paid ${usd(a.amount)} to ${nm(a.payee)}${a.invoiceId ? ` (invoice #${a.invoiceId})` : ""}${a.relayed ? " · gasless intent" : ""}`,
  PaymentQueued: (a, nm) => `Queued for approval: ${usd(a.amount)} to ${nm(a.payee)} (request #${a.pendingId})`,
  PendingApproved: (a) => `Owner approved request #${a.pendingId}`,
  PendingRejected: (a) => `Owner rejected request #${a.pendingId}`,
  Paused: () => "Vault frozen (kill switch)",
  Unpaused: () => "Vault unfrozen",
};
async function renderActivity() {
  const box = $("activity"); box.replaceChildren();
  const end = await pc.getBlockNumber();
  const all = [];
  for (let s = state.fromBlock; s <= end; s += MAX_RANGE) {
    const e = s + MAX_RANGE - 1n > end ? end : s + MAX_RANGE - 1n;
    all.push(...(await pc.getContractEvents({ address: state.vault, abi: vaultAbi, fromBlock: s, toBlock: e })));
  }
  all.reverse();
  const names = new Map();
  for (const l of all.slice(0, 100)) {
    const pa = l.args?.payee;
    if (pa && !names.has(pa)) names.set(pa, (await rv("getPayee", [pa])).name);
  }
  const nm = (a) => names.get(a) || short(a);
  for (const l of all.slice(0, 100)) {
    const it = el("div", "item");
    it.append(el("div", "", DESCRIBE[l.eventName]?.(l.args, nm) ?? l.eventName));
    const m = el("div", "meta"); m.append(`block ${l.blockNumber} · `); m.append(link(txUrl(l.transactionHash), short(l.transactionHash))); it.append(m);
    box.append(it);
  }
  if (!all.length) box.append(el("div", "empty", "No activity yet."));
}

// ------------------------------------------------------------ actions

async function openVault(addr) {
  if (!isAddress(addr)) return status("That is not a valid address.", "err");
  state.vault = getAddress(addr);
  $("vaultAddr").value = state.vault;
  { const u = new URLSearchParams(location.search); u.set("vault", state.vault); history.replaceState(null, "", `?${u}`); }
  status("Loading vault from Aevum…");
  await refresh();
  if (!$("status").classList.contains("err")) $("status").className = "status hidden";
}

const PRESETS = { micro: [0.5, 1, 3, 0.25, 1], ops: [1, 2, 5, 0.5, 7], vendor: [5, 10, 30, 3, 30] };
document.querySelectorAll("[data-preset]").forEach((b) => (b.onclick = () => {
  const [t, d, tot, r, days] = PRESETS[b.dataset.preset];
  $("gTx").value = t; $("gDay").value = d; $("gTotal").value = tot; $("gReview").value = r; $("gDays").value = days;
}));
document.querySelectorAll(".tabs button").forEach((b) => (b.onclick = () => {
  document.querySelectorAll(".tabs button").forEach((x) => x.classList.toggle("active", x === b));
  document.querySelectorAll(".tab").forEach((t) => t.classList.toggle("hidden", t.id !== `tab-${b.dataset.tab}`));
}));

$("connect").onclick = connect;
$("loadVault").onclick = () => openVault($("vaultAddr").value.trim());
$("myVaults").onchange = (e) => e.target.value.startsWith("0x") && openVault(e.target.value);
$("createVault").onclick = async () => {
  const rc = await tx("Create vault", { address: CONFIG.factory, abi: factoryAbi, functionName: "createVault" });
  if (rc) { await loadMyVaults(); const vs = await pc.readContract({ address: CONFIG.factory, abi: factoryAbi, functionName: "vaultsOf", args: [state.account] }); openVault(vs[vs.length - 1]); }
};
$("freeze").onclick = () => tx("Freeze vault", { address: state.vault, abi: vaultAbi, functionName: "pause" });
$("unfreeze").onclick = () => tx("Unfreeze vault", { address: state.vault, abi: vaultAbi, functionName: "unpause" });
$("deposit").onclick = async () => {
  const amt = units($("depAmt").value);
  const allowance = await pc.readContract({ address: TUSD8, abi: erc20Abi, functionName: "allowance", args: [state.account, state.vault] });
  if (allowance < amt && !(await tx("Step 1/2 · approve tUSD8", { address: TUSD8, abi: erc20Abi, functionName: "approve", args: [state.vault, amt] }))) return;
  await tx("Step 2/2 · deposit", { address: state.vault, abi: vaultAbi, functionName: "deposit", args: [amt] });
};
$("withdraw").onclick = () => tx("Withdraw", { address: state.vault, abi: vaultAbi, functionName: "withdraw", args: [state.account, units($("wdAmt").value)] });
$("grant").onclick = () => {
  const key = $("gKey").value.trim();
  if (!isAddress(key)) return status("Agent address is not valid.", "err");
  const p = { validUntil: BigInt(Math.floor(Date.now() / 1000) + Number($("gDays").value) * 86400), period: 86400, perTxCap: units($("gTx").value), periodCap: units($("gDay").value), totalCap: units($("gTotal").value), reviewAbove: units($("gReview").value), restrictPayees: $("gRestrict").checked, label: $("gLabel").value || "agent" };
  tx("Grant agent key", { address: state.vault, abi: vaultAbi, functionName: "grantSession", args: [getAddress(key), p] });
};
$("verify").onclick = () => {
  const a = $("pAddr").value.trim();
  if (!isAddress(a) || !$("pName").value.trim()) return status("Enter a valid address and the payee's registered name.", "err");
  tx("Verify payee", { address: state.vault, abi: vaultAbi, functionName: "verifyPayee", args: [getAddress(a), $("pName").value.trim()] });
};
$("cop").onclick = async () => {
  const a = $("cAddr").value.trim(), out = $("copResult");
  if (!isAddress(a) || !state.vault) { out.textContent = "Open a vault and enter a valid address."; return; }
  const [verified, match] = await rv("confirmPayee", [getAddress(a), $("cName").value.trim()]);
  const p = await rv("getPayee", [getAddress(a)]);
  out.style.color = match ? "var(--accent)" : verified ? "var(--warn)" : "var(--danger)";
  out.textContent = match ? "✓ Match: this address belongs to that name." : verified ? `⚠ Close but different: this address is verified as "${p.name}".` : "✗ Not verified: do not pay this address.";
};
$("invoice").onclick = () => tx("Issue invoice", { address: state.book, abi: bookAbi, functionName: "createInvoice", args: [state.vault, units($("iAmt").value), 0n, $("iMemo").value] });
if (CONFIG.repo) $("repoLink").href = CONFIG.repo;

// network pill
(async function tick() {
  try { const [id, bn] = await Promise.all([pc.getChainId(), pc.getBlockNumber()]); const ok = id === CHAIN_ID; $("net").textContent = ok ? `Aevum · block ${bn}` : `wrong chain ${id}`; $("net").className = `pill ${ok ? "ok" : "bad"}`; }
  catch { $("net").textContent = "RPC unreachable"; $("net").className = "pill bad"; }
  setTimeout(tick, 10_000);
})();
window.ethereum?.on?.("accountsChanged", () => connect());

applyPermissions();
const start = qs.get("vault") ?? CONFIG.demoVault;
if (start) openVault(start);
