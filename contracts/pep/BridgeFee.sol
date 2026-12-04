// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {AccessControl} from "@openzeppelin/contracts/access/AccessControl.sol";

/// @title Bridge fee (shared by PepWrapClaim and PepBridge)
/// @notice Percentage fee on wrap and unwrap (Marlon 04.12.2026: 0.8 % = 80 bps), on top of plain network gas.
///         The fee stays 1:1 backed: on wrap it is minted as wPEP to `feeRecipient`, on unwrap it is transferred
///         to `feeRecipient` instead of being burned, so reserve == totalSupply still holds.
///         The fee is changed immediately by FEE_MANAGER_ROLE (multisig), without timelock and without a 3 % cap.
abstract contract BridgeFee is AccessControl {
    /// @dev Marlon 04.12.2026: no policy ceiling and no timelock on the fee. The only bound is 100 % (10_000 bps),
    ///      because above that `amount - fee` would underflow and every wrap/unwrap would revert.
    uint16 public constant FEE_BPS_DENOMINATOR = 10_000;
    /// @dev Held directly by the multisig (not the 48 h timelock): fee changes take effect immediately.
    bytes32 public constant FEE_MANAGER_ROLE = keccak256("FEE_MANAGER_ROLE");

    uint16 public feeBps;
    address public feeRecipient;

    event FeeChanged(uint16 feeBps, address feeRecipient);

    function setFee(uint16 bps, address recipient) external onlyRole(FEE_MANAGER_ROLE) {
        _setFee(bps, recipient);
    }

    /// @notice Fee for a gross amount, rounded down (in favour of the user).
    function feeOf(uint256 amount) public view returns (uint256) {
        return (amount * feeBps) / FEE_BPS_DENOMINATOR;
    }

    function _setFee(uint16 bps, address recipient) internal {
        require(bps <= FEE_BPS_DENOMINATOR, "fee above 100%");
        require(recipient != address(0), "zero addr");
        feeBps = bps;
        feeRecipient = recipient;
        emit FeeChanged(bps, recipient);
    }
}
