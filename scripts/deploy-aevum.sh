#!/usr/bin/env bash
# Deploy InvoiceBook + LeashFactory to Aevum testnet, run the on-chain demo, and refresh the web config.
# Keys are read from files (TESTNET ONLY) and never echoed.
#   SECRETS_DIR=/path/to/dir-with-owner.key,agent.key,merchant.key,stranger.key scripts/deploy-aevum.sh
set -euo pipefail
cd "$(dirname "$0")/.."
: "${SECRETS_DIR:?set SECRETS_DIR}"
export PATH="$HOME/.foundry/bin:$PATH"
RPC=${AEVUM_RPC:-https://rpc-test.qday.info}
test "$(cast chain-id --rpc-url "$RPC")" = "44005" || { echo "RPC is not Aevum testnet (44005)"; exit 1; }
OWNER=$(cat "$SECRETS_DIR/owner.addr")
echo "Owner $OWNER: $(cast balance "$OWNER" --ether --rpc-url "$RPC") tQDAY, $(cast call 0x456569838f1d43009A91ebA4263147Afd7233483 'balanceOf(address)(uint256)' "$OWNER" --rpc-url "$RPC") tUSD8 units"

if [ ! -s deployments/aevum.json ] || [ "${REDEPLOY:-0}" = "1" ]; then
  BLOCK=$(cast block-number --rpc-url "$RPC")
  (cd contracts && forge script script/Deploy.s.sol --rpc-url "$RPC" --broadcast --legacy --slow \
     --private-key "$(cat "$SECRETS_DIR/owner.key")" 2>&1 | grep -vi "private" | tail -25)
  RUN=contracts/broadcast/Deploy.s.sol/44005/run-latest.json
  node -e '
    const r=require("./'"$RUN"'"); const c={}; const tx={};
    for (const t of r.transactions) if (t.transactionType==="CREATE") { c[t.contractName]=t.contractAddress; tx[t.contractName]=t.hash; }
    const out={chainId:44005, invoiceBook:c.InvoiceBook, factory:c.LeashFactory, deployTx:tx, deployBlock:'"$BLOCK"', tusd8:"0x456569838f1d43009A91ebA4263147Afd7233483"};
    require("fs").mkdirSync("deployments",{recursive:true});
    require("fs").writeFileSync("deployments/aevum.json", JSON.stringify(out,null,2)+"\n"); console.log(out);'
fi

export OWNER_KEY_FILE="$SECRETS_DIR/owner.key" AGENT_KEY_FILE="$SECRETS_DIR/agent.key" \
       MERCHANT_KEY_FILE="$SECRETS_DIR/merchant.key" STRANGER_KEY_FILE="$SECRETS_DIR/stranger.key"
(cd agent && node src/demo.mjs)
node scripts/web-config.mjs
