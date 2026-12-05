// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {InvoiceBook} from "./InvoiceBook.sol";
import {LeashVault} from "./LeashVault.sol";

/// @title LeashFactory
/// @notice One click for a human to get a LeashVault (an agent-spending smart account) on Aevum.
contract LeashFactory {
    IERC20 public immutable token;
    InvoiceBook public immutable invoiceBook;

    mapping(address owner => address[]) private _vaults;
    address[] public allVaults;

    event VaultCreated(address indexed owner, address indexed vault);

    constructor(IERC20 token_, InvoiceBook invoiceBook_) {
        token = token_;
        invoiceBook = invoiceBook_;
    }

    function createVault() external returns (LeashVault vault) {
        vault = new LeashVault(token, invoiceBook, msg.sender);
        _vaults[msg.sender].push(address(vault));
        allVaults.push(address(vault));
        emit VaultCreated(msg.sender, address(vault));
    }

    function vaultsOf(address owner) external view returns (address[] memory) {
        return _vaults[owner];
    }

    function vaultCount() external view returns (uint256) {
        return allVaults.length;
    }
}
