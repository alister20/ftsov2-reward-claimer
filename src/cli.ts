#!/usr/bin/env node
import { Command } from "commander";
import { formatEther } from "ethers";
import { promises as fs } from "fs";
import * as path from "path";
import { ALL_NETWORKS, autoIntervalMs, getConfig, getNetworks, Network } from "./config";
import { hyperlink, log } from "./logger";
import { Claimer, ClaimResult, resolveClaimers } from "./claimer";
import { notify } from "./notify";
import { CLAIM_TYPE_NAMES, parseClaimType } from "./types";

const program = new Command();

program
  .name("ftso-claim")
  .description("FTSO v2 reward claimer for Flare and Songbird (multi-network)")
  .version("1.0.0");

function epochOption(value: string): number {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 0) {
    throw new Error(`Invalid epoch "${value}".`);
  }
  return n;
}

function selectNetworks(option?: string): Network[] {
  if (!option) {
    return getNetworks();
  }
  const requested = option
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter((s) => s.length > 0);
  const out: Network[] = [];
  for (const name of requested) {
    if (!ALL_NETWORKS.includes(name as Network)) {
      throw new Error(`Unknown network "${name}". Valid: ${ALL_NETWORKS.join(", ")}`);
    }
    if (!out.includes(name as Network)) {
      out.push(name as Network);
    }
  }
  if (out.length === 0) {
    throw new Error("--network was given but no valid network resolved.");
  }
  return out;
}

function heartbeatPath(): string {
  return path.resolve(getConfig(getNetworks()[0] as Network).cacheDir, "heartbeat");
}

async function writeHeartbeat(): Promise<void> {
  try {
    const file = heartbeatPath();
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, String(Date.now()), "utf8");
  } catch {
    /* heartbeat is best-effort */
  }
}

function groupByNetwork(claimers: Claimer[]): Map<Network, Claimer[]> {
  const groups = new Map<Network, Claimer[]>();
  for (const claimer of claimers) {
    const list = groups.get(claimer.network) ?? [];
    list.push(claimer);
    groups.set(claimer.network, list);
  }
  return groups;
}

interface RunSummary {
  results: ClaimResult[];
  failures: { label: string; message: string }[];
}

async function runAcrossNetworks(
  claimers: Claimer[],
  epoch: number | undefined,
  dryRun: boolean,
): Promise<RunSummary> {
  const groups = groupByNetwork(claimers);
  const results: ClaimResult[] = [];
  const failures: { label: string; message: string }[] = [];

  const tasks = [...groups.values()].map(async (group) => {
    for (const claimer of group) {
      try {
        results.push(await claimer.run(epoch, dryRun));
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        log.error(`[${claimer.label}] ${message}`);
        failures.push({ label: claimer.label, message });
        await notify("error", `[${claimer.label}] claim failed: ${message}`);
      }
    }
  });
  await Promise.all(tasks);
  return { results, failures };
}

function printSummary(summary: RunSummary): void {
  const claimed = summary.results.filter((r) => !r.skipped && !r.dryRun);
  const grandTotal = claimed.reduce((a, r) => a + r.total, 0n);
  const epochCount = claimed.reduce((a, r) => a + r.epochs.length, 0);
  log.info(
    `Summary: ${claimed.length} transaction(s) covering ${epochCount} epoch(s) sent, ` +
      `total ${formatEther(grandTotal)}, ${summary.failures.length} failure(s).`,
  );
  for (const f of summary.failures) {
    log.info(`  FAILED [${f.label}]: ${f.message}`);
  }
}

program
  .command("list")
  .description("List claimable reward epochs and amounts across all configured networks")
  .option("-t, --type <type>", "Restrict to a single claim type (direct, fee, wnat, mirror, cchain)")
  .option("-n, --network <name>", "Limit to specific network(s), comma-separated (flare, songbird)")
  .option("--json", "Emit machine-readable JSON instead of formatted text")
  .action(async (options) => {
    try {
      const type = options.type ? parseClaimType(options.type) : undefined;
      const claimers = resolveClaimers(type, selectNetworks(options.network));
      const report: Record<string, unknown>[] = [];

      await Promise.all(
        claimers.map(async (claimer) => {
          const rewards = await claimer.collectClaimable();
          const total = rewards.reduce((a, r) => a + r.amount, 0n);
          if (options.json) {
            report.push({
              network: claimer.network,
              claimType: CLAIM_TYPE_NAMES[claimer.claimType],
              beneficiary: claimer.beneficiary,
              total: total.toString(),
              epochs: rewards.map((r) => ({ epochId: r.epochId, amount: r.amount.toString() })),
            });
          } else if (rewards.length === 0) {
            log.info(`[${claimer.label}] No claimable rewards found.`);
          } else {
            log.info(`[${claimer.label}] total ${formatEther(total)} across ${rewards.length} epoch(s):`);
            for (const r of rewards) {
              log.info(`[${claimer.label}]   epoch ${r.epochId}: ${formatEther(r.amount)}`);
            }
          }
        }),
      );

      if (options.json) {
        console.log(JSON.stringify(report, null, 2));
      }
    } catch (error) {
      fail(error);
    }
  });

program
  .command("claim")
  .description("Claim FEE and DIRECT rewards across all configured networks at once")
  .option("-t, --type <type>", "Claim type (direct, fee, wnat, mirror, cchain); default claims FEE and DIRECT")
  .option("-e, --epoch <number>", "Only claim this reward epoch", epochOption)
  .option("-n, --network <name>", "Limit to specific network(s), comma-separated (flare, songbird)")
  .option("--dry-run", "Resolve and price the claim but do not broadcast")
  .action(async (options) => {
    try {
      const type = options.type ? parseClaimType(options.type) : undefined;
      const claimers = resolveClaimers(type, selectNetworks(options.network));
      const summary = await runAcrossNetworks(claimers, options.epoch, Boolean(options.dryRun));
      printSummary(summary);
      if (summary.failures.length > 0) {
        process.exit(1);
      }
    } catch (error) {
      fail(error);
    }
  });

program
  .command("auto")
  .description("Run continuously, claiming FEE and DIRECT rewards on every configured network")
  .option("-n, --network <name>", "Limit to specific network(s), comma-separated (flare, songbird)")
  .option("--dry-run", "Resolve and price claims each cycle but never broadcast")
  .action(async (options) => {
    const interval = autoIntervalMs();
    const networks = selectNetworks(options.network);
    let stopping = false;
    const onSignal = () => {
      log.info("Shutdown signal received; finishing current cycle then exiting.");
      stopping = true;
    };
    process.on("SIGINT", onSignal);
    process.on("SIGTERM", onSignal);

    log.info(
      `Auto-claimer started on [${networks.join(", ")}], interval ${interval / 60000} min, dry-run=${Boolean(
        options.dryRun,
      )}.`,
    );

    await writeHeartbeat();
    while (!stopping) {
      try {
        const claimers = resolveClaimers(undefined, networks);
        const summary = await runAcrossNetworks(claimers, undefined, Boolean(options.dryRun));
        printSummary(summary);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        log.error(`Cycle failed: ${message}`);
        await notify("error", `Auto-claimer cycle failed: ${message}`);
      }
      await writeHeartbeat();
      if (stopping) {
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, interval));
    }
    log.info("Auto-claimer stopped.");
  });

program
  .command("status")
  .description("Show network, contract addresses and claimable epoch range per beneficiary")
  .option("-n, --network <name>", "Limit to specific network(s), comma-separated (flare, songbird)")
  .action(async (options) => {
    try {
      const networks = selectNetworks(options.network);
      for (const network of networks) {
        const cfg = getConfig(network);
        const rm = cfg.profile.rewardManager;
        log.info(`${network}: RPC ${cfg.profile.rpc}`);
        log.info(`${network}: RewardManager ${hyperlink(rm, cfg.profile.explorerAddressUrl(rm))}`);
      }
      await Promise.all(
        resolveClaimers(undefined, networks).map(async (claimer) => {
          const { start, end } = await claimer.getEpochRange();
          const range =
            start > end
              ? `nothing claimable (next eligible ${start}, latest signed ${end})`
              : `claimable range ${start}-${end}`;
          const b = claimer.beneficiary;
          const link = hyperlink(b, getConfig(claimer.network).profile.explorerAddressUrl(b));
          log.info(`[${claimer.label}] beneficiary ${link}: ${range}`);
        }),
      );
    } catch (error) {
      fail(error);
    }
  });

program
  .command("healthcheck")
  .description("Exit 0 if the auto-claimer wrote a recent heartbeat, non-zero otherwise")
  .action(async () => {
    try {
      const raw = await fs.readFile(heartbeatPath(), "utf8");
      const age = Date.now() - Number(raw);
      const maxAge = autoIntervalMs() * 2 + getConfig(getNetworks()[0] as Network).txTimeoutMs;
      if (!Number.isFinite(age) || age > maxAge) {
        log.error(`Heartbeat is stale (${Math.round(age / 1000)}s old).`);
        process.exit(1);
      }
      log.info(`Heartbeat OK (${Math.round(age / 1000)}s old).`);
    } catch (error) {
      log.error(`No usable heartbeat: ${error instanceof Error ? error.message : String(error)}`);
      process.exit(1);
    }
  });

function fail(error: unknown): never {
  log.error(error instanceof Error ? error.message : "An unknown error occurred.");
  process.exit(1);
}

program.parseAsync().catch(fail);
