// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {InvoiceBook} from "../../src/InvoiceBook.sol";
import {LeashVault} from "../../src/LeashVault.sol";
import {LeashFactory} from "../../src/LeashFactory.sol";

interface ITUSD8 {
    function DOMAIN_SEPARATOR() external view returns (bytes32);
}

/// @notice Same flows against the REAL tUSD8 on a local fork of Aevum testnet.
///         Run: forge test --match-path 'test/fork/*' --fork-url https://rpc-test.qday.info
contract AevumForkTest is Test {
    IERC20 constant TUSD8 = IERC20(0x456569838f1d43009A91ebA4263147Afd7233483);
    bytes32 constant RECEIVE_TYPEHASH = keccak256(
        "ReceiveWithAuthorization(address from,address to,uint256 value,uint256 validAfter,uint256 validBefore,bytes32 nonce)"
    );

    function test_fork_endToEnd_withRealTUSD8() public {
        vm.skip(block.chainid != 44005);
        InvoiceBook book = new InvoiceBook(TUSD8);
        LeashFactory factory = new LeashFactory(TUSD8, book);

        uint256 ownerPk = 0x0123;
        address owner = vm.addr(ownerPk);
        uint256 agentPk = 0x0456;
        address agent = vm.addr(agentPk);
        address merchant = makeAddr("merchant");
        deal(address(TUSD8), owner, 50e6);

        vm.prank(owner);
        LeashVault vault = factory.createVault();

        // Gasless top-up with tUSD8's own EIP-3009 (domain "tUSD8", version "2").
        bytes32 nonce = keccak256("fork-topup");
        uint256 vb = block.timestamp + 1 hours;
        bytes32 sh = keccak256(abi.encode(RECEIVE_TYPEHASH, owner, address(vault), 20e6, 0, vb, nonce));
        (uint8 v, bytes32 r, bytes32 s) =
            vm.sign(ownerPk, keccak256(abi.encodePacked("\x19\x01", ITUSD8(address(TUSD8)).DOMAIN_SEPARATOR(), sh)));
        vault.depositWithAuthorization(owner, 20e6, 0, vb, nonce, v, r, s);
        assertEq(vault.balance(), 20e6);

        vm.startPrank(owner);
        vault.verifyPayee(merchant, "Acme Cloud Ltd");
        vault.grantSession(
            agent,
            LeashVault.SessionParams({
                validUntil: uint64(block.timestamp + 1 days),
                period: 1 days,
                perTxCap: 5e6,
                periodCap: 10e6,
                totalCap: 10e6,
                reviewAbove: 3e6,
                restrictPayees: false,
                label: "fork-agent"
            })
        );
        vm.stopPrank();

        vm.prank(merchant);
        uint256 inv = book.createInvoice(address(vault), 2e6, 0, "INV-FORK-1");
        vm.prank(agent);
        (bool sent,) = vault.payInvoice(inv, "fork");
        assertTrue(sent);
        assertEq(TUSD8.balanceOf(merchant), 2e6);

        vm.prank(agent);
        (bool sent2, uint256 pid) = vault.pay(merchant, 4e6, "big");
        assertFalse(sent2);
        vm.prank(owner);
        vault.approvePending(pid);
        assertEq(TUSD8.balanceOf(merchant), 6e6);
    }
}
