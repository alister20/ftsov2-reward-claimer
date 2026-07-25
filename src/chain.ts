import { BaseContract, Contract, JsonRpcProvider, Wallet } from "ethers";
import { getConfig, Network } from "./config";
import { RewardClaimWithProof } from "./types";

export interface RewardManagerContract extends BaseContract {
  getNextClaimableRewardEpochId(owner: string): Promise<bigint>;
  getRewardEpochIdsWithClaimableRewards(): Promise<[bigint, bigint]>;
  getUnclaimedRewardState(
    beneficiary: string,
    epochId: number,
    claimType: number,
  ): Promise<{ initialised: boolean; amount: bigint; weight: bigint }>;
  getCurrentRewardEpochId(): Promise<bigint>;
  claim: {
    (
      owner: string,
      recipient: string,
      epochId: number,
      wrap: boolean,
      proofs: RewardClaimWithProof[],
      overrides?: { gasLimit?: bigint },
    ): Promise<{
      hash: string;
      wait(confirms?: number): Promise<{ blockNumber: number; status: number | null } | null>;
    }>;
    estimateGas(
      owner: string,
      recipient: string,
      epochId: number,
      wrap: boolean,
      proofs: RewardClaimWithProof[],
    ): Promise<bigint>;
  };
  connect(runner: unknown): RewardManagerContract;
}

export interface FlareSystemsManagerContract extends BaseContract {
  rewardsHash(epochId: number): Promise<string>;
  getCurrentRewardEpochId(): Promise<bigint>;
  getRewardEpochStartInfo(epochId: number): Promise<[bigint, bigint]>;
}

const REWARD_MANAGER_ABI = [
  "function getNextClaimableRewardEpochId(address _rewardOwner) view returns (uint256)",
  "function getRewardEpochIdsWithClaimableRewards() view returns (uint24 _startEpochId, uint24 _endEpochId)",
  "function getUnclaimedRewardState(address _beneficiary, uint24 _rewardEpochId, uint8 _claimType) view returns (tuple(bool initialised, uint120 amount, uint128 weight) _state)",
  "function getCurrentRewardEpochId() view returns (uint24)",
  "function claim(address _rewardOwner, address _recipient, uint24 _rewardEpochId, bool _wrap, tuple(bytes32[] merkleProof, tuple(uint24 rewardEpochId, bytes20 beneficiary, uint120 amount, uint8 claimType) body)[] _proofs) returns (uint256 _rewardAmountWei)",
];

const FLARE_SYSTEMS_MANAGER_ABI = [
  "function rewardsHash(uint256) view returns (bytes32)",
  "function getCurrentRewardEpochId() view returns (uint24)",
  "function getRewardEpochStartInfo(uint24) view returns (uint64 _rewardEpochStartTs, uint64 _rewardEpochStartBlock)",
];

const providers = new Map<Network, JsonRpcProvider>();

export function provider(network: Network): JsonRpcProvider {
  let p = providers.get(network);
  if (!p) {
    p = new JsonRpcProvider(getConfig(network).profile.rpc);
    providers.set(network, p);
  }
  return p;
}

export function rewardManager(network: Network): RewardManagerContract {
  return new Contract(
    getConfig(network).profile.rewardManager,
    REWARD_MANAGER_ABI,
    provider(network),
  ) as unknown as RewardManagerContract;
}

export function flareSystemsManager(network: Network): FlareSystemsManagerContract {
  return new Contract(
    getConfig(network).profile.flareSystemsManager,
    FLARE_SYSTEMS_MANAGER_ABI,
    provider(network),
  ) as unknown as FlareSystemsManagerContract;
}

export function executorWallet(network: Network): Wallet {
  const key = getConfig(network).executorKey;
  if (!key) {
    throw new Error(`${network}: CLAIM_EXECUTOR_PRIVATE_KEY is not set; cannot sign claim transactions.`);
  }
  return new Wallet(key, provider(network));
}
