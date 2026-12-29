# Round 12 tool schema audit

The baseline is `1b0b3890b4`. The scripted refactor uses the same four inputs and five file changes as Round 11. The Host executes both tools and the verifier still checks caller delegation and mutation coverage. The script checks each read and edit receipt. These measurements cover the tool interface and the scripted workload. They do not predict a live model’s choice of tools.

## Scripted refactor

| Metric | Baseline | Round 12 |
| --- | ---: | ---: |
| Read calls | 4 | 1 |
| Write calls | 5 | 1 |
| Provider requests | 3 | 3 |
| Initial system prompt | 14,680 B | 13,755 B |
| Initial schemas | 22,422 B | 14,954 B |
| System plus schemas | 37,102 B | 28,709 B |

All six scripted tasks passed. Only the refactor changed its script. The two tools require a Host workspace because the current Box daemon cannot enforce the same file descriptor and link checks. Both accept 1–10 items. Reads return up to 32 KiB of serialized JSON, with larger content accessible by spill ID. Edits preflight every file, snapshot distinct targets, verify writes and attempt reverse-order restoration on failure. Check `rollbackFailed` before retrying. Concurrent readers can observe intermediate writes.

## Initial tool catalog

| Fixture | Before | Round 12 | Bytes saved |
| --- | ---: | ---: | ---: |
| Host built-ins | 57 tools · 24,014 B | 47 tools · 15,817 B | 8,197 B |
| Scripted RokBot | 53 tools · 22,422 B | 45 tools · 14,954 B | 7,468 B |

In the scripted catalog, shorter descriptions saved 2,967 B. Loading ten specialized tools on demand saved another 5,270 B. Adding both batch tools cost 769 B. These figures include the separators. Worker dispatch, the task checklist, spill retrieval and both batch tools are available on the first request when permitted. The catalog cache already includes the conversation’s activated names, permissions revision and execution environment. Permission changes and explicit discovery refresh the affected listing.

## Measurement and compatibility

Combine the core and extended built-ins from `specs-core.ts` and `specs-box-and-collab.ts`. Exclude demo tools and opt-in `CallUser`. Apply `adaptToolSpecForExecutionEnv` with Host mode on darwin/arm64 and the fixed root `/workspace`, then `partitionDeferredTools` with deferral enabled, the default threshold of 45 and no activations. The scripted fixture also excludes the four rows marked “Host only” before partitioning. Real deployments can vary with permissions, workspace path length and platform.

Each row counts `Buffer.byteLength(JSON.stringify({ type: 'function', function: spec }), 'utf8')` for an initially active tool. Add a byte per comma and two for the brackets to reproduce the array totals. A dash means absent from the initial array. ToolSearch rows remain callable with permission.

The compatibility check compared the two ordered built-in arrays with Node strict deep equality after excluding the two new names from Round 12 and dropping only string-valued `description` entries on both sides. All 123 existing contracts matched, including required fields, enums, nested types and properties named `description`. The compact JSON of both stripped arrays had the same SHA-256 digest `d2f8870dfae04eaf6e80cce90384f84b13f9ba4b17de869304afae88a139d171`.

```js
import assert from 'node:assert/strict'

// Each array is CORE_KERNEL_TOOL_SPECS followed by EXTENDED_KERNEL_TOOL_SPECS.
const contracts = specs => JSON.parse(JSON.stringify(specs, (key, value) =>
  key === 'description' && typeof value === 'string' ? undefined : value
))
const added = new Set(['box_read_files', 'box_apply_edits'])
assert.equal(new Set(current.map(t => t.name)).size, current.length)
assert.deepEqual(current.filter(t => added.has(t.name)).map(t => t.name), [...added])
assert.deepEqual(contracts(current.filter(t => !added.has(t.name))), contracts(baseline))
```

| Tool | Before (B) | Round 12 (B) | Change |
| --- | ---: | ---: | --- |
| `emit_user_form` | 1,005 | — | ToolSearch |
| `emit_widget` | 962 | — | ToolSearch |
| `DispatchWorkerTask` | 938 | 740 | Compacted |
| `ManageMemory` | 871 | 720 | Compacted |
| `render_pdf` | 765 | — | ToolSearch |
| `Task` | 720 | 578 | Compacted |
| `spawn_subagent` | 645 | 512 | Compacted |
| `box_edit_file` | 641 | 506 | Compacted |
| `box_exec` | 625 | 545 | Compacted · Host only |
| `UpdateTrackedTasks` | 613 | 583 | Compacted |
| `RecallMemory` | 608 | 481 | Compacted |
| `message_agent` | 562 | 410 | Compacted |
| `CreateTrackedTasks` | 560 | 527 | Compacted |
| `render_card` | 545 | — | ToolSearch |
| `box_apply_patch` | 522 | — | ToolSearch |
| `box_grep` | 508 | 367 | Compacted |
| `UpdateMemory` | 499 | 470 | Compacted |
| `CreateGroupChat` | 472 | 326 | Compacted |
| `ReadSpilledOutput` | 471 | 376 | Compacted |
| `SendVoiceNote` | 460 | 327 | Compacted |
| `message_subagent` | 451 | — | ToolSearch |
| `box_glob` | 435 | 293 | Compacted |
| `GenerateVideo` | 407 | 319 | Compacted |
| `ManageGroupMembers` | 401 | 362 | Compacted |
| `PostToGroupChat` | 400 | 354 | Compacted |
| `send_file` | 391 | 316 | Compacted · Host only |
| `ListAttachments` | 386 | 284 | Compacted |
| `SendToUser` | 382 | 338 | Compacted |
| `canvas_create` | 371 | 328 | Compacted |
| `TranscribeAudio` | 343 | 264 | Compacted |
| `WriteNote` | 325 | 287 | Compacted |
| `ReactToMessage` | 315 | — | ToolSearch |
| `steer_subagent` | 309 | — | ToolSearch |
| `await_shell` | 308 | — | ToolSearch · Host only |
| `GenerateImage` | 308 | 278 | Compacted |
| `box_write_file` | 300 | 264 | Compacted |
| `doc_extract_text` | 292 | 242 | Compacted |
| `ToolSearch` | 292 | 264 | Compacted |
| `search_transcripts` | 291 | 258 | Compacted |
| `box_read_file` | 288 | 250 | Compacted |
| `await_subagent` | 276 | 230 | Compacted |
| `ReadGroupChat` | 275 | 230 | Compacted |
| `WebSearch` | 270 | 222 | Compacted |
| `box_send_file` | 264 | — | ToolSearch · Host only |
| `box_list_files` | 254 | 224 | Compacted |
| `WebFetch` | 251 | 224 | Compacted |
| `SearchNotes` | 245 | 220 | Compacted |
| `load_skill` | 244 | 219 | Compacted |
| `stop_subagent` | 238 | 238 | Unchanged |
| `ListAgents` | 228 | 157 | Compacted |
| `DeleteNote` | 222 | 189 | Compacted |
| `ReadNote` | 221 | 192 | Compacted |
| `box_mkdir` | 213 | — | ToolSearch |
| `ListTrackedTasks` | 202 | 187 | Compacted |
| `ListGroupBots` | 200 | 154 | Compacted |
| `ListNotes` | 193 | 147 | Compacted |
| `list_subagents` | 173 | — | ToolSearch |
| `box_apply_edits` | — | 488 | New |
| `box_read_files` | — | 279 | New |

## Strict deterministic suite

Both runs passed all 52 cases with zero P0 or P1 violations. The original 50 score uses the same weighting function after excluding the two later CUA cases. The wire means below weight each case by its request count. They include follow-ups, while the scripted table above measures the first request.

| Metric | Baseline | Round 12 |
| --- | ---: | ---: |
| Full score | 85.90 | 87.80 |
| Original 50 score | 86.29 | 88.24 |
| Wire requests | 216 | 217 |
| System mean | 15,633.75 B | 14,872.71 B |
| Schemas mean | 22,534.48 B | 14,971.84 B |
| Combined mean | 38,168.22 B | 29,844.55 B |
| Warm appends | 147/152 (96.7%) | 148/153 (96.7%) |
| Unexpected schema changes | 0 | 0 |

In each run, only two explicit ToolSearch requests changed the active schemas. Workspace isolation requested `ReadBackgroundJob` and relay parity requested `TeamTasks`. The Round 12 long-context compaction case performed its requested `notes.md` read and used one extra provider request.

| Case | Baseline score | Round 12 score |
| --- | ---: | ---: |
| `deferred-tool-search-and-relay-parity` | 50.83 | 51.66 |
| `workspace-isolation-parity` | 60.59 | 61.06 |
| `multimodal-image-context-eviction` | 63.83 | 63.60 |
| `spill-blind-retrieval` | 73.82 | 84.02 |
| `tool-spill-recovery` | 80.10 | 89.98 |
| `prompt-tool-budget-efficiency` | 83.47 | 87.24 |

The recorded baseline report is from 2026-12-28 23:28:55 UTC. Individual scores include timing and can vary between runs. Large spilled shell results now show the first and last 1,024 characters with a reference for retrieving the full output.

The final run scored slightly lower on three cases. Multimodal eviction dropped 0.23 points, rapid triple interjection dropped 0.09 and provider 429 recovery dropped 0.36. All three passed.

## Relay observation

The scripted refactor started its first provider fetch at 16 ms, received headers at 18 ms, saw the first model event at 18 ms and received visible text at 61 ms. Chat delivery took 75 ms. These are offsets from turn start in a local loopback test. The runner distinguishes a timeout waiting for headers or after CLI startup alone from one after successful headers or model stream initialization. A provider or relay must expose its own timings to separate connection, authentication and dispatch delays inside that interval.

## Verification

Run from the repository root. The local verification used Node 24.22.1 on darwin/arm64. Use a short temporary directory for the Unix socket fixture.

```sh
pnpm --filter @rokbot/host typecheck && pnpm --filter @rokbot/host typecheck:bench && pnpm --filter @rokbot/host build
pnpm --filter @rokbot/host exec vitest run tests/batch-file-tools.test.ts tests/competitor-bench.test.ts tests/tool-lookup-cache.test.ts
pnpm --filter @rokbot/host test:source
pnpm bench:host run --tier deterministic --suite full --no-build --strict
pnpm bench:competitor --mock
pnpm bench:competitor --runner rokbot --rokbot-scripted
pnpm bench:arch
```

Both typechecks and the build passed. The focused suites passed 48 tests. The full source suite passed 1,262 tests across 207 files with 16 skipped and zero failures. The offline competitor matrix passed 18/18 and scripted RokBot passed 6/6. No live inference was run.

Three architecture runs found zero cyclic strongly connected components. `kernel.ts` stayed at 6,239 lines. Primed tool lookup p50 measured 0.0601, 0.0645 and 0.0619 ms across 100 samples per run. The cache reuses prepared statements for the bot owner and caller role. The values are read on every lookup so permission changes remain visible.
