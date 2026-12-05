// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Script, console2} from "forge-std/Script.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {InvoiceBook} from "../src/InvoiceBook.sol";
import {LeashFactory} from "../src/LeashFactory.sol";

/// @notice Deploys InvoiceBook + LeashFactory against tUSD8 on Aevum testnet (chain 44005).
///   forge script script/Deploy.s.sol --rpc-url aevum --broadcast --legacy --private-key $PRIVATE_KEY
contract Deploy is Script {
    address constant TUSD8 = 0x456569838f1d43009A91ebA4263147Afd7233483;

    function run() external returns (InvoiceBook book, LeashFactory factory) {
        require(block.chainid == 44005 || block.chainid == 440050 || block.chainid == 31337, "wrong chain");
        address token = vm.envOr("TOKEN", TUSD8);
        vm.startBroadcast();
        book = new InvoiceBook(IERC20(token));
        factory = new LeashFactory(IERC20(token), book);
        vm.stopBroadcast();
        console2.log("InvoiceBook ", address(book));
        console2.log("LeashFactory", address(factory));
    }
}
