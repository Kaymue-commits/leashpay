// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";

/// @title InvoiceBook
/// @notice On-chain invoices in tUSD8. The issuer (payee) fixes the amount, so whoever pays an
///         invoice (a human or an AI agent) cannot be talked into paying a different amount.
contract InvoiceBook {
    using SafeERC20 for IERC20;

    enum Status {
        None,
        Open,
        Paid,
        Cancelled
    }

    struct Invoice {
        address payee; // issuer, receives the money
        address payer; // who may pay; address(0) = anyone
        uint128 amount; // token units (tUSD8 has 6 decimals)
        uint64 dueBy; // unix seconds, 0 = no due date (informational)
        uint64 createdAt;
        Status status;
        address paidBy;
        uint64 paidAt;
    }

    uint256 public constant MAX_MEMO_LENGTH = 280;

    IERC20 public immutable token;
    uint256 public invoiceCount;

    mapping(uint256 invoiceId => Invoice) private _invoices;
    mapping(uint256 invoiceId => string) public memoOf;

    event InvoiceCreated(
        uint256 indexed invoiceId,
        address indexed payee,
        address indexed payer,
        uint256 amount,
        uint64 dueBy,
        string memo
    );
    event InvoicePaid(uint256 indexed invoiceId, address indexed paidBy, address indexed payee, uint256 amount);
    event InvoiceCancelled(uint256 indexed invoiceId);

    error ZeroAddress();
    error ZeroAmount();
    error MemoTooLong();
    error NotOpen(uint256 invoiceId, Status status);
    error NotPayee();
    error NotAllowedPayer(address expected);

    constructor(IERC20 token_) {
        if (address(token_) == address(0)) revert ZeroAddress();
        token = token_;
    }

    /// @notice Issue an invoice payable to msg.sender.
    function createInvoice(address payer, uint128 amount, uint64 dueBy, string calldata memo)
        external
        returns (uint256 invoiceId)
    {
        if (amount == 0) revert ZeroAmount();
        if (bytes(memo).length > MAX_MEMO_LENGTH) revert MemoTooLong();
        invoiceId = ++invoiceCount;
        _invoices[invoiceId] = Invoice({
            payee: msg.sender,
            payer: payer,
            amount: amount,
            dueBy: dueBy,
            createdAt: uint64(block.timestamp),
            status: Status.Open,
            paidBy: address(0),
            paidAt: 0
        });
        memoOf[invoiceId] = memo;
        emit InvoiceCreated(invoiceId, msg.sender, payer, amount, dueBy, memo);
    }

    /// @notice Withdraw an open invoice. Only its issuer can.
    function cancel(uint256 invoiceId) external {
        Invoice storage inv = _invoices[invoiceId];
        if (inv.status != Status.Open) revert NotOpen(invoiceId, inv.status);
        if (inv.payee != msg.sender) revert NotPayee();
        inv.status = Status.Cancelled;
        emit InvoiceCancelled(invoiceId);
    }

    /// @notice Pay an open invoice in full. msg.sender must have approved `amount` to this contract.
    function pay(uint256 invoiceId) external {
        Invoice storage inv = _invoices[invoiceId];
        if (inv.status != Status.Open) revert NotOpen(invoiceId, inv.status);
        if (inv.payer != address(0) && inv.payer != msg.sender) revert NotAllowedPayer(inv.payer);
        inv.status = Status.Paid;
        inv.paidBy = msg.sender;
        inv.paidAt = uint64(block.timestamp);
        emit InvoicePaid(invoiceId, msg.sender, inv.payee, inv.amount);
        token.safeTransferFrom(msg.sender, inv.payee, inv.amount);
    }

    function getInvoice(uint256 invoiceId) external view returns (Invoice memory) {
        return _invoices[invoiceId];
    }
}
