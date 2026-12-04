import { encodePacked, keccak256, type Hex, type LocalAccount } from "viem";

/**
 * wrapId binds a claim to exactly one native deposit output. Must equal PepWrapClaim.wrapIdFor().
 * Convention: `txid` is the hex string as printed by pepecoin-cli (display order), used as bytes32 unchanged.
 */
export function wrapIdFor(txid: string, vout: number): Hex {
  if (!/^[0-9a-f]{64}$/i.test(txid)) throw new Error(`invalid txid ${txid}`);
  if (!Number.isInteger(vout) || vout < 0 || vout > 0xffffffff) throw new Error(`invalid vout ${vout}`);
  return keccak256(encodePacked(["bytes32", "uint32"], [`0x${txid.toLowerCase()}`, vout]));
}

export const CLAIM_TYPES = {
  Claim: [
    { name: "to", type: "address" },
    { name: "amount", type: "uint256" },
    { name: "wrapId", type: "bytes32" },
    { name: "deadline", type: "uint256" },
  ],
} as const;

export function claimDomain(chainId: number, claimContract: `0x${string}`) {
  return { name: "PepWrapClaim", version: "1", chainId, verifyingContract: claimContract } as const;
}

export interface Voucher {
  to: `0x${string}`;
  amount: bigint;
  pepTxid: Hex;
  vout: number;
  wrapId: Hex;
  deadline: bigint;
  signature: Hex;
}

export async function signVoucher(
  signer: LocalAccount,
  p: { chainId: number; claimContract: `0x${string}`; to: `0x${string}`; amount: bigint; txid: string; vout: number; deadline: bigint },
): Promise<Voucher> {
  const wrapId = wrapIdFor(p.txid, p.vout);
  const signature = await signer.signTypedData({
    domain: claimDomain(p.chainId, p.claimContract),
    types: CLAIM_TYPES,
    primaryType: "Claim",
    message: { to: p.to, amount: p.amount, wrapId, deadline: p.deadline },
  });
  return { to: p.to, amount: p.amount, pepTxid: `0x${p.txid.toLowerCase()}`, vout: p.vout, wrapId, deadline: p.deadline, signature };
}
