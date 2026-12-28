# Host benchmarks

Run from the repository root with Node 22+ and the workspace dependencies installed.

```sh
pnpm --filter @rokbot/host build
pnpm bench:host list
pnpm bench:host run --tier deterministic --suite full --no-build
pnpm bench:arch --json packages/host/benchmarks/results/arch.json
```

The full deterministic suite runs 52 cases. The default `core` suite includes five of the ten architecture stress cases. To repeat only those ten, use the full suite and filter by ID.

```sh
pnpm bench:host run --suite full --tier deterministic --runs 3 --no-build \
  --filter abort-followup-race-matrix,accepted-prompt-durability,tool-journal-idempotency-retry,workspace-isolation-parity,voice-barge-in-and-playback-cutoff,sustained-16turn-cache-and-overhead,spill-blind-retrieval,deferred-tool-search-and-relay-parity,sse-reconnect-and-slow-consumer,multi-tenant-parallel-bots-isolation
```

Use a disposable local Host for these probes. They use a loopback model and TTS server, synthetic files, two temporary admin accounts for local workspace access, a hard restart, and SQLite write failures. The journal case opens a separate database with the target build's journal and storage modules. The prompt admission probe targets the current transcript table and pending-work ledger. Review those probes when changing storage schemas.

Run the two CUA cases with `pnpm bench:host run --suite full --tier deterministic --filter cua- --no-build --strict`. They load the local target's compiled executor with a simulated display and input driver. Three clicks must produce exactly four captures, followed by one observation with the same SHA-256 fingerprint and an unchanged-screen hint. The second case checks that screenshot, window and UI tree requests overlap. A temporary SQLite trigger counts heartbeat writes across 64 matched relay commands and the case checks each response for duplicate image data in metadata.

## Reading a run

- JSON and Markdown reports go to `benchmarks/results/`. `CRITICAL_GATES` fails on any P0 or P1, even if the case passed a majority of its repetitions. A normal run exits 1 for P0. A comparison exits 1 for a regression. Add `--strict` to fail on any critical violation in the run or comparison head.
- Compare the same cases, mode, tier and repetition count on both builds. Timing affects the frozen score even when every assertion agrees. Repeat close comparisons on an idle machine.
- `wireSummary.warmAppendRatio` pools classified warm appends over every non-cold request across all runs. A shortened history can reuse every token in the new request while still breaking continuity. The estimated cache hit rate remains a separate score input.
- `firstMismatchIndex` starts at zero and includes the system message. Tool schema changes can break continuity with no message mismatch. Rebuild reasons describe observed wire changes. System and tool sizes use UTF-8 bytes, displayed in KiB. The legacy scoring fields remain unchanged.
- The 16-turn case subtracts the injected model delay from SSE time to first token. On turns 2–16 it allows a median pairwise slope of at most 1 ms per turn and at most 15 ms growth between the first and last three-turn medians. The four-bot case requires all requests to overlap at the model within 1.5 seconds and delivery within 4 seconds.

### Host overhead

The scorecard measures wall time from prompt dispatch to the first HTTP request arriving at the mock provider or live proxy. Both timestamps come from the benchmark process. This includes local transport, queueing and Host preparation. It stops before upstream processing, retry backoff, tool execution and approval waits. TTFT, total latency, silent gaps and the separate 16-turn growth check retain their original timing boundaries.

The runner averages one dispatch per observed sequential turn, bounded by its first token or settlement. Missing or overlapping windows yield `null`. Interjections use the original send, voice calls exclude chat seeding, and suggestions use the final request. The durability probe measures admission before the crash while its TTFT still measures recovery. The four-bot probe matches requests by bot and reports the slowest dispatch.

For a same-run comparison, each JSON case includes `legacyOverhead`. It replays the previous TTFT-minus-delay calculation through the same scoring functions, including the single-step bonus. To isolate attribution in a deterministic run, compare its scorecard with `computeWeightedUxScore(report.cases.map(c => ({ ...c, ...c.legacyOverhead })))`. The replay has no effect on pass conditions, violations or the reported score.

### Live streaming and pass criteria

The recording proxy times the upstream fetch through the first visible text or refusal. Role-only chunks, whitespace, private reasoning (including streamed think tags), usage and tool arguments do not start the timer. `providerTtftMs` is absent for a tool-only stream. For compatibility the proxy also writes a measured value to `injectedTtftDelayMs`. Live notes report the visible sample count and mean. Each request has one record. A disconnect after `[DONE]`, Responses completion or Anthropic message stop keeps the upstream status. A real mid-stream error invalidates that request for prefix reuse. Late failures from an earlier case cannot invalidate a new case's record.

The live default ideal, acceptable and poor TTFT anchors are 1,500, 4,000 and 10,000 ms. Case-specific anchors still take precedence. Live product-polish timeouts are 60 seconds for seed prompts, naturalness, the promise probe and TTS failure, and 90 seconds for the loop probe and six-turn call. The TTS settlement guard still requires 15 seconds. The settings probe joins successful `load_skill` results to the call by `toolCallId` and reads top-level `output` with legacy nested output as a fallback.

Both tiers require zero duplicate assistant bubbles for `interject-append-context` and zero `PLUMBING_LEAK` violations for `rapid-triple-interjection`. Deterministic TTFT anchors, continuous scoring curves and the spill-recovery criteria are unchanged.

## Architecture measurements

`bench:arch` prints Markdown. The optional JSON includes the files in each cyclic strongly connected component, full timing statistics, and before/after map sizes. Static edges include relative type imports and re-exports. Each hot path has ten untimed warm-ups. A cold tool lookup uses a new agent and a primed lookup repeats the same agent. The runner exposes no direct cache-hit signal.

The heap probe pre-creates 100 agents and exercises one interrupted and compacted turn on each after a separate warm-up. It measures per-agent retention with forced garbage collection. Growth at this cardinality alone cannot establish that a map is unbounded.

## Test selection

`pnpm --filter @rokbot/host test:source` excludes `*.cli.test.ts`. `test:cli` builds the Host and runs those integration files. The existing `test` command still runs all Vitest files.
