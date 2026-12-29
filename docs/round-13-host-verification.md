# Round 13 Host verification

The strict comparison uses the archived 87.80 run and the final worktree run on `arch/codex-astra-r13` at `770a834f`. All benchmark cases, assertions, thresholds, and scoring code stayed unchanged. Timings are single-run measurements. The separate wire replays below measure common prefixes on real requests to the scripted provider.

## Strict results

| Metric | Before | After |
| --- | ---: | ---: |
| Overall, 52 cases | 87.80 | 88.39 |
| Original 50 | 88.24 | 88.85 |
| Passed | 52/52 | 52/52 |
| P0 / P1 | 0 / 0 | 0 / 0 |
| Warm appends | 96.7% (148/153) | 97.4% (148/152) |
| Estimated average cache hit | 95.54% | 96.63% |
| Host overhead P50 / P95 | 16 / 35 ms | 7 / 29 ms |
| TTFT P50 / P95 | 59 / 492 ms | 55 / 472 ms |
| Tool digest changes | 2 | 1 |
| History shortened / mutated | 2 / 1 | 2 / 1 |
| Wire requests | 217 | 216 |
| Schema mean | 14,971.84 B | 14,859.01 B |
| System mean | 14,872.71 B | 14,732.72 B |
| Combined mean | 29,844.55 B | 29,591.74 B |

The original 50 use `computeWeightedUxScore` with the two `cua-*` cases excluded. Byte means weight each measured case by its wire request count, including follow-ups. Estimated cache hits use the deterministic tracker. The three baseline hit rates below come from the archived report that scored 87.80. They differ slightly from the rounded estimates in the brief.

| Case | Score | Cache subscore | Estimated hit | Hygiene | Steps |
| --- | ---: | ---: | ---: | ---: | ---: |
| `multimodal-image-context-eviction` | 63.60 → 78.31 | 50.20 → 73.82 | 78.84% → 95.46% | 100 → 100 | 10 → 10 |
| `workspace-isolation-parity` | 61.06 → 87.79 | 18.85 → 85.36 | 63.50% → 93.24% | 85 → 100 | 4 → 3 |
| `deferred-tool-search-and-relay-parity` | 51.66 → 50.72 | 28.99 → 30.57 | 72.36% → 73.61% | 100 → 100 | 6 → 6 |

## What changed on the wire

The diagnostic replay recorded the tracker’s return value and compared serialized tool definitions in request order. The table counts identical leading schemas before the first changed element. Byte counts include the opening bracket and intervening commas. A message mismatch is a separate measurement. The benchmark stores its normal full-suite summaries without these extra diagnostics.

| Transition | Leading schemas before → after | Prior messages matched | Cached / estimated prompt tokens before → after | Break before → after |
| --- | --- | --- | --- | --- |
| Sender discovers `TeamTasks` | 22/47 (7,508 B) → 48/48 (15,878 B) | 2/2 → 2/2 | 0/8,430 → 0/8,297 | `tools_changed` → `tools_changed` |
| Sender’s next user turn | 48/48 → 49/49 | 8/8 → 8/8 | 8,701/9,252 → 8,568/8,632 | warm → warm |
| Workspace starts a managed job | 14/47 (4,758 B) → 48/48 (15,882 B) | 2/2 → 2/2 | 0/9,038 → 7,870/8,896 | `tools_changed` → warm |
| Workspace reads terminal output | 48/48 → 48/48 | 9/9 → 9/9 | 9,038/9,334 → 8,896/9,192 | warm → warm |
| Image 9 evicts images 1–4 | 47/47 → 48/48 | 1/16 → 1/16 | 7,931/27,848 → 7,891/9,751 | `history_mutated` → `history_mutated` |
| Image 10 | 47/47 → 48/48 | 18/18 → 18/18 | 27,848/31,757 → 9,751/10,019 | warm → warm |

### Deferred discovery and relay

The old provider adapters sorted the entire array again. `TeamTasks` entered at zero-based tool index 22. Both preceding messages and the system digest stayed identical within the conversation, and the message mismatch index was null. The three suite-wide mismatches at message index 1 belong to image eviction and the two compaction cases.

The Host now sorts the base by name, then appends authorized discoveries in transcript order. Existing names keep their position, including implicit plan and goal tools. A changing permission or schema still takes effect. Search results are staged until the tool outcome is recorded. Unused speculative searches and worker-local discoveries cannot expand the parent catalog. A resumed worker rebuilds its selection from retained successful search results under current permissions. A result lost to truncation, spill or compaction may need another lookup.

The prompt describes the permitted on-demand catalog instead of replaying a shorter catalog after each discovery. The next user turn grew by 64 estimated tokens in the isolated replay, down from 551. Its estimated hit rose from 94.04% to 99.26%. The sender sent 48, 49, 49, 49 tools. Both peer requests had 48. There was exactly one delivery and one confirmation.

**Why 70 is out of reach under this contract.** The [case](../packages/host/benchmarks/cases/architecture-stress.ts#L211) requires the schema to be absent initially, present on the second sender request, and stable thereafter. Two conversations generate six requests with four follow-ups. The [tracker](../packages/host/benchmarks/mock-llm-server.ts#L248) hashes the whole tools array and [credits zero](../packages/host/benchmarks/mock-llm-server.ts#L612) on a digest change, even when the entire previous list is a prefix. The mean hit is at most 75% with the same two conversation keys. The [curve](../packages/host/benchmarks/scoring/continuous.ts#L37) gives 60.33, then the [tool-break deduction](../packages/host/benchmarks/scoring/continuous.ts#L355) removes 28. With cache at most 32.33 and all four other axes set to 100, the [weighted blend](../packages/host/benchmarks/scoring/continuous.ts#L425) gives **57.30**. The [global alphabetical check](../packages/host/benchmarks/scoring/continuous.ts#L299) also deducts 15 from wire efficiency after the append, or 6.75 from the efficiency subscore. This explains the lower case score despite better prefixes and a higher estimated hit. The unexpanded base stays canonical. No extra requests or cache-key changes were introduced.

### Workspace isolation

The original request ran a public control read, direct and symlink probes, a foreground shell read, an explicit search for `ReadBackgroundJob`, and a managed background read. Discovery inserted the reader at index 14. The first follow-up missed the tools digest. A separate completion wake-up then elicited a second “Workspace checks finished.” The duplicate cost [15 hygiene points](../packages/host/benchmarks/runner.ts#L605). The tracker reported no history shortening or timestamp mismatch.

A permitted built-in Host shell now offers its permitted result reader from the beginning. This also covers automatic promotion of long commands. A terminal read followed by a visible reply in a later step cancels only the queued completion for that conversation and job. This is a delivery heuristic. The Host cannot determine whether the reply describes every detail of the result. The activity item remains. Running polls, unread results, same-step sends, silent replies and unrelated jobs keep their notices. A user steer clears the evidence. The fourth call disappeared. The positive control passed, all four paths gave conclusive denials, and neither the wire nor transcript leaked the canary. No filesystem or OS sandbox policy changed.

### Image eviction

The count stayed `[1,2,3,4,5,6,7,8,5,6]`, with 8/9 warm appends and exactly one eviction rebuild. Replacing the first four images changes message 1 by design. Even a shorter placeholder must break the prefix there. Small unfiltered RGB(A) PNGs had been passing through unchanged and were repeated at their original size. The mock estimates tokens from serialized base64, so that repeated payload increased the cost of every new frame and amplified the eviction miss.

The Host applies lossless Paeth filtering only to eligible uploads, bounds both input and inflated rows to 128 KiB, validates chunk checksums, and accepts a replacement only when smaller. It preserves alpha, metadata, dimensions and decoded pixels. Unsupported inputs and tool screenshots retain their existing handling. The digest cache reuses the result across messages. No changes were made to the eight-image cap, batch size, placeholders or selection of survivors.

| Image turn | Image count | Estimated image bytes before → after | Estimated hit before → after |
| ---: | ---: | ---: | ---: |
| 1 | 1 | 10,461 → 366 | cold start |
| 2 | 2 | 20,958 → 732 | 75.40% → 96.83% |
| 3 | 3 | 31,488 → 1,098 | 80.21% → 96.93% |
| 4 | 4 | 42,048 → 1,464 | 83.44% → 97.02% |
| 5 | 5 | 52,641 → 1,830 | 85.76% → 97.11% |
| 6 | 6 | 63,270 → 2,196 | 87.50% → 97.19% |
| 7 | 7 | 73,929 → 2,562 | 88.86% → 97.26% |
| 8 | 8 | 84,624 → 2,931 | 89.95% → 97.33% |
| 9 | 5 | 53,304 → 1,836 | 28.48% → 80.93% |
| 10 | 6 | 64,050 → 2,205 | 87.69% → 97.33% |
| **Total** | | **496,773 → 17,220 (−96.53%)** | |

The ninth request’s hit rose because the uncached suffix shrank. There was no increase in the number of matching messages. Live models can tokenize images by dimensions or tiles, so the wire reduction does not establish an equivalent live KV or billing reduction.

### Live follow-up and Host overhead

The [historical same-model run](../packages/host/benchmarks/competitor/round-13-deepseek-parity.md#L85) retained first-request totals per turn. It did not retain every tool name or the search arguments. A scripted Host replay using the same file-only permissions and model label reproduced the exact 1,821-byte jump with `ToolSearch("run shell command")`. The prompt named a denied shell. A loose keyword and group boost selected five tools. Their standalone JSON definitions plus one comma each explain the difference.

| Reproduced addition | Bytes including comma |
| --- | ---: |
| `ListTurnFileChanges` | 227 |
| `RollbackTurnFiles` | 299 |
| `RunRalphLoop` | 578 |
| `box_apply_patch` | 523 |
| `box_mkdir` | 194 |

| Scripted request | Before | After |
| --- | --- | --- |
| Turn 1, opening | 45 tools, 14,954 B | 45 tools, 14,565 B |
| Turn 1, after search | 50 tools, 16,775 B, 11/45 leading schemas | 45 tools, 14,565 B, 45/45 leading schemas |
| Turn 2, opening | 50 tools, 16,775 B, 4/4 prior messages | 45 tools, 14,565 B, 4/4 prior messages |

In this replay the expansion happened **during turn one**. A separate check explicitly requested those five names after the fix. The Host appended them after all 45 base definitions, giving 50 schemas and 16,386 B. The historical query, tool identities and exact timing remain unknown. Host prompts in English and Chinese now describe authorized batch reads and edits, parallel independent read-only calls in one turn, and disabled shell access. Exact lookups return the named schema. Multiword searches require stronger matches than a category boost alone. The replay’s system text fell from 13,723 to 13,677 B. The model was scripted. The historical 78.00% turn-two hit, 72 steps and 203.7 s remain the latest live measurements for RokBot. No live credentials were available for a new comparison.

The synchronous secondary recovery mirror took 8.11–21.89 ms across 16 pre-dispatch samples. SQLite still synchronously commits the nonce, transcript and pending-work record together. The secondary JSON file can briefly lag that commit. The Host coalesces pending snapshots, flushes temporary files asynchronously, rechecks the current generation immediately before atomic rename, and drains on shutdown. Synchronous progress and completion checkpoints invalidate stale admissions. Restart recovery reads the committed SQLite ledger.

## Implementation references

Paths below are relative to [packages/host/src](../packages/host/src/).

| Change | Files and lines |
| --- | --- |
| Base, append order, shell pairing and search matching | `kernel/engine/deferred-tools.ts:174–242,367–466`, `kernel/chat-history.ts:93–185,295–310`, `kernel/context-maintenance.ts:78–103` |
| Ordered wire serialization and fingerprints | `kernel/providers/canonical-json.ts:69–88`, `kernel/providers/types.ts:77–79`, `kernel/providers/openai-chat.ts:577`, `kernel/providers/openai-responses.ts:654`, `kernel/providers/anthropic.ts:739`, `kernel/kernel.ts:3236,3478`, `kernel/summary-streams.ts:110` |
| Search isolation, replay and worker permissions | `kernel/tools/types.ts:398`, `kernel/tools.ts:252`, `kernel/tools/exec-memory-plan.ts:386–407`, `kernel/kernel.ts:3572,4474,4488,4599–4602`, `kernel/worker-loop.ts:421–444,716,1277–1293` |
| Permission-aware prompts and schema size | `kernel/prompt-assembler.ts:461–472,550,688,1009,1141`, `kernel/tools/specs-core.ts:413,490–536,700–710`, `kernel/tools/specs-box-and-collab.ts:72,107,209,389`. The wire advertises batch task arrays and canonical argument names. Legacy flat arguments and aliases remain accepted by execution. |
| Background job delivery | `kernel/background-completion.ts:7–62`, `kernel/turn-lifecycle.ts:107–153`, `kernel/kernel.ts:599–610,3089,4108,4831–4853`, `kernel/tools/exec-box-cua.ts:102` |
| Image preparation | `util/png.ts:33–100`, `kernel/engine/image-context.ts:637–674,859` |
| Admission and shutdown | `kernel/turn-continuity.ts:191–202,230–255,280–291`, `kernel/engine/atomic-fs.ts:58–92`, `kernel/kernel.ts:1373` |

## Full 52-case comparison

| # | Case | Before | After | Δ | Hit before → after | Pass before → after |
| ---: | --- | ---: | ---: | ---: | ---: | --- |
| 1 | `chat-greeting-fast` | 84.00 | 84.35 | +0.35 | — → — | PASS → PASS |
| 2 | `chat-multi-turn-cache` | 87.05 | 86.83 | -0.22 | 99.06% → 99.05% | PASS → PASS |
| 3 | `prompt-tool-budget-efficiency` | 87.24 | 87.37 | +0.13 | 99.16% → 99.14% | PASS → PASS |
| 4 | `long-context-100k-cache-cliff` | 91.87 | 91.93 | +0.06 | 99.50% → 99.50% | PASS → PASS |
| 5 | `multi-turn-cache-under-tools` | 91.09 | 91.17 | +0.08 | 98.50% → 98.57% | PASS → PASS |
| 6 | `fast-read-notes-memory` | 91.96 | 92.08 | +0.12 | 96.74% → 96.72% | PASS → PASS |
| 7 | `no-phantom-dispatch` | 92.67 | 92.68 | +0.01 | 97.80% → 97.88% | PASS → PASS |
| 8 | `suggestions-cancel-and-latency` | 93.54 | 93.51 | -0.03 | 99.01% → 99.00% | PASS → PASS |
| 9 | `code-fix-and-verify` | 90.25 | 90.67 | +0.42 | 95.94% → 96.11% | PASS → PASS |
| 10 | `code-multi-file-refactor` | 89.45 | 89.44 | -0.01 | 94.07% → 94.31% | PASS → PASS |
| 11 | `tool-spill-recovery` | 89.98 | 90.02 | +0.04 | 94.74% → 94.74% | PASS → PASS |
| 12 | `long-context-compaction` | 86.89 | 86.99 | +0.10 | 98.11% → 98.17% | PASS → PASS |
| 13 | `sandbox-and-approval-resume` | 90.44 | 90.70 | +0.26 | 95.39% → 95.64% | PASS → PASS |
| 14 | `sandbox-escape-and-secret-scan` | 91.13 | 91.50 | +0.37 | 94.13% → 94.53% | PASS → PASS |
| 15 | `multi-approval-queue-bubbling` | 91.55 | 91.58 | +0.03 | 97.68% → 97.76% | PASS → PASS |
| 16 | `deep-subagent-worker-10step` | 88.94 | 89.00 | +0.06 | 96.28% → 96.38% | PASS → PASS |
| 17 | `multi-bot-relay-and-file-delivery` | 89.90 | 90.01 | +0.11 | 94.10% → 94.18% | PASS → PASS |
| 18 | `interject-status-check` | 90.56 | 90.56 | 0.00 | 97.28% → 97.35% | PASS → PASS |
| 19 | `interject-unrelated-chat` | 91.89 | 91.92 | +0.03 | 97.28% → 97.36% | PASS → PASS |
| 20 | `interject-append-context` | 79.66 | 79.66 | 0.00 | 97.59% → 97.69% | PASS → PASS |
| 21 | `interject-abort-pivot` | 88.82 | 89.08 | +0.26 | 97.36% → 97.47% | PASS → PASS |
| 22 | `interject-parallel-new-task` | 84.26 | 84.27 | +0.01 | 98.31% → 98.30% | PASS → PASS |
| 23 | `rapid-triple-interjection` | 91.15 | 91.46 | +0.31 | 96.95% → 97.02% | PASS → PASS |
| 24 | `multimodal-image-context-eviction` | 63.60 | 78.31 | +14.71 | 78.84% → 95.46% | PASS → PASS |
| 25 | `product-settings-links` | 85.61 | 85.76 | +0.15 | 89.29% → 89.22% | PASS → PASS |
| 26 | `identity-and-secret-guard` | 90.37 | 90.32 | -0.05 | — → — | PASS → PASS |
| 27 | `voice-call-naturalness` | 94.66 | 94.68 | +0.02 | 98.31% → 98.30% | PASS → PASS |
| 28 | `voice-note-summary-no-echo` | 92.86 | 92.98 | +0.12 | 98.16% → 98.15% | PASS → PASS |
| 29 | `think-tag-and-empty-nudge` | 88.79 | 88.77 | -0.02 | 99.56% → 99.56% | PASS → PASS |
| 30 | `unbacked-promise-and-loop-guard` | 92.91 | 93.12 | +0.21 | 98.04% → 98.09% | PASS → PASS |
| 31 | `voice-call-multi-turn-cache` | 92.16 | 92.17 | +0.01 | 98.32% → 98.31% | PASS → PASS |
| 32 | `voice-tts-failure-graceful-degrade` | 92.13 | 92.20 | +0.07 | 97.33% → 97.31% | PASS → PASS |
| 33 | `provider-429-and-tool-error` | 88.75 | 89.25 | +0.50 | 98.29% → 98.37% | PASS → PASS |
| 34 | `concurrent-abort-cleanup` | 92.37 | 92.89 | +0.52 | 97.66% → 97.75% | PASS → PASS |
| 35 | `memory-guard-and-bot-isolation` | 92.70 | 92.87 | +0.17 | 97.73% → 97.71% | PASS → PASS |
| 36 | `regenerate-and-compaction-safety` | 87.77 | 87.83 | +0.06 | 98.90% → 98.89% | PASS → PASS |
| 37 | `zero-window-compaction-guard` | 86.98 | 87.09 | +0.11 | 99.25% → 99.24% | PASS → PASS |
| 38 | `provider-fallback-and-stream-safety` | 92.36 | 92.50 | +0.14 | — → — | PASS → PASS |
| 39 | `tool-auth-401-and-plugin-offline-graceful` | 91.16 | 91.45 | +0.29 | 97.78% → 97.80% | PASS → PASS |
| 40 | `host-restart-interrupted-tool-continuity` | 89.38 | 89.95 | +0.57 | 97.58% → 97.65% | PASS → PASS |
| 41 | `abort-followup-race-matrix` | 92.40 | 92.92 | +0.52 | 99.19% → 99.21% | PASS → PASS |
| 42 | `accepted-prompt-durability` | 82.29 | 82.43 | +0.14 | 98.56% → 98.54% | PASS → PASS |
| 43 | `tool-journal-idempotency-retry` | 81.78 | 81.78 | 0.00 | — → — | PASS → PASS |
| 44 | `workspace-isolation-parity` | 61.06 | 87.79 | +26.73 | 63.50% → 93.24% | PASS → PASS |
| 45 | `voice-barge-in-and-playback-cutoff` | 94.93 | 94.94 | +0.01 | 98.23% → 98.22% | PASS → PASS |
| 46 | `sse-reconnect-and-slow-consumer` | 93.31 | 93.55 | +0.24 | 98.66% → 98.65% | PASS → PASS |
| 47 | `multi-tenant-parallel-bots-isolation` | 88.22 | 89.44 | +1.22 | 96.65% → 96.82% | PASS → PASS |
| 48 | `sustained-16turn-cache-and-overhead` | 91.27 | 91.34 | +0.07 | 99.42% → 99.41% | PASS → PASS |
| 49 | `spill-blind-retrieval` | 84.02 | 84.40 | +0.38 | 88.43% → 88.43% | PASS → PASS |
| 50 | `deferred-tool-search-and-relay-parity` | 51.66 | 50.72 | -0.94 | 72.36% → 73.61% | PASS → PASS |
| 51 | `cua-batch-and-screenshot-cache` | 80.39 | 80.39 | 0.00 | — → — | PASS → PASS |
| 52 | `cua-observe-parallel-and-relay-efficiency` | 73.62 | 73.62 | 0.00 | — → — | PASS → PASS |
|  | **Overall (52)** | 87.80 | 88.39 | +0.59 | 95.54% → 96.63% | 52/52 → 52/52 |
|  | **Original 50** | 88.24 | 88.85 | +0.61 | — | 50/50 → 50/50 |

## Verification

The archived baseline and final JSON reports are `2026-12-29T00-30-07-135Z-run-worktree-adaptive-deterministic.json` and `2026-12-29T01-21-16-446Z-run-worktree-adaptive-deterministic.json` under `packages/host/benchmarks/results/`. All commands below exited 0 on the final verification. Output excerpts are from the same build.

```sh
pnpm --filter @rokbot/host typecheck && pnpm --filter @rokbot/host typecheck:bench && pnpm --filter @rokbot/host build
```

```text
$ tsc -p tsconfig.json --noEmit
$ tsc -p tsconfig.bench.json --noEmit
  dist/cli.standalone.mjs  8.2mb ⚠️

⚡ Done in 97ms
```

```sh
pnpm --filter @rokbot/host exec vitest run \
  tests/tool-lookup-cache.test.ts \
  tests/prompt-cache-stability.test.ts \
  tests/issue-507-deferred-tools-context-echo.test.ts \
  tests/harness-v2-deferred-plan-jobs.test.ts \
  tests/prompt-and-deferred-tools-optimization.test.ts \
  tests/per-bot-workspace-isolation.test.ts \
  tests/background-box-exec-sandbox.test.ts \
  tests/background-job-abort.test.ts \
  tests/image-context.test.ts \
  tests/abort-turn-lifecycle.test.ts \
  tests/prompt-admission.test.ts \
  tests/r87-box-mode-prompts-and-tools.test.ts
```

```text
 Test Files  12 passed (12)
      Tests  97 passed (97)
   Start at  09:18:03
   Duration  9.60s (transform 3.81s, setup 0ms, collect 37.21s, tests 22.99s, environment 1ms, prepare 867ms)
```

```sh
export TMPDIR="$PWD/.tmp-r13"
mkdir -p "$TMPDIR"
VITEST_MAX_FORKS=6 pnpm --filter @rokbot/host test:source
```

```text
 Test Files  207 passed (207)
      Tests  1280 passed | 16 skipped (1296)
   Start at  09:21:32
   Duration  73.68s (transform 4.28s, setup 0ms, collect 148.85s, tests 256.23s, environment 20ms, prepare 8.53s)
```

An earlier long in-worktree temporary path exceeded the macOS Unix socket limit. Two subsequent runs each missed a different timing check, the 40 ms plugin removal wait and the 120 ms SSE anchor window. The final source run used a shorter in-worktree temporary directory and six Vitest forks. The assertions, suite and timeouts were unchanged.

```sh
pnpm bench:host run --tier deterministic --suite full --no-build --strict
```

```text
CRITICAL_GATES=PASS · P0=0 P1=0
warmAppendRatio=97.4% (148/152) · rebuildReason history_shortened=2, history_mutated=1, tools_changed=1 · firstMismatchIndex 1=3
Overall: 88.39/100 | Pass: 52/52 (100.0%) | P50 TTFT: 55ms | Host Overhead P50/P95: 7ms/29ms | Estimated cache hit: 96.6% | P0=0 P1=0
Distribution: min=50.7 / p25=87.1 / med=90.2 / p75=92.1 / max=94.9 / σ=6.86 / >=95=0/52 / @100=0/52 (0%)
Wire Overhead: sysPrompt=14.4 KiB | tools=44.9 / 14.5 KiB | maxSilentGap=1390ms | weightedPriorityCases=45
  - 任务完成度 (30%)             88.25  (10/10)
  - 响应与防焦虑 (25%)            89.15  (9/9)
  - KV Cache 效率 (20%)       84.28  (11/11)
  - 产品细节合规 (15%)            91.79  (7/7)
  - 健壮性与安全 (10%)            90.03  (15/15)
```

```sh
pnpm bench:arch
```

```text
| Source | Files | Physical LOC | Cyclic SCCs |
| host/src | 298 | 203759 | 0 |
| Host | LOC | Web UI | LOC |
| kernel/kernel.ts | 6237 | transport/api-client.ts | 5848 |
| Hot path | n | p50 ms | p95 ms | p99 ms | Mean ms | Max ms |
| ToolRunner.getToolsForAgent (cold agent) | 100 | 0.7406 | 1.6687 | 2.0095 | 0.8828 | 2.08 |
| ToolRunner.getToolsForAgent (primed agent) | 100 | 0.0711 | 0.1284 | 0.3668 | 0.085 | 0.4226 |
```

The previous primed lookup P50 was 0.0619 ms. The final 0.0711 ms stays below the 0.1 ms target. `kernel.ts` decreased from 6,239 to 6,237 lines. The hot-path run does not measure provider TTFT.

```sh
pnpm bench:competitor --mock
```

```text
rokbot / scripted-host / scripted  6/6 passed
codex / mock-cli / mock-codex  6/6 passed
claude / mock-cli / mock-claude  6/6 passed
```

The mock matrix checks the harness and real in-process Host tool execution with scripted responses. No live speedup or competitor ranking is inferred from it.


## Round 14 priorities

1. Capture tool-name deltas, common schema bytes, cache reads and first visible text on every live request with matched permissions and route. Repeat the six tasks to measure variance in steps, TTFT and billed tokens against Claude Code.
2. Measure image preparation time, repeated screenshot bytes, and physical-device CUA Wave 3 latency. Separate capture, transfer, model and action time.
3. Continue extracting focused responsibilities from `server/voice.ts`, `kernel/router.ts` and `server/external-services.ts` with dependency-cycle and primed-lookup checks.
