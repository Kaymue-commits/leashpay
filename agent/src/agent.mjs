#!/usr/bin/env node
// Run the payables agent: `node src/agent.mjs [--watch] [--force]`
// Env: VAULT, AGENT_KEY(_FILE) (session key, signs only), RELAYER_KEY(_FILE) (pays gas), FROM_BLOCK
import { loadAccount, walletFor, deployments, sleep, getAddress } from "./lib.mjs";
import { runOnce } from "./agentCore.mjs";

const d = deployments();
const vault = getAddress(process.env.VAULT ?? d.demoVault);
const agentAccount = loadAccount("AGENT_KEY");
const relayer = walletFor(loadAccount("RELAYER_KEY"));
const fromBlock = BigInt(process.env.FROM_BLOCK ?? d.deployBlock ?? 0);
const watch = process.argv.includes("--watch");
const forceAttempt = process.argv.includes("--force");

console.log(`LeashPay agent ${agentAccount.address} on vault ${vault}${watch ? " (watching every 15s)" : ""}`);
do {
  try {
    await runOnce({ vault, agentAccount, relayer, fromBlock, forceAttempt });
  } catch (e) {
    console.error("pass failed, will retry:", e.shortMessage ?? e.message);
  }
  if (watch) await sleep(15_000);
} while (watch);
