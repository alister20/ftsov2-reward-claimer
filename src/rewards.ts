import { promises as fs } from "fs";
import * as path from "path";
import { getConfig, Network } from "./config";
import { log } from "./logger";
import { RewardsData, RewardsDataSchema } from "./types";

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function cachePath(network: Network, epochId: number): Promise<string> {
  const cfg = getConfig(network);
  const dir = path.resolve(cfg.cacheDir, network);
  await fs.mkdir(dir, { recursive: true });
  return path.join(dir, `${epochId}.json`);
}

async function readCache(network: Network, epochId: number): Promise<RewardsData | null> {
  try {
    const raw = await fs.readFile(await cachePath(network, epochId), "utf8");
    return RewardsDataSchema.parse(JSON.parse(raw));
  } catch {
    return null;
  }
}

async function writeCache(network: Network, epochId: number, data: unknown): Promise<void> {
  try {
    await fs.writeFile(await cachePath(network, epochId), JSON.stringify(data), "utf8");
  } catch (error) {
    log.warn(`[${network}] Could not persist cache for epoch ${epochId}: ${String(error)}`);
  }
}

async function fetchWithRetry(url: string, retries: number): Promise<unknown> {
  let attempt = 0;
  let lastError: unknown;
  while (attempt <= retries) {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 20000);
      const res = await fetch(url, { signal: controller.signal });
      clearTimeout(timer);
      if (res.status === 404) {
        return null;
      }
      if (!res.ok) {
        throw new Error(`HTTP ${res.status}`);
      }
      return await res.json();
    } catch (error) {
      lastError = error;
      const backoff = Math.min(8000, 500 * 2 ** attempt);
      log.debug(`Fetch attempt ${attempt + 1} failed (${String(error)}); retrying in ${backoff}ms`);
      await sleep(backoff);
      attempt += 1;
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

export async function getRewardsData(network: Network, epochId: number): Promise<RewardsData | null> {
  const cfg = getConfig(network);

  const cached = await readCache(network, epochId);
  if (cached) {
    log.debug(`[${network}] Reward data for epoch ${epochId} served from cache`);
    return cached;
  }

  const url = cfg.profile.rewardsBaseUrl(epochId);
  let raw: unknown;
  try {
    raw = await fetchWithRetry(url, cfg.fetchRetries);
  } catch (error) {
    log.error(`[${network}] Failed to fetch reward data for epoch ${epochId}: ${String(error)}`);
    return null;
  }
  if (raw === null) {
    return null;
  }

  const parsed = RewardsDataSchema.safeParse(raw);
  if (!parsed.success) {
    log.error(`[${network}] Reward data for epoch ${epochId} failed validation: ${parsed.error.message}`);
    return null;
  }

  await writeCache(network, epochId, raw);
  return parsed.data;
}

export async function mapWithConcurrency<T, R>(
  items: T[],
  limit: number,
  worker: (item: T) => Promise<R>,
): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let cursor = 0;

  async function runner(): Promise<void> {
    while (true) {
      const index = cursor;
      cursor += 1;
      if (index >= items.length) {
        return;
      }
      results[index] = await worker(items[index] as T);
    }
  }

  const pool = Array.from({ length: Math.min(limit, items.length) }, () => runner());
  await Promise.all(pool);
  return results;
}
