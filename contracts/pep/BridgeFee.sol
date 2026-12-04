// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {AccessControl} from "@openzeppelin/contracts/access/AccessControl.sol";

/// @title Bridge fee (shared by PepWrapClaim and PepBridge)
/// @notice Percentage fee on wrap and unwrap (Marlon 04.12.2026: 0.8 % = 80 bps), on top of plain network gas.
///         The fee stays 1:1 backed: on wrap it is minted as wPEP to `feeRecipient`, on unwrap it is transferred
///         to `feeRecipient` instead of being burned, so reserve == totalSupply still holds.
abstract contract BridgeFee is AccessControl {
    uint16 public constant MAX_FEE_BPS = 300; // hard ceiling 3 %, even for the timelocked admin

    uint16 public feeBps;
    address public feeRecipient;

    event FeeChanged(uint16 feeBps, address feeRecipient);

    function setFee(uint16 bps, address recipient) external onlyRole(DEFAULT_ADMIN_ROLE) {
        _setFee(bps, recipient);
    }

    /// @notice Fee for a gross amount, rounded down (in favour of the user).
    function feeOf(uint256 amount) public view returns (uint256) {
        return (amount * feeBps) / 10_000;
    }

    function _setFee(uint16 bps, address recipient) internal {
        require(bps <= MAX_FEE_BPS, "fee too high");
        require(recipient != address(0), "zero addr");
        feeBps = bps;
        feeRecipient = recipient;
        emit FeeChanged(bps, recipient);
    }
}
