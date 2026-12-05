# Third-party code and licenses

| Component | Where | License |
|---|---|---|
| OpenZeppelin Contracts v5.1.0 (SafeERC20, EIP712, ECDSA, ReentrancyGuard) | `contracts/lib/openzeppelin-contracts` (git submodule) | MIT |
| forge-std v1.9.6 | `contracts/lib/forge-std` (git submodule) | MIT / Apache-2.0 |
| `MockUSD8.sol` (local tUSD8 stand-in for tests) | `contracts/test/mocks/MockUSD8.sol`, copied unchanged from [qday-io/aevum-starter-kit](https://github.com/qday-io/aevum-starter-kit) commit `e87bcff` | MIT |
| `check-shanghai.mjs` (Cancun-opcode guard) | `tools/check-shanghai.mjs`, copied from qday-io/aevum-starter-kit commit `e87bcff` | MIT |
| viem 2.x | `agent/` (npm) and `web/` (via esm.sh) | MIT |

Everything else in this repository was written for the Aevum Builder Challenge #1 during the build window (Nov 16 – Dec 11, 2026).
