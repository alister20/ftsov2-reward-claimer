import { promises as fs } from "fs";
import * as path from "path";
import { AbiCoder, id, zeroPadValue } from "ethers";
import { flareSystemsManager, provider } from "./chain";
import { getConfig, Network } from "./config";
import { log } from "./logger";
import { withRetry } from "./retry";
import { CLAIM_TYPE_NAMES, ClaimType } from "./types";

const REWARD_CLAIMED_TOPIC = id("RewardClaimed(address,address,address,uint24,uint8,uint120)");
const SCAN_CHUNK_BLOCKS = 100000;
// Ignore the newest blocks so a shallow reorg cannot persist a claim event that
// later disappears; re-submitting a just-claimed epoch is harmless (the contract
// skips processed claims), but wrongly recording one as claimed would skip it forever.
const CONFIRMATION_LAG_BLOCKS = 50;

interface ClaimedScanState {
  fromBlock: number;
  toBlock: number;
  epochs: number[];
}

function stateFilePath(network: Network, beneficiary: string, claimType: ClaimType): string {
  const cfg = getConfig(network);
  const name = CLAIM_TYPE_NAMES[claimType].toLowerCase();
  return path.resolve(cfg.cacheDir, network, `claimed-${name}-${beneficiary.toLowerCase()}.json`);
}

async function readState(file: string): Promise<ClaimedScanState | null> {
  try {
    const raw = JSON.parse(await fs.readFile(file, "utf8")) as ClaimedScanState;
    if (
      !Number.isInteger(raw.fromBlock) ||
      !Number.isInteger(raw.toBlock) ||
      !Array.isArray(raw.epochs) ||
      raw.epochs.some((e) => !Number.isInteger(e))
    ) {
      return null;
    }
    return raw;
  } catch {
    return null;
  }
}

async function writeState(file: string, state: ClaimedScanState): Promise<void> {
  try {
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, JSON.stringify(state), "utf8");
  } catch (error) {
    log.warn(`Could not persist claimed-epoch state to ${file}: ${String(error)}`);
  }
}

/**
 * Returns the reward epochs (>= firstEpoch) whose claim for this beneficiary and
 * claim type has already been executed on-chain, resolved from RewardClaimed
 * events. The RewardManager exposes no per-claim view for FEE/DIRECT execution
 * state (getNextClaimableRewardEpochId only tracks weight-based progress), so
 * events are the only chain-truth source. Scan progress is cached on disk; after
 * the one-time backfill each call only scans the blocks since the previous run.
 */
export async function claimedEpochs(
  network: Network,
  beneficiary: string,
  claimType: ClaimType,
  firstEpoch: number,
): Promise<Set<number>> {
  const cfg = getConfig(network);
  const label = `${network}/${CLAIM_TYPE_NAMES[claimType]}`;

  const startInfo = await withRetry(`${label} getRewardEpochStartInfo(${firstEpoch})`, cfg.rpcRetries, () =>
    flareSystemsManager(network).getRewardEpochStartInfo(firstEpoch),
  );
  // Claims for an epoch can only be executed after that epoch ends, so scanning
  // from the first candidate epoch's start block covers every relevant event.
  const startBlock = Number(startInfo[1]);
  const tip = await withRetry(`${label} getBlockNumber`, cfg.rpcRetries, () =>
    provider(network).getBlockNumber(),
  );
  const scanTo = tip - CONFIRMATION_LAG_BLOCKS;

  const file = stateFilePath(network, beneficiary, claimType);
  let state = await readState(file);
  if (state && state.fromBlock > startBlock) {
    state = null;
  }

  const epochs = new Set<number>(state?.epochs ?? []);
  const scanFrom = state ? state.toBlock + 1 : startBlock;
  if (scanFrom > scanTo) {
    return epochs;
  }

  if (scanTo - scanFrom > SCAN_CHUNK_BLOCKS) {
    log.info(
      `[${label}] Scanning ${scanTo - scanFrom} blocks of claim history for ${beneficiary} (one-time backfill).`,
    );
  }

  const coder = AbiCoder.defaultAbiCoder();
  const beneficiaryTopic = zeroPadValue(beneficiary, 32);
  for (let lo = scanFrom; lo <= scanTo; lo += SCAN_CHUNK_BLOCKS) {
    const hi = Math.min(lo + SCAN_CHUNK_BLOCKS - 1, scanTo);
    const logs = await withRetry(`${label} getLogs ${lo}-${hi}`, cfg.rpcRetries, () =>
      provider(network).getLogs({
        address: cfg.profile.rewardManager,
        fromBlock: lo,
        toBlock: hi,
        topics: [REWARD_CLAIMED_TOPIC, beneficiaryTopic],
      }),
    );
    for (const entry of logs) {
      const [epochId, type] = coder.decode(["uint24", "uint8", "uint120"], entry.data);
      if (Number(type) === claimType) {
        epochs.add(Number(epochId));
      }
    }
  }

  await writeState(file, {
    fromBlock: Math.min(startBlock, state?.fromBlock ?? startBlock),
    toBlock: scanTo,
    epochs: [...epochs].sort((a, b) => a - b),
  });
  return epochs;
}
