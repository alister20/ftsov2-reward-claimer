import * as dotenv from "dotenv";
import { z } from "zod";
import { isAddress } from "ethers";

dotenv.config();

export type Network = "flare" | "songbird";

export const ALL_NETWORKS: Network[] = ["flare", "songbird"];

export interface NetworkProfile {
  network: Network;
  rpc: string;
  flareSystemsManager: string;
  rewardManager: string;
  rewardsBaseUrl: (epochId: number) => string;
  explorerTxUrl: (txHash: string) => string;
  explorerAddressUrl: (address: string) => string;
}

const EXPLORER: Record<Network, string> = {
  flare: "https://flare-explorer.flare.network",
  songbird: "https://songbird-explorer.flare.network",
};

const DEFAULT_RPC: Record<Network, string> = {
  flare: "https://flare-api.flare.network/ext/bc/C/rpc",
  songbird: "https://songbird-api.flare.network/ext/bc/C/rpc",
};

const CONTRACTS: Record<Network, { fsm: string; rm: string }> = {
  flare: {
    fsm: "0x89e50DC0380e597ecE79c8494bAAFD84537AD0D4",
    rm: "0xC8f55c5aA2C752eE285Bd872855C749f4ee6239B",
  },
  songbird: {
    fsm: "0x421c69E22f48e14Fc2d2Ee3812c59bfb81c38516",
    rm: "0xE26AD68b17224951b5740F33926Cc438764eB9a7",
  },
};

function rewardsUrl(network: Network, epochId: number): string {
  switch (network) {
    case "flare":
      return `https://raw.githubusercontent.com/flare-foundation/fsp-rewards/refs/heads/main/flare/${epochId}/reward-distribution-data-tuples.json`;
    case "songbird":
      return `https://raw.githubusercontent.com/flare-foundation/fsp-rewards/refs/heads/main/songbird/${epochId}/reward-distribution-data-tuples.json`;
  }
}

function env(network: Network, key: string): string | undefined {
  const scoped = process.env[`${network.toUpperCase()}_${key}`];
  if (scoped !== undefined && scoped !== "") {
    return scoped;
  }
  const shared = process.env[key];
  return shared !== undefined && shared !== "" ? shared : undefined;
}

function requireAddress(value: string | undefined, label: string): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (!isAddress(value)) {
    throw new Error(`${label} is not a valid 0x address: "${value}"`);
  }
  return value;
}

function requireKey(value: string | undefined, label: string): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (!/^0x[0-9a-fA-F]{64}$/.test(value)) {
    throw new Error(`${label} must be a 0x-prefixed 32 byte hex private key`);
  }
  return value;
}

export interface AppConfig {
  profile: NetworkProfile;
  executorKey?: string;
  recipient?: string;
  identityAddress?: string;
  signingPolicyAddress?: string;
  wrap: boolean;
  minClaimWei: bigint;
  fetchConcurrency: number;
  fetchRetries: number;
  rpcRetries: number;
  cacheDir: string;
  autoIntervalMs: number;
  minGasPriceWei: bigint;
  txConfirmations: number;
  txTimeoutMs: number;
  skipBelowGas: boolean;
  merkleStrict: boolean;
  notifyWebhookUrl?: string;
}

const SharedSchema = z.object({
  WRAP_REWARDS: z
    .string()
    .optional()
    .transform((v) => (v ?? "true").toLowerCase() !== "false"),
  MIN_CLAIM_WEI: z
    .string()
    .optional()
    .transform((v) => BigInt(v && v.length > 0 ? v : "0")),
  FETCH_CONCURRENCY: z
    .string()
    .optional()
    .transform((v) => Math.max(1, Number(v ?? "5"))),
  FETCH_RETRIES: z
    .string()
    .optional()
    .transform((v) => Math.max(0, Number(v ?? "4"))),
  CACHE_DIR: z
    .string()
    .optional()
    .transform((v) => v || ".cache"),
  AUTO_INTERVAL_MINUTES: z
    .string()
    .optional()
    .transform((v) => Math.max(1, Number(v ?? "12"))),
  RPC_RETRIES: z
    .string()
    .optional()
    .transform((v) => Math.max(0, Number(v ?? "3"))),
  MIN_GAS_PRICE_WEI: z
    .string()
    .optional()
    .transform((v) => BigInt(v && v.length > 0 ? v : "25000000000")),
  TX_CONFIRMATIONS: z
    .string()
    .optional()
    .transform((v) => Math.max(1, Number(v ?? "1"))),
  TX_TIMEOUT_MS: z
    .string()
    .optional()
    .transform((v) => Math.max(10000, Number(v ?? "180000"))),
  SKIP_BELOW_GAS: z
    .string()
    .optional()
    .transform((v) => (v ?? "false").toLowerCase() === "true"),
  MERKLE_STRICT: z
    .string()
    .optional()
    .transform((v) => (v ?? "false").toLowerCase() === "true"),
  NOTIFY_WEBHOOK_URL: z
    .string()
    .optional()
    .transform((v) => (v && v.length > 0 ? v : undefined)),
});

const cache = new Map<Network, AppConfig>();

export function getNetworks(): Network[] {
  const raw = process.env.NETWORKS ?? process.env.NETWORK;
  if (!raw || raw.trim() === "") {
    throw new Error("Set NETWORKS (e.g. NETWORKS=flare,songbird) or NETWORK in the environment.");
  }
  const parsed = raw
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter((s) => s.length > 0);
  const result: Network[] = [];
  for (const candidate of parsed) {
    if (!ALL_NETWORKS.includes(candidate as Network)) {
      throw new Error(`Unknown network "${candidate}". Valid: ${ALL_NETWORKS.join(", ")}`);
    }
    if (!result.includes(candidate as Network)) {
      result.push(candidate as Network);
    }
  }
  if (result.length === 0) {
    throw new Error("No valid networks resolved from NETWORKS/NETWORK.");
  }
  return result;
}

export function getConfig(network: Network): AppConfig {
  const hit = cache.get(network);
  if (hit) {
    return hit;
  }

  const shared = SharedSchema.safeParse(process.env);
  if (!shared.success) {
    const issues = shared.error.issues.map((i) => `  - ${i.path.join(".")}: ${i.message}`).join("\n");
    throw new Error(`Invalid environment configuration:\n${issues}`);
  }
  const s = shared.data;

  const rpcOverride = env(network, "RPC");
  const profile: NetworkProfile = {
    network,
    rpc: rpcOverride ?? DEFAULT_RPC[network],
    flareSystemsManager: CONTRACTS[network].fsm,
    rewardManager: CONTRACTS[network].rm,
    rewardsBaseUrl: (epochId: number) => rewardsUrl(network, epochId),
    explorerTxUrl: (txHash: string) => `${EXPLORER[network]}/tx/${txHash}`,
    explorerAddressUrl: (address: string) => `${EXPLORER[network]}/address/${address}`,
  };

  const config: AppConfig = {
    profile,
    executorKey: requireKey(env(network, "CLAIM_EXECUTOR_PRIVATE_KEY"), `${network} CLAIM_EXECUTOR_PRIVATE_KEY`),
    recipient: requireAddress(env(network, "CLAIM_RECIPIENT_ADDRESS"), `${network} CLAIM_RECIPIENT_ADDRESS`),
    identityAddress: requireAddress(env(network, "IDENTITY_ADDRESS"), `${network} IDENTITY_ADDRESS`),
    signingPolicyAddress: requireAddress(
      env(network, "SIGNING_POLICY_ADDRESS"),
      `${network} SIGNING_POLICY_ADDRESS`,
    ),
    wrap: s.WRAP_REWARDS,
    minClaimWei: s.MIN_CLAIM_WEI,
    fetchConcurrency: s.FETCH_CONCURRENCY,
    fetchRetries: s.FETCH_RETRIES,
    rpcRetries: s.RPC_RETRIES,
    cacheDir: s.CACHE_DIR,
    autoIntervalMs: s.AUTO_INTERVAL_MINUTES * 60 * 1000,
    minGasPriceWei: s.MIN_GAS_PRICE_WEI,
    txConfirmations: s.TX_CONFIRMATIONS,
    txTimeoutMs: s.TX_TIMEOUT_MS,
    skipBelowGas: s.SKIP_BELOW_GAS,
    merkleStrict: s.MERKLE_STRICT,
    notifyWebhookUrl: s.NOTIFY_WEBHOOK_URL,
  };

  cache.set(network, config);
  return config;
}

export function autoIntervalMs(): number {
  return getConfig(getNetworks()[0] as Network).autoIntervalMs;
}

export const ZERO_BYTES32 = "0x0000000000000000000000000000000000000000000000000000000000000000";
