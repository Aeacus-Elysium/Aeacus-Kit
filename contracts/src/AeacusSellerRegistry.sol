// SPDX-License-Identifier: Apache-2.0
pragma solidity 0.8.28;

/// @title AeacusSellerRegistry
/// @notice Where a seller publishes, from its own address, what verifiers need to trust about it:
///
/// - `deliveryKey`: the key that signs its delivery receipts, when that is not the seller address itself
///   (for example, a hot key on the web server while the payout address stays cold).
/// - `challengeUrl`: the HTTPS endpoint that answers non-delivery challenges.
///
/// Only the seller can set its own entries, so a verifier that reads them here knows the seller chose
/// them.
contract AeacusSellerRegistry {
    uint256 public constant MAX_URL_LENGTH = 512;

    struct Profile {
        address deliveryKey;
        string challengeUrl;
    }

    mapping(address seller => Profile) private _profiles;

    event DeliveryKeySet(address indexed seller, address deliveryKey);
    event ChallengeUrlSet(address indexed seller, string challengeUrl);

    error UrlTooLong();

    function setDeliveryKey(address deliveryKey) external {
        _profiles[msg.sender].deliveryKey = deliveryKey;
        emit DeliveryKeySet(msg.sender, deliveryKey);
    }

    function setChallengeUrl(string calldata challengeUrl) external {
        if (bytes(challengeUrl).length > MAX_URL_LENGTH) revert UrlTooLong();
        _profiles[msg.sender].challengeUrl = challengeUrl;
        emit ChallengeUrlSet(msg.sender, challengeUrl);
    }

    function profile(address seller) external view returns (Profile memory) {
        return _profiles[seller];
    }

    function deliveryKeyOf(address seller) external view returns (address) {
        return _profiles[seller].deliveryKey;
    }

    function challengeUrlOf(address seller) external view returns (string memory) {
        return _profiles[seller].challengeUrl;
    }
}
