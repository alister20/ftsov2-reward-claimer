import { z } from "zod";

export enum ClaimType {
  DIRECT = 0,
  FEE = 1,
  WNAT = 2,
  MIRROR = 3,
  CCHAIN = 4,
}

export const CLAIM_TYPE_NAMES: Record<ClaimType, string> = {
  [ClaimType.DIRECT]: "DIRECT",
  [ClaimType.FEE]: "FEE",
  [ClaimType.WNAT]: "WNAT",
  [ClaimType.MIRROR]: "MIRROR",
  [ClaimType.CCHAIN]: "CCHAIN",
};

export function parseClaimType(value: string): ClaimType {
  const key = value.trim().toUpperCase();
  const entry = (Object.keys(ClaimType) as Array<keyof typeof ClaimType>).find(
    (k) => k === key && isNaN(Number(k)),
  );
  if (!entry) {
    throw new Error(`Invalid claim type "${value}". Use one of: direct, fee, wnat, mirror, cchain.`);
  }
  return ClaimType[entry];
}

const HexString = z.string().regex(/^0x[0-9a-fA-F]+$/);

const RewardClaimTuple = z.tuple([
  z.number().int().nonnegative(),
  HexString.length(42),
  z.string().regex(/^\d+$/),
  z.number().int().min(0).max(4),
]);

const RewardClaimEntry = z.tuple([z.array(HexString), RewardClaimTuple]);

export const RewardsDataSchema = z.object({
  rewardEpochId: z.number().int().nonnegative(),
  rewardClaims: z.array(RewardClaimEntry),
  noOfWeightBasedClaims: z.number().int().nonnegative().optional(),
  merkleRoot: HexString,
});

export type RewardsData = z.infer<typeof RewardsDataSchema>;

export interface RewardClaimWithProof {
  merkleProof: string[];
  body: {
    rewardEpochId: bigint;
    beneficiary: string;
    amount: bigint;
    claimType: bigint;
  };
}
