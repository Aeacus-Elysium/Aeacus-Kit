// SPDX-License-Identifier: Apache-2.0
pragma solidity 0.8.28;

/// @title AeacusReceiptAnchor
/// @notice Anchors Merkle roots of pact receipts, so a certificate for any terminal pact can be checked
/// against the chain.
///
/// - A leaf is `sha256("aeacus-receipt-v1" ‖ pactId ‖ uint32 transition ‖ uint256 toSeller ‖
///   uint256 toBuyer ‖ envelopeHash (or 32 zero bytes) ‖ uint64 timestamp)`, all big-endian
///   (`abi.encodePacked`). Transitions: 1 Paid, 2 Settled, 3 Released, 4 Refunded.
/// - A node is `sha256(min(a, b) ‖ max(a, b))`, so proofs carry no position flags; an unpaired node at
///   the end of a level is promoted unchanged.
///
/// Only anchorers the admin names can anchor. Anchoring moves no funds; a wrong root can only make a
/// certificate fail to verify, never make a false one verify.
contract AeacusReceiptAnchor {
    uint32 public constant MAX_BATCH_SIZE = 4096;
    bytes public constant RECEIPT_DOMAIN = "aeacus-receipt-v1";

    struct Batch {
        bytes32 root;
        uint32 leafCount;
        uint64 anchoredAt;
    }

    address public admin;
    address public pendingAdmin;
    mapping(address => bool) public isAnchorer;
    Batch[] private _batches;

    event Anchored(uint256 indexed batchId, bytes32 indexed root, uint32 leafCount, address anchorer);
    event AnchorerSet(address indexed anchorer, bool allowed);
    event AdminTransferStarted(address indexed currentAdmin, address indexed pendingAdmin);
    event AdminTransferred(address indexed previousAdmin, address indexed newAdmin);

    error Unauthorized();
    error InvalidBatch();
    error BatchNotFound();
    error InvalidAddress();

    constructor(address admin_) {
        if (admin_ == address(0)) revert InvalidAddress();
        admin = admin_;
        emit AdminTransferred(address(0), admin_);
    }

    function setAnchorer(address anchorer, bool allowed) external {
        if (msg.sender != admin) revert Unauthorized();
        isAnchorer[anchorer] = allowed;
        emit AnchorerSet(anchorer, allowed);
    }

    function transferAdmin(address newAdmin) external {
        if (msg.sender != admin) revert Unauthorized();
        pendingAdmin = newAdmin;
        emit AdminTransferStarted(admin, newAdmin);
    }

    function acceptAdmin() external {
        if (msg.sender != pendingAdmin || msg.sender == address(0)) revert Unauthorized();
        emit AdminTransferred(admin, msg.sender);
        admin = msg.sender;
        pendingAdmin = address(0);
    }

    /// @notice Anchors one batch. Returns its id.
    function anchor(bytes32 root, uint32 leafCount) external returns (uint256 batchId) {
        if (!isAnchorer[msg.sender]) revert Unauthorized();
        if (root == bytes32(0) || leafCount == 0 || leafCount > MAX_BATCH_SIZE) revert InvalidBatch();
        batchId = _batches.length;
        _batches.push(Batch({root: root, leafCount: leafCount, anchoredAt: uint64(block.timestamp)}));
        emit Anchored(batchId, root, leafCount, msg.sender);
    }

    function batchCount() external view returns (uint256) {
        return _batches.length;
    }

    function getBatch(uint256 batchId) external view returns (Batch memory) {
        if (batchId >= _batches.length) revert BatchNotFound();
        return _batches[batchId];
    }

    /// @notice Whether `leaf` is in batch `batchId`, given its proof (siblings, leaf to root).
    function verifyReceipt(uint256 batchId, bytes32 leaf, bytes32[] calldata proof) external view returns (bool) {
        if (batchId >= _batches.length) return false;
        return computeRoot(leaf, proof) == _batches[batchId].root;
    }

    function computeRoot(bytes32 leaf, bytes32[] calldata proof) public pure returns (bytes32 node) {
        node = leaf;
        for (uint256 i = 0; i < proof.length; i++) {
            bytes32 sibling = proof[i];
            node = node <= sibling ? sha256(abi.encodePacked(node, sibling)) : sha256(abi.encodePacked(sibling, node));
        }
    }

    /// @notice The receipt leaf for one terminal transition. Mirrors `receiptLeaf` in `@aeacus/core`.
    function receiptLeaf(
        bytes32 pactId,
        uint32 transition,
        uint256 toSeller,
        uint256 toBuyer,
        bytes32 envelopeHash,
        uint64 timestamp
    ) external pure returns (bytes32) {
        return sha256(abi.encodePacked(RECEIPT_DOMAIN, pactId, transition, toSeller, toBuyer, envelopeHash, timestamp));
    }
}
