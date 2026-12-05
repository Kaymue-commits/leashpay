SHELL := /bin/bash
AEVUM_RPC ?= https://rpc-test.qday.info
.PHONY: install build test test-fork check abi web serve deploy agent
install: ## Solidity libs + agent deps
	git submodule update --init --recursive
	cd agent && npm ci
build: ## Compile and check Shanghai-safe bytecode
	cd contracts && forge build
	node tools/check-shanghai.mjs contracts/out
test: ## Unit + fuzz tests, agent policy tests
	cd contracts && forge test --no-match-path 'test/fork/*' -vv
	cd agent && npm test
test-fork: ## Same flows against the real tUSD8 on a local fork of Aevum
	cd contracts && forge test --match-path 'test/fork/*' --fork-url $(AEVUM_RPC) -vv
check: build test test-fork
abi: build ## Export ABIs for the agent and web app
	for c in InvoiceBook LeashVault LeashFactory; do jq .abi contracts/out/$$c.sol/$$c.json > abi/$$c.json; done
	node scripts/web-config.mjs
serve: ## Dashboard on http://localhost:8080
	cd web && python3 -m http.server 8080
deploy: ## Deploy + run the on-chain demo (SECRETS_DIR=...)
	scripts/deploy-aevum.sh
agent: ## Run the payables agent once (VAULT, AGENT_KEY_FILE, RELAYER_KEY_FILE)
	cd agent && node src/agent.mjs
