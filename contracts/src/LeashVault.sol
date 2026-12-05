// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {IERC3009} from "./interfaces/IERC3009.sol";
import {InvoiceBook} from "./InvoiceBook.sol";

/// @title LeashVault
/// @notice A tUSD8 wallet a human (the owner) shares with AI agents through scoped session keys.
///         Every agent payment is checked on-chain against the session's limits:
///         expiry, per-payment cap, rolling-period cap, lifetime budget, verified payees
///         (Confirmation of Payee) and an optional per-session payee allowlist.
///         Payments above the session's review threshold are not sent; they are queued for the
///         owner to approve or reject. The owner can revoke a session or freeze the vault instantly.
/// @dev    Agents may send transactions themselves or sign an EIP-712 intent that anyone relays
///         (so an agent key needs no gas). The vault never trusts amounts from the agent when it
///         pays an invoice: the amount and payee come from the InvoiceBook.
contract LeashVault is EIP712, ReentrancyGuard {
    using SafeERC20 for IERC20;

    // ------------------------------------------------------------------ types

    struct Payee {
        bool verified;
        uint64 verifiedAt;
        bytes32 nameHash; // keccak256(bytes(name)) of the legal / display name the owner confirmed
        string name;
    }

    /// @notice Limits the owner grants to one agent key.
    struct SessionParams {
        uint64 validUntil; // unix seconds; the key stops working after this
        uint32 period; // length of the rolling spend window in seconds (e.g. 86400)
        uint128 perTxCap; // max per single payment
        uint128 periodCap; // max per window
        uint128 totalCap; // lifetime budget of this key
        uint128 reviewAbove; // payments above this are queued for owner approval
        bool restrictPayees; // if true, the key may only pay payees on its own allowlist
        string label; // e.g. "procurement-agent v1"
    }

    struct Session {
        uint64 validUntil;
        uint64 periodStart;
        uint32 period;
        bool revoked;
        bool restrictPayees;
        uint64 nonce; // for relayed (signed) intents
        uint128 perTxCap;
        uint128 periodCap;
        uint128 totalCap;
        uint128 reviewAbove;
        uint128 spentInPeriod;
        uint128 totalSpent;
        string label;
    }

    enum PendingState {
        None,
        Pending,
        Approved,
        Rejected
    }

    struct Pending {
        address session;
        address payee;
        uint128 amount;
        uint64 createdAt;
        uint64 periodStart; // window the reservation was booked in
        PendingState state;
        uint256 invoiceId; // 0 = direct payment
        bytes32 reason;
    }

    // ------------------------------------------------------------------ storage

    bytes32 public constant PAY_TYPEHASH =
        keccak256("Pay(address session,address payee,uint256 amount,bytes32 reason,uint256 nonce,uint256 deadline)");
    bytes32 public constant PAY_INVOICE_TYPEHASH =
        keccak256("PayInvoice(address session,uint256 invoiceId,bytes32 reason,uint256 nonce,uint256 deadline)");
    uint64 public constant MAX_SESSION_LIFETIME = 90 days;

    IERC20 public immutable token;
    InvoiceBook public immutable invoiceBook;
    address public immutable owner;
    bool public paused;

    mapping(address payee => Payee) private _payees;
    mapping(address key => Session) private _sessions;
    mapping(address key => mapping(address payee => bool)) public sessionPayee;
    mapping(uint256 invoiceId => bool) public invoiceQueued;

    Pending[] private _pending;
    address[] private _sessionKeys;

    // ------------------------------------------------------------------ events

    event Deposited(address indexed from, uint256 amount, bool viaAuthorization);
    event Withdrawn(address indexed to, uint256 amount);
    event PayeeVerified(address indexed payee, bytes32 nameHash, string name);
    event PayeeRemoved(address indexed payee);
    event SessionGranted(
        address indexed key,
        string label,
        uint64 validUntil,
        uint32 period,
        uint128 perTxCap,
        uint128 periodCap,
        uint128 totalCap,
        uint128 reviewAbove,
        bool restrictPayees
    );
    event SessionPayeeSet(address indexed key, address indexed payee, bool allowed);
    event SessionRevoked(address indexed key);
    event AgentPaid(
        address indexed key,
        address indexed payee,
        uint256 amount,
        uint256 indexed invoiceId,
        bytes32 reason,
        bool relayed
    );
    event PaymentQueued(
        uint256 indexed pendingId,
        address indexed key,
        address indexed payee,
        uint256 amount,
        uint256 invoiceId,
        bytes32 reason
    );
    event PendingApproved(uint256 indexed pendingId);
    event PendingRejected(uint256 indexed pendingId);
    event Paused();
    event Unpaused();

    // ------------------------------------------------------------------ errors

    error NotOwner();
    error ZeroAddress();
    error ZeroAmount();
    error VaultPaused();
    error UnknownSession(address key);
    error SessionIsRevoked(address key);
    error SessionExpired(address key, uint64 validUntil);
    error BadSessionParams();
    error PayeeNotVerified(address payee);
    error PayeeNotAllowedForSession(address key, address payee);
    error OverPerTxCap(uint256 amount, uint256 cap);
    error OverPeriodCap(uint256 amount, uint256 remaining);
    error OverTotalCap(uint256 amount, uint256 remaining);
    error InvoiceNotPayable(uint256 invoiceId);
    error InvoiceAlreadyQueued(uint256 invoiceId);
    error NotPending(uint256 pendingId);
    error IntentExpired(uint256 deadline);
    error BadSignature();

    modifier onlyOwner() {
        if (msg.sender != owner) revert NotOwner();
        _;
    }

    constructor(IERC20 token_, InvoiceBook invoiceBook_, address owner_) EIP712("LeashVault", "1") {
        if (address(token_) == address(0) || address(invoiceBook_) == address(0) || owner_ == address(0)) {
            revert ZeroAddress();
        }
        if (address(invoiceBook_.token()) != address(token_)) revert ZeroAddress();
        token = token_;
        invoiceBook = invoiceBook_;
        owner = owner_;
    }

    // ------------------------------------------------------------------ funding

    /// @notice Pull `amount` from msg.sender (needs a prior approve).
    function deposit(uint256 amount) external nonReentrant {
        if (amount == 0) revert ZeroAmount();
        token.safeTransferFrom(msg.sender, address(this), amount);
        emit Deposited(msg.sender, amount, false);
    }

    /// @notice Gasless top-up: `from` signs a tUSD8 EIP-3009 ReceiveWithAuthorization to this vault,
    ///         anyone submits it. Only this vault can redeem it, so it can't be front-run.
    function depositWithAuthorization(
        address from,
        uint256 value,
        uint256 validAfter,
        uint256 validBefore,
        bytes32 nonce,
        uint8 v,
        bytes32 r,
        bytes32 s
    ) external nonReentrant {
        if (value == 0) revert ZeroAmount();
        IERC3009(address(token)).receiveWithAuthorization(
            from, address(this), value, validAfter, validBefore, nonce, v, r, s
        );
        emit Deposited(from, value, true);
    }

    function withdraw(address to, uint256 amount) external onlyOwner nonReentrant {
        if (to == address(0)) revert ZeroAddress();
        if (amount == 0) revert ZeroAmount();
        token.safeTransfer(to, amount);
        emit Withdrawn(to, amount);
    }

    // ------------------------------------------------------------------ owner controls

    /// @notice Confirmation of Payee: the owner records that `payee` belongs to `name`.
    function verifyPayee(address payee, string calldata name) external onlyOwner {
        if (payee == address(0)) revert ZeroAddress();
        bytes32 h = keccak256(bytes(name));
        _payees[payee] = Payee({verified: true, verifiedAt: uint64(block.timestamp), nameHash: h, name: name});
        emit PayeeVerified(payee, h, name);
    }

    function removePayee(address payee) external onlyOwner {
        delete _payees[payee];
        emit PayeeRemoved(payee);
    }

    function grantSession(address key, SessionParams calldata p) external onlyOwner {
        if (key == address(0)) revert ZeroAddress();
        if (
            p.validUntil <= block.timestamp || p.validUntil > block.timestamp + MAX_SESSION_LIFETIME
                || p.period == 0 || p.perTxCap == 0 || p.periodCap < p.perTxCap || p.totalCap < p.periodCap
        ) revert BadSessionParams();
        Session storage s = _sessions[key];
        if (s.validUntil == 0 && s.periodStart == 0) _sessionKeys.push(key);
        s.validUntil = p.validUntil;
        s.period = p.period;
        s.perTxCap = p.perTxCap;
        s.periodCap = p.periodCap;
        s.totalCap = p.totalCap;
        s.reviewAbove = p.reviewAbove;
        s.restrictPayees = p.restrictPayees;
        s.label = p.label;
        s.revoked = false;
        s.periodStart = uint64(block.timestamp);
        s.spentInPeriod = 0;
        s.totalSpent = 0;
        emit SessionGranted(
            key, p.label, p.validUntil, p.period, p.perTxCap, p.periodCap, p.totalCap, p.reviewAbove, p.restrictPayees
        );
    }

    function setSessionPayee(address key, address payee, bool allowed) external onlyOwner {
        sessionPayee[key][payee] = allowed;
        emit SessionPayeeSet(key, payee, allowed);
    }

    /// @notice Kill one agent key immediately.
    function revokeSession(address key) external onlyOwner {
        if (_sessions[key].validUntil == 0) revert UnknownSession(key);
        _sessions[key].revoked = true;
        emit SessionRevoked(key);
    }

    /// @notice Freeze every agent key at once. The owner can still withdraw and review the queue.
    function pause() external onlyOwner {
        paused = true;
        emit Paused();
    }

    function unpause() external onlyOwner {
        paused = false;
        emit Unpaused();
    }

    function approvePending(uint256 pendingId) external onlyOwner nonReentrant {
        Pending storage q = _requirePending(pendingId);
        q.state = PendingState.Approved;
        emit PendingApproved(pendingId);
        _transferOut(q.session, q.payee, q.amount, q.invoiceId, q.reason, false);
    }

    function rejectPending(uint256 pendingId) external onlyOwner {
        Pending storage q = _requirePending(pendingId);
        q.state = PendingState.Rejected;
        if (q.invoiceId != 0) invoiceQueued[q.invoiceId] = false;
        // Release the reserved budget.
        Session storage s = _sessions[q.session];
        s.totalSpent -= q.amount;
        if (s.periodStart == q.periodStart) s.spentInPeriod -= q.amount;
        emit PendingRejected(pendingId);
    }

    // ------------------------------------------------------------------ agent actions

    /// @notice Agent pays a verified payee directly (e.g. an API bill or another agent).
    function pay(address payee, uint256 amount, bytes32 reason)
        external
        nonReentrant
        returns (bool sent, uint256 pendingId)
    {
        return _agentPay(msg.sender, payee, amount, 0, reason, false);
    }

    /// @notice Agent pays an InvoiceBook invoice in full. Amount and payee come from the invoice.
    function payInvoice(uint256 invoiceId, bytes32 reason)
        external
        nonReentrant
        returns (bool sent, uint256 pendingId)
    {
        (address payee, uint256 amount) = _readInvoice(invoiceId);
        return _agentPay(msg.sender, payee, amount, invoiceId, reason, false);
    }

    /// @notice Relayed version of `pay`: `key` signed the intent, anyone submits it.
    function payBySig(
        address key,
        address payee,
        uint256 amount,
        bytes32 reason,
        uint256 deadline,
        bytes calldata signature
    ) external nonReentrant returns (bool sent, uint256 pendingId) {
        _checkIntent(
            key,
            keccak256(abi.encode(PAY_TYPEHASH, key, payee, amount, reason, _sessions[key].nonce, deadline)),
            deadline,
            signature
        );
        return _agentPay(key, payee, amount, 0, reason, true);
    }

    /// @notice Relayed version of `payInvoice`.
    function payInvoiceBySig(
        address key,
        uint256 invoiceId,
        bytes32 reason,
        uint256 deadline,
        bytes calldata signature
    ) external nonReentrant returns (bool sent, uint256 pendingId) {
        _checkIntent(
            key,
            keccak256(abi.encode(PAY_INVOICE_TYPEHASH, key, invoiceId, reason, _sessions[key].nonce, deadline)),
            deadline,
            signature
        );
        (address payee, uint256 amount) = _readInvoice(invoiceId);
        return _agentPay(key, payee, amount, invoiceId, reason, true);
    }

    // ------------------------------------------------------------------ views

    function getSession(address key) external view returns (Session memory) {
        return _sessions[key];
    }

    function getPayee(address payee) external view returns (Payee memory) {
        return _payees[payee];
    }

    function getPending(uint256 pendingId) external view returns (Pending memory) {
        return _pending[pendingId];
    }

    function pendingCount() external view returns (uint256) {
        return _pending.length;
    }

    function sessionKeys() external view returns (address[] memory) {
        return _sessionKeys;
    }

    function balance() external view returns (uint256) {
        return token.balanceOf(address(this));
    }

    /// @notice Confirmation of Payee check: does `payee` belong to `name` according to the owner?
    function confirmPayee(address payee, string calldata name) external view returns (bool verified, bool nameMatches) {
        Payee storage p = _payees[payee];
        return (p.verified, p.verified && p.nameHash == keccak256(bytes(name)));
    }

    /// @notice What `key` could spend right now, after all of its limits (ignores vault balance).
    function spendableNow(address key) public view returns (uint256) {
        Session storage s = _sessions[key];
        if (paused || s.validUntil == 0 || s.revoked || block.timestamp > s.validUntil) return 0;
        uint256 periodLeft = block.timestamp >= uint256(s.periodStart) + s.period
            ? s.periodCap
            : s.periodCap - s.spentInPeriod;
        uint256 totalLeft = s.totalCap - s.totalSpent;
        uint256 m = periodLeft < totalLeft ? periodLeft : totalLeft;
        return m < s.perTxCap ? m : s.perTxCap;
    }

    function domainSeparator() external view returns (bytes32) {
        return _domainSeparatorV4();
    }

    // ------------------------------------------------------------------ internals

    function _checkIntent(address key, bytes32 structHash, uint256 deadline, bytes calldata signature) private {
        if (block.timestamp > deadline) revert IntentExpired(deadline);
        (address signer, ECDSA.RecoverError err,) = ECDSA.tryRecover(_hashTypedDataV4(structHash), signature);
        if (err != ECDSA.RecoverError.NoError || signer != key) revert BadSignature();
        _sessions[key].nonce++;
    }

    function _readInvoice(uint256 invoiceId) private view returns (address payee, uint256 amount) {
        InvoiceBook.Invoice memory inv = invoiceBook.getInvoice(invoiceId);
        if (inv.status != InvoiceBook.Status.Open || (inv.payer != address(0) && inv.payer != address(this))) {
            revert InvoiceNotPayable(invoiceId);
        }
        if (invoiceQueued[invoiceId]) revert InvoiceAlreadyQueued(invoiceId);
        return (inv.payee, inv.amount);
    }

    function _agentPay(address key, address payee, uint256 amount, uint256 invoiceId, bytes32 reason, bool relayed)
        private
        returns (bool sent, uint256 pendingId)
    {
        if (paused) revert VaultPaused();
        Session storage s = _sessions[key];
        if (s.validUntil == 0) revert UnknownSession(key);
        if (s.revoked) revert SessionIsRevoked(key);
        if (block.timestamp > s.validUntil) revert SessionExpired(key, s.validUntil);
        if (amount == 0) revert ZeroAmount();
        if (!_payees[payee].verified) revert PayeeNotVerified(payee);
        if (s.restrictPayees && !sessionPayee[key][payee]) revert PayeeNotAllowedForSession(key, payee);
        if (amount > s.perTxCap) revert OverPerTxCap(amount, s.perTxCap);

        if (block.timestamp >= uint256(s.periodStart) + s.period) {
            s.periodStart = uint64(block.timestamp);
            s.spentInPeriod = 0;
        }
        uint256 periodLeft = s.periodCap - s.spentInPeriod;
        if (amount > periodLeft) revert OverPeriodCap(amount, periodLeft);
        uint256 totalLeft = s.totalCap - s.totalSpent;
        if (amount > totalLeft) revert OverTotalCap(amount, totalLeft);

        // Book the spend (or reserve it, for queued payments) before any external call.
        s.spentInPeriod += uint128(amount);
        s.totalSpent += uint128(amount);

        if (amount > s.reviewAbove) {
            pendingId = _pending.length;
            _pending.push(
                Pending({
                    session: key,
                    payee: payee,
                    amount: uint128(amount),
                    createdAt: uint64(block.timestamp),
                    periodStart: s.periodStart,
                    state: PendingState.Pending,
                    invoiceId: invoiceId,
                    reason: reason
                })
            );
            if (invoiceId != 0) invoiceQueued[invoiceId] = true;
            emit PaymentQueued(pendingId, key, payee, amount, invoiceId, reason);
            return (false, pendingId);
        }

        _transferOut(key, payee, amount, invoiceId, reason, relayed);
        return (true, type(uint256).max);
    }

    function _transferOut(address key, address payee, uint256 amount, uint256 invoiceId, bytes32 reason, bool relayed)
        private
    {
        if (invoiceId == 0) {
            token.safeTransfer(payee, amount);
        } else {
            invoiceQueued[invoiceId] = false;
            token.forceApprove(address(invoiceBook), amount);
            invoiceBook.pay(invoiceId); // reverts if the invoice was cancelled or paid meanwhile
        }
        emit AgentPaid(key, payee, amount, invoiceId, reason, relayed);
    }

    function _requirePending(uint256 pendingId) private view returns (Pending storage q) {
        if (pendingId >= _pending.length) revert NotPending(pendingId);
        q = _pending[pendingId];
        if (q.state != PendingState.Pending) revert NotPending(pendingId);
    }
}
