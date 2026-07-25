import { formatEther } from "ethers";
import { getConfig, getNetworks, Network, ZERO_BYTES32 } from "./config";
import { executorWallet, flareSystemsManager, rewardManager } from "./chain";
import { claimedEpochs } from "./claimed";
import { hyperlink, log } from "./logger";
import { getRewardsData, mapWithConcurrency } from "./rewards";
import { verifyClaim } from "./merkle";
import { withRetry, withTimeout } from "./retry";
import { notify } from "./notify";
import { CLAIM_TYPE_NAMES, ClaimType, RewardClaimWithProof, RewardsData } from "./types";

export interface ClaimableReward {
  epochId: number;
  amount: bigint;
  proof: RewardClaimWithProof;
}

export interface ClaimResult {
  network: Network;
  claimType: ClaimType;
  epochs: number[];
  total: bigint;
  txHash?: string;
  skipped: boolean;
  dryRun: boolean;
}

export function findClaim(
  data: RewardsData,
  beneficiary: string,
  claimType: ClaimType,
): RewardClaimWithProof | null {
  const match = data.rewardClaims.find(
    ([, [, address, , type]]) =>
      address.toLowerCase() === beneficiary.toLowerCase() && type === claimType,
  );
  if (!match) {
    return null;
  }
  const [merkleProof, [id, address, sum, type]] = match;
  return {
    merkleProof,
    body: {
      rewardEpochId: BigInt(id),
      beneficiary: address,
      amount: BigInt(sum),
      claimType: BigInt(type),
    },
  };
}

export class Claimer {
  constructor(
    public readonly network: Network,
    public readonly claimType: ClaimType,
    public readonly beneficiary: string,
  ) {}

  static forType(network: Network, type: ClaimType): Claimer {
    const cfg = getConfig(network);
    if (type === ClaimType.FEE) {
      if (!cfg.identityAddress) {
        throw new Error(`${network}: FEE claims require IDENTITY_ADDRESS to be set.`);
      }
      return new Claimer(network, ClaimType.FEE, cfg.identityAddress);
    }
    if (type === ClaimType.DIRECT) {
      if (!cfg.signingPolicyAddress) {
        throw new Error(`${network}: DIRECT claims require SIGNING_POLICY_ADDRESS to be set.`);
      }
      return new Claimer(network, ClaimType.DIRECT, cfg.signingPolicyAddress);
    }
    const beneficiary = cfg.identityAddress ?? cfg.signingPolicyAddress;
    if (!beneficiary) {
      throw new Error(
        `${network}: ${CLAIM_TYPE_NAMES[type]} claims require IDENTITY_ADDRESS or SIGNING_POLICY_ADDRESS.`,
      );
    }
    return new Claimer(network, type, beneficiary);
  }

  get label(): string {
    return `${this.network}/${CLAIM_TYPE_NAMES[this.claimType]}`;
  }

  get isProofBased(): boolean {
    return this.claimType === ClaimType.FEE || this.claimType === ClaimType.DIRECT;
  }

  async getEpochRange(): Promise<{ start: number; end: number }> {
    const cfg = getConfig(this.network);
    const rm = rewardManager(this.network);
    const [nextClaimable, range] = await Promise.all([
      withRetry(`${this.label} getNextClaimableRewardEpochId`, cfg.rpcRetries, () =>
        rm.getNextClaimableRewardEpochId(this.beneficiary),
      ),
      withRetry(`${this.label} getRewardEpochIdsWithClaimableRewards`, cfg.rpcRetries, () =>
        rm.getRewardEpochIdsWithClaimableRewards(),
      ),
    ]);
    // getNextClaimableRewardEpochId only tracks weight-based (WNAT/MIRROR) claim
    // progress. Any claim tx for the owner (e.g. an external WNAT autoClaim)
    // advances it past FEE/DIRECT epochs whose proofs were never submitted, so for
    // proof-based types scan the whole claimable window; claimedEpochs() filters
    // out the epochs that were actually executed.
    const start = this.isProofBased ? Number(range[0]) : Number(nextClaimable);
    return { start, end: Number(range[1]) };
  }

  private async isHashSigned(epochId: number): Promise<boolean> {
    const cfg = getConfig(this.network);
    const hash = await withRetry(`${this.label} rewardsHash(${epochId})`, cfg.rpcRetries, () =>
      flareSystemsManager(this.network).rewardsHash(epochId),
    );
    return Boolean(hash) && hash !== ZERO_BYTES32;
  }

  private async buildProof(epochId: number): Promise<RewardClaimWithProof | null> {
    const data = await getRewardsData(this.network, epochId);
    if (!data) {
      return null;
    }
    const claim = findClaim(data, this.beneficiary, this.claimType);
    if (!claim) {
      return null;
    }
    if (Number(claim.body.rewardEpochId) !== epochId) {
      log.warn(
        `[${this.label}] Epoch ${epochId}: distribution row reports epoch ${claim.body.rewardEpochId}; skipping.`,
      );
      return null;
    }
    if (!verifyClaim(claim, data.merkleRoot)) {
      const msg = `[${this.label}] Epoch ${epochId}: Merkle proof does not match published root ${data.merkleRoot}.`;
      if (getConfig(this.network).merkleStrict) {
        throw new Error(msg + " (MERKLE_STRICT is on)");
      }
      log.warn(msg + " Proceeding anyway; set MERKLE_STRICT=true to refuse.");
    }
    return claim;
  }

  async collectClaimable(specificEpoch?: number): Promise<ClaimableReward[]> {
    const { start, end } = await this.getEpochRange();
    if (end < start) {
      return [];
    }

    let candidates: number[];
    if (specificEpoch !== undefined) {
      if (specificEpoch < start || specificEpoch > end) {
        log.warn(`[${this.label}] Epoch ${specificEpoch} is outside the claimable range ${start}-${end}.`);
        return [];
      }
      candidates = [];
      for (let e = start; e <= specificEpoch; e++) {
        candidates.push(e);
      }
    } else {
      candidates = [];
      for (let e = start; e <= end; e++) {
        candidates.push(e);
      }
    }

    if (this.isProofBased && candidates.length > 0) {
      const claimed = await claimedEpochs(this.network, this.beneficiary, this.claimType, start);
      candidates = candidates.filter((e) => !claimed.has(e));
    }

    const cfg = getConfig(this.network);
    const signed = await mapWithConcurrency(candidates, cfg.fetchConcurrency, async (epochId) => {
      return (await this.isHashSigned(epochId)) ? epochId : null;
    });
    const open = signed.filter((e): e is number => e !== null);

    const proofs = await mapWithConcurrency(open, cfg.fetchConcurrency, async (epochId) => {
      const proof = await this.buildProof(epochId);
      return proof ? { epochId, proof } : null;
    });

    const rewards: ClaimableReward[] = [];
    for (const entry of proofs) {
      if (!entry) {
        continue;
      }
      const amount = entry.proof.body.amount;
      if (amount < cfg.minClaimWei) {
        log.debug(`[${this.label}] Skipping epoch ${entry.epochId}: ${formatEther(amount)} below MIN_CLAIM_WEI.`);
        continue;
      }
      rewards.push({ epochId: entry.epochId, amount, proof: entry.proof });
    }
    return rewards.sort((a, b) => a.epochId - b.epochId);
  }

  async claim(rewards: ClaimableReward[], dryRun: boolean): Promise<ClaimResult> {
    if (rewards.length === 0) {
      log.info(`[${this.label}] No claimable rewards found.`);
      return { network: this.network, claimType: this.claimType, epochs: [], total: 0n, skipped: true, dryRun };
    }

    const cfg = getConfig(this.network);
    const total = rewards.reduce((acc, r) => acc + r.amount, 0n);
    const epochs = rewards.map((r) => r.epochId);
    const lastEpoch = epochs[epochs.length - 1] as number;

    log.info(`[${this.label}] ${rewards.length} epoch(s) claimable, total ${formatEther(total)}`);
    for (const r of rewards) {
      log.info(`[${this.label}]   epoch ${r.epochId}: ${formatEther(r.amount)}`);
    }

    if (!cfg.recipient) {
      throw new Error(`${this.network}: CLAIM_RECIPIENT_ADDRESS is not set.`);
    }

    const wallet = executorWallet(this.network);
    const rm = rewardManager(this.network).connect(wallet) as ReturnType<typeof rewardManager>;
    const proofs = rewards.map((r) => r.proof);
    const args = [this.beneficiary, cfg.recipient, lastEpoch, cfg.wrap, proofs] as const;

    const gas = await withRetry(`${this.label} estimateGas`, cfg.rpcRetries, () =>
      rm.claim.estimateGas(...args),
    );
    const fee = await wallet.provider!.getFeeData();
    const rawPrice = fee.maxFeePerGas ?? fee.gasPrice ?? 0n;
    const gasPrice = rawPrice > cfg.minGasPriceWei ? rawPrice : cfg.minGasPriceWei;
    const estCost = gas * gasPrice;
    const balance = await wallet.provider!.getBalance(wallet.address);

    const addr = (a: string) => hyperlink(a, getConfig(this.network).profile.explorerAddressUrl(a));

    log.info(
      `[${this.label}] Executor ${addr(wallet.address)} balance ${formatEther(balance)}, gas ${gas} @ ${gasPrice} wei (~${formatEther(estCost)}).`,
    );
    if (balance < estCost) {
      throw new Error(
        `${this.network}: executor balance ${formatEther(balance)} below estimated tx cost ${formatEther(estCost)}.`,
      );
    }

    if (cfg.skipBelowGas && total <= estCost) {
      log.warn(
        `[${this.label}] Skipping: reward ${formatEther(total)} does not exceed gas cost ${formatEther(estCost)} (SKIP_BELOW_GAS).`,
      );
      return { network: this.network, claimType: this.claimType, epochs, total, skipped: true, dryRun };
    }

    if (dryRun) {
      log.info(`[${this.label}] Dry run: would claim epochs ${epochs.join(", ")} to ${addr(cfg.recipient)}.`);
      return { network: this.network, claimType: this.claimType, epochs, total, skipped: false, dryRun: true };
    }

    const tx = await rm.claim(...args, { gasLimit: (gas * 12n) / 10n });
    const txLink = hyperlink(tx.hash, getConfig(this.network).profile.explorerTxUrl(tx.hash));
    log.info(`[${this.label}] Submitted claim tx ${txLink}; awaiting ${cfg.txConfirmations} confirmation(s)...`);

    const receipt = await withTimeout(
      tx.wait(cfg.txConfirmations),
      cfg.txTimeoutMs,
      `${this.label} tx ${tx.hash} confirmation`,
    );
    if (!receipt || receipt.status !== 1) {
      throw new Error(
        `${this.network}: claim tx ${tx.hash} was mined but reverted (status ${receipt?.status ?? "unknown"}).`,
      );
    }

    log.info(
      `[${this.label}] Confirmed in block ${receipt.blockNumber}. Claimed ${formatEther(total)}. ${txLink}`,
    );
    await notify(
      "info",
      `[${this.label}] Claimed ${formatEther(total)} for epochs ${epochs.join(", ")} (tx ${tx.hash}).`,
    );

    return {
      network: this.network,
      claimType: this.claimType,
      epochs,
      total,
      txHash: tx.hash,
      skipped: false,
      dryRun: false,
    };
  }

  async run(specificEpoch: number | undefined, dryRun: boolean): Promise<ClaimResult> {
    const rewards = await this.collectClaimable(specificEpoch);
    return this.claim(rewards, dryRun);
  }
}

export function resolveClaimersForNetwork(network: Network, type?: ClaimType): Claimer[] {
  const cfg = getConfig(network);
  if (type !== undefined) {
    return [Claimer.forType(network, type)];
  }
  const out: Claimer[] = [];
  if (cfg.identityAddress) {
    out.push(new Claimer(network, ClaimType.FEE, cfg.identityAddress));
  }
  if (cfg.signingPolicyAddress) {
    out.push(new Claimer(network, ClaimType.DIRECT, cfg.signingPolicyAddress));
  }
  return out;
}

export function resolveClaimers(type?: ClaimType, networks: Network[] = getNetworks()): Claimer[] {
  const out: Claimer[] = [];
  for (const network of networks) {
    out.push(...resolveClaimersForNetwork(network, type));
  }
  if (out.length === 0) {
    throw new Error(
      "No beneficiaries configured. Set IDENTITY_ADDRESS / SIGNING_POLICY_ADDRESS (optionally prefixed " +
        "per network, e.g. FLARE_IDENTITY_ADDRESS, SONGBIRD_IDENTITY_ADDRESS).",
    );
  }
  return out;
}
