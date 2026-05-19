import { test } from "node:test";
import assert from "node:assert/strict";
import {
  AbiCoder,
  concat,
  getBytes,
  keccak256,
  zeroPadValue,
} from "ethers";
import { ClaimType, parseClaimType, RewardsDataSchema } from "../src/types";
import { findClaim } from "../src/claimer";
import { verifyClaim } from "../src/merkle";
import { mapWithConcurrency } from "../src/rewards";

function leaf(epoch: number, beneficiary: string, amount: string, claimType: number): string {
  const enc = AbiCoder.defaultAbiCoder().encode(
    ["uint24", "bytes20", "uint120", "uint8"],
    [epoch, zeroPadValue(getBytes(beneficiary), 20), BigInt(amount), claimType],
  );
  return keccak256(enc);
}

function pair(a: string, b: string): string {
  return BigInt(a) <= BigInt(b) ? keccak256(concat([a, b])) : keccak256(concat([b, a]));
}

test("parseClaimType maps names and rejects junk", () => {
  assert.equal(parseClaimType("fee"), ClaimType.FEE);
  assert.equal(parseClaimType("DIRECT"), ClaimType.DIRECT);
  assert.equal(parseClaimType("wnat"), ClaimType.WNAT);
  assert.throws(() => parseClaimType("nonsense"));
});

test("RewardsDataSchema accepts a well-formed file", () => {
  const data = {
    rewardEpochId: 383,
    merkleRoot: "0x" + "11".repeat(32),
    rewardClaims: [
      [["0x" + "22".repeat(32)], [383, "0x" + "a".repeat(40), "123", 1]],
    ],
  };
  const parsed = RewardsDataSchema.parse(data);
  assert.equal(parsed.rewardEpochId, 383);
});

test("findClaim matches beneficiary + claim type case-insensitively", () => {
  const bene = "0xAbC0000000000000000000000000000000000001";
  const data = RewardsDataSchema.parse({
    rewardEpochId: 100,
    merkleRoot: "0x" + "00".repeat(32),
    rewardClaims: [
      [["0x" + "01".repeat(32)], [100, bene.toLowerCase(), "999", ClaimType.FEE]],
      [[], [100, bene.toLowerCase(), "1", ClaimType.DIRECT]],
    ],
  });
  const fee = findClaim(data, bene, ClaimType.FEE);
  assert.ok(fee);
  assert.equal(fee!.body.amount, 999n);
  assert.equal(findClaim(data, bene, ClaimType.WNAT), null);
});

test("verifyClaim validates a single-leaf tree (empty proof)", () => {
  const bene = "0x" + "ab".repeat(20);
  const root = leaf(7, bene, "500", ClaimType.FEE);
  const claim = {
    merkleProof: [] as string[],
    body: { rewardEpochId: 7n, beneficiary: bene, amount: 500n, claimType: BigInt(ClaimType.FEE) },
  };
  assert.equal(verifyClaim(claim, root), true);
  assert.equal(verifyClaim(claim, "0x" + "ff".repeat(32)), false);
});

test("verifyClaim validates a two-leaf tree", () => {
  const a = "0x" + "a1".repeat(20);
  const b = "0x" + "b2".repeat(20);
  const leafA = leaf(1, a, "10", ClaimType.FEE);
  const leafB = leaf(1, b, "20", ClaimType.FEE);
  const root = pair(leafA, leafB);
  const claim = {
    merkleProof: [leafB],
    body: { rewardEpochId: 1n, beneficiary: a, amount: 10n, claimType: BigInt(ClaimType.FEE) },
  };
  assert.equal(verifyClaim(claim, root), true);
});

test("mapWithConcurrency preserves order and respects the limit", async () => {
  let active = 0;
  let peak = 0;
  const out = await mapWithConcurrency([1, 2, 3, 4, 5, 6], 2, async (n) => {
    active += 1;
    peak = Math.max(peak, active);
    await new Promise((r) => setTimeout(r, 5));
    active -= 1;
    return n * 2;
  });
  assert.deepEqual(out, [2, 4, 6, 8, 10, 12]);
  assert.ok(peak <= 2);
});
