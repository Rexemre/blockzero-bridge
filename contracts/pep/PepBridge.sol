// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {WPEP} from "./WPEP.sol";
import {BridgeFee} from "./BridgeFee.sol";

/// @title PEP Bridge (BSC side)
/// @notice Users burn wPEP here to request native PEP. The relayer watches UnwrapRequested and pays out from the
///         custodial hot wallet.
/// @dev The destination is fully base58check-validated on-chain (version byte + double-SHA256 checksum), so a typo
///      (e.g. the "1" vs "l" mix-ups that hit BLOZ unwraps 24 and 43) reverts before anything is burned.
contract PepBridge is BridgeFee, Pausable, ReentrancyGuard {
    bytes32 public constant PAUSER_ROLE = keccak256("PAUSER_ROLE");

    WPEP public immutable wPEP;
    /// @dev Pepecoin mainnet: 56 (P2PKH, "P…") and 22 (P2SH, "9…"/"A…").
    uint8 public immutable pubkeyVersion;
    uint8 public immutable scriptVersion;

    uint256 public minUnwrapAmount;
    uint256 public nextUnwrapId;

    /// @param amount net PEP to pay out (before the PEP network fee); fee went to feeRecipient as wPEP
    event UnwrapRequested(uint256 indexed unwrapId, address indexed user, uint256 amount, uint256 fee, string pepAddress);
    event MinUnwrapChanged(uint256 amount);

    constructor(
        address wPEPToken,
        address admin,
        address pauser,
        uint8 p2pkhVersion,
        uint8 p2shVersion,
        uint256 minUnwrap,
        address feeManager,
        uint16 feeBps_,
        address feeRecipient_
    ) {
        require(wPEPToken != address(0) && admin != address(0) && pauser != address(0) && feeManager != address(0), "zero addr");
        wPEP = WPEP(wPEPToken);
        pubkeyVersion = p2pkhVersion;
        scriptVersion = p2shVersion;
        minUnwrapAmount = minUnwrap;
        _grantRole(DEFAULT_ADMIN_ROLE, admin);
        _grantRole(PAUSER_ROLE, pauser);
        _grantRole(FEE_MANAGER_ROLE, feeManager);
        _setFee(feeBps_, feeRecipient_);
    }

    /// @notice Burn wPEP (needs allowance) and request native PEP sent to `pepAddress`.
    function unwrap(uint256 amount, string calldata pepAddress) external nonReentrant whenNotPaused {
        require(amount > 0 && amount >= minUnwrapAmount, "below min");
        require(isValidPepAddress(pepAddress), "invalid PEP address");

        uint256 fee = feeOf(amount);
        if (fee > 0) wPEP.transferFrom(msg.sender, feeRecipient, fee);
        wPEP.burnFrom(msg.sender, amount - fee);

        uint256 id = nextUnwrapId++;
        emit UnwrapRequested(id, msg.sender, amount - fee, fee, pepAddress);
    }

    function setMinUnwrapAmount(uint256 amount) external onlyRole(DEFAULT_ADMIN_ROLE) {
        minUnwrapAmount = amount;
        emit MinUnwrapChanged(amount);
    }

    function pause() external onlyRole(PAUSER_ROLE) {
        _pause();
    }

    function unpause() external onlyRole(DEFAULT_ADMIN_ROLE) {
        _unpause();
    }

    /// @notice Full base58check validation of a legacy Pepecoin address (25 bytes: version, hash160, checksum).
    function isValidPepAddress(string calldata s) public view returns (bool) {
        bytes calldata b = bytes(s);
        if (b.length < 26 || b.length > 35) return false;
        // A leading "1" encodes a zero byte that the accumulator would silently drop ("1" + valid address must fail).
        if (b[0] == "1") return false;

        // 25 bytes = 200 bits fit into one uint256 accumulator.
        uint256 acc;
        for (uint256 i = 0; i < b.length; i++) {
            (bool ok, uint256 d) = _digit(b[i]);
            if (!ok) return false;
            acc = acc * 58 + d;
            if (acc >> 200 != 0) return false;
        }

        uint8 version = uint8(acc >> 192);
        if (version != pubkeyVersion && version != scriptVersion) return false;

        bytes21 payload = bytes21(uint168(acc >> 32));
        bytes32 check = sha256(abi.encodePacked(sha256(abi.encodePacked(payload))));
        if (uint32(bytes4(check)) != uint32(acc)) return false;
        return true;
    }

    function _digit(bytes1 c) private pure returns (bool, uint256) {
        uint8 x = uint8(c);
        if (x >= 0x31 && x <= 0x39) return (true, x - 0x31); // 1-9
        if (x >= 0x41 && x <= 0x48) return (true, x - 0x41 + 9); // A-H
        if (x >= 0x4a && x <= 0x4e) return (true, x - 0x4a + 17); // J-N
        if (x >= 0x50 && x <= 0x5a) return (true, x - 0x50 + 22); // P-Z
        if (x >= 0x61 && x <= 0x6b) return (true, x - 0x61 + 33); // a-k
        if (x >= 0x6d && x <= 0x7a) return (true, x - 0x6d + 44); // m-z
        return (false, 0);
    }
}
