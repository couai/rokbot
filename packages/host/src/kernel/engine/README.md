# `@rokbot/host-native` Trimmed Agent Engine

This directory houses the trimmed, dependency-free TypeScript port of the core Agent
foundation extracted from the unminified `7891cb0` bundle (`sand-host/sand-eval-runner.cjs`),
with targeted `f998b54` runtime deltas folded in.

## Ported Modules & Provenance

| Local Module | Upstream `7891cb0` Source Unit(s) | `f998b54` Deltas Folded In |
| --- | --- | --- |
| `abort-drain.ts` | `@anysphere/agent/dist/abort-drain.js`, `tools/tool-timeout-suspension.js` | — |
| `loop-detector.ts` | `@anysphere/agent/dist/loop-detection/single-message-loop-detector.js`, `agent-loop-detector.js` | `noProgress`, `transientRetryKinds`, `isExemptToolResult`, `skippedRetryBudget` |
| `tool-framework.ts` | `@anysphere/agent/dist/tools/core.js`, `tool-step.js`, `tool-stream-executor.js` | Replay-order emission, `StreamingToolPrefetcher` overlap, deferred-interaction pause without dropping siblings |
| `pending-tool-contract.ts` | `@anysphere/agent/dist/pending-tool-call-contract.js` | FNV-1a batch hash, identity check & DB-serializable parked sibling batches |
| `subagent-runtime.ts` | `grok-bot-harness/src/runner/subagent-runtime.ts` | `subagentOwnership` cascading abort, `MessageSubagent` steering, pinned initial model |
| `summarization-orchestrator.ts` | `@anysphere/agent/dist/summarization-orchestrator.js`, `self-summary/*` | `isSummary` marker & `onPersisted` hook |
| `turn-state.ts` | `@anysphere/agent/dist/state.js`, `abstract-user-message-action-handler.js`, `grok-bot-harness/src/runner/turn-settle.ts` | `isContinued` flag, `transientRetryKinds`, bounded 1-retry length continuation, decode retry & unoffered-tool recovery |
| `tool-hints.ts` | `host/runtime/tool-hints.mjs` | Declarative `pruningPolicy` / `imagePolicy` / `permissionHelp` hints |
| `image-context.ts` | `host/runtime/image-context.mjs` | Zero-dep PNG/GIF/WebP/JPEG header parsing, vision-tile estimator, batch eviction & 3-tier optional pixel compression (`@napi-rs/canvas` lazy load) |
| `context-cache-tracker.ts` | `host/runtime/context-cache-tracker.mjs` | `rebuildPaysOff` break-even decision + 256-entry SHA-256 prefix cache tracker |
| `follow-up-promise.ts` | `host/runtime/follow-up-promise.mjs` | EN/ZH unbacked later-report promise detection (adapted to direct reply mode) |
| `tool-order.ts` | `host/runtime/reliability/tool-order.mjs` | Per-response ordering for `SendToUser`/`SendToAgent`/`message_agent` with collision safety |
| `tool-journal.ts` | `host/runtime/reliability/tool-journal.mjs` | Canonical SHA-256 fingerprint idempotency journal (`intent`/`deferred`/`completed`) |
| `model-rejection-guard.ts` | `host/runtime/model-rejection-guard.mjs` | Process guard containing unhandled `ProviderError`/`ModelRequestError` rejections |
| `turn-steer.ts` | `@anysphere/agent` `createIdleModelSamplePreempter` / `contextInjectionSignal` | Mid-turn user steering + idle model-sample preemption without losing queued steers |

Additional Phase 2 runtime hardening modules live at their natural layers:
- `src/kernel/providers/model-errors.ts` (`host/runtime/model-errors.mjs` + `model-common.mjs`)
- `src/kernel/providers/model-policy.ts` (`host/runtime/model-policy.mjs` + `model-specs.mjs` + `claudeTraits`)
- `src/kernel/providers/sse-lines.ts`, `openai-chat.ts`, `openai-responses.ts`, `anthropic.ts`
- `src/kernel/router.ts` (observed context ceiling learning, `Retry-After` cooldowns, quota-key skipping, strict no-fallback-after-visible-output)
- `src/kernel/context-pruning.ts` (two-phase KV-cache-preserving batch eviction)
- `src/kernel/auto-review.ts` (10-field structured contract, downgrades, verbatim rule matching, `ReviewOutputError` single retry + `rokbotCardText`)
- `src/kernel/turn-continuity.ts` (`PendingWorkLedger` + `BackgroundWorkWatchdog` + `describeInterruptedWork`)

## Upstream Bloat Removed

- `@bufbuild/protobuf`, `packages/proto`, `packages/redacted-protos`, `PrivacyCapability` redaction envelopes
- OpenTelemetry counters, histograms, spans, and Cursor logger contexts
- Statsig feature-flag shims (`defineShim`)
- Cursor cloud RPC (`aiserver.v1.*`), `SandBoxService`, and remote billing/telemetry services
- OfficeKit, PDF/diff workers, evaluation runner, shopping/broker/purchases tool bundles
- `SendToUser`-only hidden-text delivery coupling (keeps `@rokbot/host-native`'s clean streaming-text paradigm)
