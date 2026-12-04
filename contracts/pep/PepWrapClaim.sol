// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {AccessControl} from "@openzeppelin/contracts/access/AccessControl.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {WPEP} from "./WPEP.sol";

/// @title PEP wrap claim (BSC)
/// @notice Users claim wPEP with a relayer signature after a native PEP deposit has enough confirmations.
///         The user pays BNB gas; the relayer only signs off-chain.
/// @dev Differences to BlozWrapClaim (lessons from the BLOZ bridge):
///      - wrapId = keccak256(pepTxid, vout): one native deposit output can mint at most once, even if the
///        relayer database is lost or the signer key leaks.
///      - per-claim cap and rolling 24 h mint cap bound the damage of a compromised signer.
///      - signer rotation and caps only via DEFAULT_ADMIN_ROLE (TimelockController owned by the multisig),
///        pausing via PAUSER_ROLE (multisig + ops key) without delay.
contract PepWrapClaim is EIP712, AccessControl, Pausable, ReentrancyGuard {
    bytes32 public constant PAUSER_ROLE = keccak256("PAUSER_ROLE");
    bytes32 private constant CLAIM_TYPEHASH =
        keccak256("Claim(address to,uint256 amount,bytes32 wrapId,uint256 deadline)");
    uint256 public constant WINDOW = 1 days;

    WPEP public immutable wPEP;
    address public claimSigner;
    uint256 public maxClaimAmount;
    uint256 public dailyMintCap;

    uint256 public windowStart;
    uint256 public mintedInWindow;

    mapping(bytes32 => bool) public claimed;

    event WrapClaimed(bytes32 indexed wrapId, address indexed to, uint256 amount);
    event ClaimSignerChanged(address indexed previous, address indexed next);
    event LimitsChanged(uint256 maxClaimAmount, uint256 dailyMintCap);

    constructor(
        address wPEPToken,
        address signer,
        address admin,
        address pauser,
        uint256 maxClaim,
        uint256 dailyCap
    ) EIP712("PepWrapClaim", "1") {
        require(wPEPToken != address(0) && signer != address(0), "zero addr");
        require(admin != address(0) && pauser != address(0), "zero addr");
        wPEP = WPEP(wPEPToken);
        claimSigner = signer;
        _grantRole(DEFAULT_ADMIN_ROLE, admin);
        _grantRole(PAUSER_ROLE, pauser);
        _setLimits(maxClaim, dailyCap);
    }

    /// @notice wrapId for a native deposit output (must match the relayer, see pep-relayer/src/voucher.ts).
    function wrapIdFor(bytes32 pepTxid, uint32 vout) public pure returns (bytes32) {
        return keccak256(abi.encodePacked(pepTxid, vout));
    }

    /// @notice Mint wPEP to `to` (= msg.sender) for the native deposit `pepTxid:vout`.
    function claim(
        address to,
        uint256 amount,
        bytes32 pepTxid,
        uint32 vout,
        uint256 deadline,
        bytes calldata signature
    ) external nonReentrant whenNotPaused {
        require(block.timestamp <= deadline, "expired");
        require(to == msg.sender, "wrong caller");
        require(amount > 0, "amount=0");
        require(amount <= maxClaimAmount, "above max claim");

        bytes32 wrapId = wrapIdFor(pepTxid, vout);
        require(!claimed[wrapId], "claimed");

        bytes32 structHash = keccak256(abi.encode(CLAIM_TYPEHASH, to, amount, wrapId, deadline));
        address recovered = ECDSA.recover(_hashTypedDataV4(structHash), signature);
        require(recovered == claimSigner, "bad sig");

        if (block.timestamp >= windowStart + WINDOW) {
            windowStart = block.timestamp;
            mintedInWindow = 0;
        }
        require(mintedInWindow + amount <= dailyMintCap, "daily cap");
        mintedInWindow += amount;

        claimed[wrapId] = true;
        wPEP.mint(to, amount);
        emit WrapClaimed(wrapId, to, amount);
    }

    function setClaimSigner(address next) external onlyRole(DEFAULT_ADMIN_ROLE) {
        require(next != address(0), "zero addr");
        emit ClaimSignerChanged(claimSigner, next);
        claimSigner = next;
    }

    function setLimits(uint256 maxClaim, uint256 dailyCap) external onlyRole(DEFAULT_ADMIN_ROLE) {
        _setLimits(maxClaim, dailyCap);
    }

    function pause() external onlyRole(PAUSER_ROLE) {
        _pause();
    }

    function unpause() external onlyRole(DEFAULT_ADMIN_ROLE) {
        _unpause();
    }

    function _setLimits(uint256 maxClaim, uint256 dailyCap) private {
        require(maxClaim > 0 && dailyCap >= maxClaim, "bad limits");
        maxClaimAmount = maxClaim;
        dailyMintCap = dailyCap;
        emit LimitsChanged(maxClaim, dailyCap);
    }
}
