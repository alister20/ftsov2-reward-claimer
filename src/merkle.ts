import { AbiCoder, concat, getBytes, keccak256, zeroPadValue } from "ethers";
import { RewardClaimWithProof } from "./types";

function leafHash(body: RewardClaimWithProof["body"]): string {
  const beneficiary = zeroPadValue(getBytes(body.beneficiary), 20);
  const encoded = AbiCoder.defaultAbiCoder().encode(
    ["uint24", "bytes20", "uint120", "uint8"],
    [body.rewardEpochId, beneficiary, body.amount, body.claimType],
  );
  return keccak256(encoded);
}

function hashPair(a: string, b: string): string {
  return BigInt(a) <= BigInt(b) ? keccak256(concat([a, b])) : keccak256(concat([b, a]));
}

export function verifyClaim(claim: RewardClaimWithProof, merkleRoot: string): boolean {
  let computed = leafHash(claim.body);
  for (const node of claim.merkleProof) {
    computed = hashPair(computed, node);
  }
  return computed.toLowerCase() === merkleRoot.toLowerCase();
}
