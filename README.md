# ftsov2-reward-claimer

A reward claimer for FTSO v2 on Flare and Songbird. It finds your unclaimed
FEE and DIRECT rewards, builds the Merkle proofs, and sends the claim through
an executor account. It can run as a one-shot CLI or as a long-running
auto-claimer.

It is **multi-network**: list `NETWORKS=flare,songbird` and every command
operates on both chains in the same run. Each network gets its own provider,
executor wallet and reward cache, and the networks are processed in parallel so
Flare and Songbird claim at the same time rather than one after the other.

## Built by Burst FTSO

This tool was built and is maintained by **Burst FTSO**. If it saved you time,
a delegation is always appreciated, and feel free to reach out:

- Twitter / X: [@Burstnodes](https://x.com/Burstnodes)

Questions, bug reports and feature requests are welcome through either channel.

## Features

- **One run, every chain.** Configure `NETWORKS=flare,songbird` and a single
  `list`, `claim`, `auto` or `status` covers them all. Networks run in
  parallel, so Flare and Songbird are claimed simultaneously.
- **FEE and DIRECT out of the box**, plus `WNAT`, `MIRROR` and `CCHAIN` via
  `--type` whenever you need them.
- **Per-network identities and keys** with a shared fallback — different
  executor/identity/recipient per chain, or one set shared across all of them.
- **Smart epoch discovery.** For FEE and DIRECT claims it scans the entire
  on-chain claimable window and resolves which epochs were already executed
  from `RewardClaimed` events (cached incrementally on disk). It deliberately
  does NOT trust `getNextClaimableRewardEpochId(beneficiary)` for these types:
  that cursor only tracks weight-based (WNAT/MIRROR) progress, and any claim tx
  for the owner — e.g. an external `autoClaim` service — pushes it past FEE
  epochs whose proofs were never submitted, silently stranding them until
  expiry. Weight-based types still use the cursor. In all cases it only acts on
  epochs whose rewards hash is signed and that contain a proof for this
  beneficiary.
- **Single batched transaction.** All pending epochs for a beneficiary are
  claimed in one tx up to the latest epoch — cheaper than one tx per epoch.
- **Local Merkle verification.** Every proof is checked against the published
  Merkle root before a single unit of gas is spent, so a corrupted, stale or
  tampered reward file is caught up front. `MERKLE_STRICT=true` makes a
  mismatch fatal; by default it warns loudly and continues.
- **Honest gas safety.** Gas is estimated, the executor balance is checked
  against a realistic cost (with a network gas-price floor so a misreporting
  node can't make the check pass falsely), and a 20% gas-limit buffer is added.
- **Revert-aware.** After sending, the receipt status is verified — a
  mined-but-reverted transaction is reported as a failure, never as a success.
- **Stuck-tx protection.** Confirmations are configurable and there is a hard
  timeout, so the auto-claimer never hangs forever on a dropped transaction.
- **Two dust filters.** A fixed `MIN_CLAIM_WEI` floor, plus an optional
  `SKIP_BELOW_GAS` mode that skips a claim when the reward wouldn't even cover
  its own gas.
- **Dry-run everything.** `--dry-run` resolves, verifies and prices a claim end
  to end without sending it.
- **Resilient I/O.** Reward files are validated, cached on disk per network,
  and downloaded with bounded concurrency and backoff; flaky JSON-RPC reads are
  retried with backoff too.
- **Fault isolation + real exit codes.** A misconfigured or unreachable chain
  is logged, skipped and counted; `claim` exits non-zero if anything failed and
  prints a summary, so cron/systemd/CI can actually detect problems.
- **Notifications.** Optional `NOTIFY_WEBHOOK_URL` gets a JSON POST on every
  successful claim and every failure (Discord/Slack-style or any JSON sink).
- **Long-running auto mode** with a configurable interval, graceful
  `SIGINT`/`SIGTERM` shutdown, a heartbeat file and a `healthcheck` command
  wired into the Docker `HEALTHCHECK`.
- **Machine-readable output.** `list --json` for scripting and dashboards.
- **Strict startup validation.** Bad addresses or keys are caught immediately
  with a clear message, not deep inside a transaction.
- **Tested.** A unit suite (`npm test`) covers proof matching, Merkle
  verification, schema parsing and the concurrency pool.
- **Docker-ready** for both the one-off CLI and the background auto-claimer.

## How claiming works

Two account types matter:

- **FEE (type 1)** — the data provider's fee rewards. The beneficiary is your
  **identity address**.
- **DIRECT (type 0)** — direct reward claims. The beneficiary is your
  **signing policy address**.

Types `WNAT`, `MIRROR` and `CCHAIN` are also understood by `--type` if you ever
need them, but FEE and DIRECT are the usual ones.

### The three accounts (and why this tool never holds your keys)

Claiming involves three different accounts. Keeping them straight is the
whole setup:

| Role | What it is | What it does | Key needed by this tool? |
|---|---|---|---|
| **Beneficiary** | The account the rewards are *owed to* — your **identity address** for FEE, your **signing-policy address** for DIRECT | Signs the **one-time** authorisation (below). Never used again. | **No.** This tool never touches the beneficiary key. |
| **Executor** | A throwaway hot wallet you create | Signs and pays **gas** for the claim transactions | **Yes** — `*_CLAIM_EXECUTOR_PRIVATE_KEY` |
| **Recipient** | Where the money lands | Receives the claimed rewards (wrapped to WNAT/WSGB if `WRAP_REWARDS=true`) | No — address only, `*_CLAIM_RECIPIENT_ADDRESS` |

The point: you authorise a low-value **executor** to do the gas-paying
busywork so your valuable identity / signing-policy keys stay offline and
are never loaded into this (or any) automated tool. The executor can
never redirect funds — rewards only ever go to the **recipient** you
pre-registered.

### One-time on-chain setup (do this once per network, per beneficiary)

These transactions are signed **by the beneficiary account** — once —
*not* by the executor. They call the **`ClaimSetupManager`** contract:

1. **Authorise the executor** — `setClaimExecutors(address[] _executors)`

2. **Allow the recipient** — `setAllowedClaimRecipients(address[] _recipients)`

   **Skip this if the recipient is the beneficiary itself** — the reward
   owner is always implicitly an allowed recipient. You only need it
   when rewards go to a *different* address than the beneficiary.

> Note: these are the **exact contract function signatures** (plural,
> `address[]` arrays). Some explorer UIs label them "function N" in the
> Write tab — that numbering is just UI ordering, not part of the
> contract, and differs per explorer; ignore it and match by name.

Do this from the right beneficiary for the reward types you claim:

- Claiming **FEE**? Run it **from your identity address**.
- Claiming **DIRECT**? Run it **from your signing-policy address**.
- Claiming **both** (the usual case)? Do it from **both** accounts.
  Authorising only one is the #1 setup mistake — the other type then
  silently fails to claim.

| Network | ClaimSetupManager (verify via registry) |
|---|---|
| Flare | `0xD56c0Ea37B848939B59e6F5Cda119b3fA473b5eB` |
| Songbird | `0xDD138B38d87b0F95F6c3e13e78FFDF2588F1732d` |

After setup, the executor wallet just needs a little gas; this tool does
the rest.

> **Verify before relying on `auto`:** `list` and `status` need only the
> beneficiary addresses, so run them first to confirm rewards are visible.
> Then do a `claim --dry-run`. If a real `claim` reverts with an
> authorisation/executor error, it almost always means
> `setClaimExecutors` was sent from the wrong account — re-check it was
> signed by the **beneficiary** (identity for FEE, signing-policy for
> DIRECT) and that the executor address there exactly matches the wallet
> behind `*_CLAIM_EXECUTOR_PRIVATE_KEY`.

## Setup

```bash
npm install
cp .env.template .env   # then fill it in
npm run build
npm test                # optional: run the unit suite
```

`npm run build` compiles to `dist/` via `tsconfig.build.json`. `npm run
typecheck` type-checks everything (including tests) without emitting, and
`npm run dev` runs the CLI straight from TypeScript.

### Environment variables

Pick the networks first:

| Variable | Required | Meaning |
|---|---|---|
| `NETWORKS` | yes | Comma list, e.g. `flare,songbird`. `NETWORK` (single value) is still accepted as a fallback. |

The address/key variables are **per network with a shared fallback**. For a
given network the tool looks for `<NETWORK>_<NAME>` first (e.g.
`SONGBIRD_IDENTITY_ADDRESS`) and falls back to the unprefixed `<NAME>` if that
isn't set. This lets Flare and Songbird use different identities/executors while
still allowing one shared value when they happen to match.

| Variable (and `<NET>_` prefixed form) | Required | Meaning |
|---|---|---|
| `<NET>_RPC` / `FLARE_RPC` / `SONGBIRD_RPC` / ... | no | Override the default public RPC for that network |
| `IDENTITY_ADDRESS` | for FEE | Beneficiary of FEE rewards |
| `SIGNING_POLICY_ADDRESS` | for DIRECT | Beneficiary of DIRECT rewards |
| `CLAIM_EXECUTOR_PRIVATE_KEY` | to send tx | Key of the authorised executor; only needs gas |
| `CLAIM_RECIPIENT_ADDRESS` | to send tx | Where claimed rewards are delivered |
| `WRAP_REWARDS` | no | `true` (default) wraps to WNAT, `false` pays native |
| `MIN_CLAIM_WEI` | no | Skip any epoch whose reward is below this (fixed dust filter) |
| `SKIP_BELOW_GAS` | no | `true` skips a claim if the reward ≤ its own gas cost (default false) |
| `MIN_GAS_PRICE_WEI` | no | Gas-price floor for the balance check, default 25 gwei |
| `TX_CONFIRMATIONS` | no | Confirmations to wait for, default 1 |
| `TX_TIMEOUT_MS` | no | Give up waiting on a stuck tx after this, default 180000 |
| `MERKLE_STRICT` | no | `true` aborts on a proof that fails to verify (default warn) |
| `NOTIFY_WEBHOOK_URL` | no | JSON POST on each claim/failure (Discord/Slack/custom) |
| `FETCH_CONCURRENCY` | no | Parallel epoch lookups, default 5 |
| `FETCH_RETRIES` | no | Retry attempts per reward-file download, default 4 |
| `RPC_RETRIES` | no | Retry attempts per JSON-RPC read, default 3 |
| `CACHE_DIR` | no | Reward cache root; each network gets its own subfolder |
| `AUTO_INTERVAL_MINUTES` | no | Poll interval for `auto`, default 12 |
| `LOG_LEVEL` | no | `debug`, `info` (default), `warn`, `error` |
| `NO_HYPERLINKS` | no | Set `1` to disable clickable terminal links |

Everything from `WRAP_REWARDS` down is global (not per network).

A typical Flare + Songbird `.env` sets `NETWORKS=flare,songbird` plus
`FLARE_IDENTITY_ADDRESS` / `FLARE_CLAIM_EXECUTOR_PRIVATE_KEY` /
`FLARE_CLAIM_RECIPIENT_ADDRESS` and the matching `SONGBIRD_*` trio. See
`.env.template`.

`list` and `status` work with just the beneficiary addresses set. You only need
the executor key and recipient to actually `claim`. Each network is validated
independently, so a misconfigured Songbird won't stop Flare from claiming —
the error is logged per network and the run continues.

## Usage

```bash
# What's claimable right now (both FEE and DIRECT)
npm run cli -- list

# Same, machine-readable
npm run cli -- list --json

# Just look, don't send
npm run cli -- claim --dry-run

# Claim everything
npm run cli -- claim

# FEE only, and claim up to a specific epoch (see note below)
npm run cli -- claim --type fee --epoch 383

# Only one chain (overrides NETWORKS for this run)
npm run cli -- claim --network songbird
npm run cli -- list -n flare,songbird

# Network / contract / range summary
npm run cli -- status

# Run forever, claiming on AUTO_INTERVAL_MINUTES
npm run cli -- auto

# Used by Docker HEALTHCHECK; exits non-zero if the auto loop went stale
npm run cli -- healthcheck
```

A note on `--epoch N`: the RewardManager claims *everything from your next
unclaimed epoch up to `N`* in one transaction — you can't claim a later epoch
while skipping earlier unclaimed ones. The tool reflects this honestly: it
gathers and verifies the proofs for every epoch from `start` through `N` and
submits them together. `claim` exits non-zero if any beneficiary/chain failed,
and prints a one-line summary of what was sent.

Once built, `dist/cli.js` is a standalone executable (`ftso-claim ...`).

### Docker

```bash
docker compose up -d --build auto-claimer       # background auto-claimer
docker compose logs -f auto-claimer

docker compose run --rm cli list                # one-off CLI
docker compose run --rm cli claim --type fee
```

## Code map and what each function does

### `src/config.ts`

- **`getNetworks()`** — Parses `NETWORKS` (or the legacy single `NETWORK`) into
  a deduplicated, validated list of networks to operate on.
- **`getConfig(network)`** — Builds and memoises the config for one network.
  Resolves each address/key via `<NETWORK>_<NAME>` then unprefixed `<NAME>`,
  validates addresses and the executor key, picks the RPC/contracts for that
  network, and converts `MIN_CLAIM_WEI`/interval. Throws a readable error if a
  value is malformed.
- **`autoIntervalMs()`** — The (global) auto-claimer poll interval in ms.
- **`rewardsUrl(network, epochId)`** — Builds the URL of the
  `reward-distribution-data-tuples.json` file for an epoch, from the
  `flare-foundation/fsp-rewards` repo for Flare or Songbird.

### `src/chain.ts`

- **`provider(network)`** — Lazily creates and reuses one `JsonRpcProvider` per
  network.
- **`rewardManager(network)`** / **`flareSystemsManager(network)`** — The typed
  contracts for that network's provider.
- **`executorWallet(network)`** — Builds the signing `Wallet` from that
  network's executor key, or throws if it isn't set.

### `src/rewards.ts`

- **`getRewardsData(network, epochId)`** — The reward-file loader. Returns the
  cached copy if present (cache is namespaced per network); otherwise fetches,
  validates the shape with Zod, writes it to the cache, and returns it. A `404`
  (epoch not published) returns `null` cleanly rather than throwing.
- **`fetchWithRetry(url, retries)`** — `fetch` with a 20s timeout and
  exponential backoff. Treats `404` as "not there yet", retries everything else.
- **`readCache` / `writeCache`** — Per-network JSON cache under `CACHE_DIR`. A
  failed write only warns; it never blocks a claim.
- **`mapWithConcurrency(items, limit, worker)`** — A small worker-pool `map` so
  many epochs can be checked in parallel without hammering the RPC or GitHub.

### `src/retry.ts`

- **`withRetry(label, retries, fn)`** — Generic exponential-backoff retry,
  used for flaky JSON-RPC reads (epoch range, rewards hash, gas estimate).
- **`withTimeout(promise, ms, label)`** — Races a promise against a timer;
  used so `tx.wait()` can't hang forever.
- **`sleep(ms)`** — Small shared helper.

### `src/merkle.ts`

- **`verifyClaim(claim, merkleRoot)`** — Recomputes the leaf
  (`keccak256(abi.encode(rewardEpochId, beneficiary, amount, claimType))`),
  folds the proof with sorted-pair hashing, and compares it to the published
  root. This is the local integrity check that runs before any gas is spent.

### `src/notify.ts`

- **`notify(level, text)`** — Best-effort JSON POST to `NOTIFY_WEBHOOK_URL`
  (10s timeout, never throws). Called on every successful claim and failure.

### `src/types.ts`

- **`ClaimType` / `CLAIM_TYPE_NAMES`** — The on-chain claim-type enum and
  human-readable names.
- **`parseClaimType(value)`** — Turns a CLI string like `fee` into the enum, or
  throws with the list of valid values.
- **`RewardsDataSchema`** — Zod schema for the reward distribution file
  (proofs + `[epochId, beneficiary, amount, claimType]` tuples).

### `src/claimer.ts`

- **`Claimer`** — One instance ties a claim type to its beneficiary address.
  - **`Claimer.forType(network, type)`** — Builds a claimer for a single
    network and type, choosing the right beneficiary and erroring if that
    address isn't configured.
  - **`getEpochRange()`** — Combines `getNextClaimableRewardEpochId(beneficiary)`
    with the global `getRewardEpochIdsWithClaimableRewards()` to get the real
    `[start, end]` window for this beneficiary.
  - **`isHashSigned(epochId)`** — True only once the epoch's rewards hash is
    published (non-zero) on FlareSystemsManager.
  - **`buildProof(epochId)`** — Loads the reward file, finds the row matching
    this beneficiary and claim type, asserts the row's epoch matches, verifies
    the Merkle proof against the published root (fatal if `MERKLE_STRICT`,
    warning otherwise), and assembles the `{ merkleProof, body }` struct.
    Returns `null` if this beneficiary has no entry for the epoch.
  - **`findClaim(data, beneficiary, type)`** — Pure helper (exported, unit
    tested) that locates and shapes the matching distribution row.
  - **`collectClaimable(specificEpoch?)`** — The discovery pipeline: build the
    candidate list (`start..end`, or `start..N` when `--epoch N` is given so
    nothing in between is skipped), keep only signed epochs, build+verify their
    proofs in parallel, drop anything under `MIN_CLAIM_WEI`, return them sorted.
  - **`claim(rewards, dryRun)`** — Logs the breakdown, estimates gas with a
    retry, prices it against a gas-price floor, refuses if the executor can't
    afford it or (with `SKIP_BELOW_GAS`) if the reward is below gas, then sends
    with a 20% gas-limit buffer, waits with a timeout for the configured
    confirmations, **verifies the receipt status**, and notifies on success.
  - **`run(epoch, dryRun)`** — `collectClaimable` then `claim`; the entry point
    each command uses.
- **`resolveClaimersForNetwork(network, type?)`** — The claimers for one
  network: a single type if asked, otherwise FEE and/or DIRECT depending on
  which beneficiary addresses that network has.
- **`resolveClaimers(type?, networks?)`** — The same across every configured
  network (defaults to `getNetworks()`), flattened into one list. The CLI
  groups this list back by network and runs the groups in parallel, so Flare
  and Songbird claim concurrently while a single executor's claims within one
  network stay sequential (no nonce clashes).

### `src/cli.ts`

Wires the above into commands with `commander`:

All four commands accept `-n, --network <name>` (comma-separated) to scope the
run to specific chains, overriding `NETWORKS` for that invocation. Without it,
they operate on every network in `NETWORKS`.

- **`list`** — Show claimable epochs/amounts; `--type` filter, `--json` output.
- **`claim`** — Claim; `--type`, `--epoch`, `--dry-run`. Prints a summary and
  exits non-zero if any chain/beneficiary failed.
- **`auto`** — Loop on the configured interval, handling `SIGINT`/`SIGTERM` so
  it finishes the current cycle before exiting; writes a heartbeat each cycle;
  `--dry-run` supported.
- **`status`** — Print network, RPC, RewardManager and the claimable range per
  beneficiary. Handy for a quick sanity check before claiming.
- **`healthcheck`** — Exit 0 only if the auto-claimer's heartbeat is recent
  (within `2 × interval + tx timeout`). Wired into the Docker `HEALTHCHECK`.

### `src/logger.ts`

- **`log.debug/info/warn/error`** — Timestamped, level-filtered logging driven
  by `LOG_LEVEL`. Errors go to stderr so they don't pollute `--json` on stdout.
- **`hyperlink(text, url)`** — OSC 8 terminal hyperlink, with a plain
  `text (url)` fallback for non-TTY output or when `NO_HYPERLINKS=1`.

## Notes

- The reward cache is safe to delete at any time; it just gets refetched.
- `claim` always submits a single transaction per claimer covering every
  pending epoch up to the latest one, which is cheaper than one tx per epoch.
- `MIN_CLAIM_WEI` is a fixed dust floor; `SKIP_BELOW_GAS=true` is the smarter
  guard that compares each reward against its actual estimated gas cost.
- **Scope:** weight-based claim *initialisation*
  (`initialiseWeightBasedClaims` / `autoClaim`) is intentionally **not**
  implemented. This tool targets the direct FEE and DIRECT Merkle claims that
  data providers use; those don't need it. Implementing the weight-based path
  blindly would risk funds, so it's deliberately left out rather than shipped
  half-working — happy to add it as a separate, properly-tested feature if you
  need WNAT/MIRROR/CCHAIN initialisation.

## License

Released under the MIT License — see [LICENSE](LICENSE). Copyright (c) 2026
Burst FTSO.
