# Coding agent benchmark

Run from the repository root with the workspace dependencies installed, Node 24 and Git. See the [Round 11 comparison](round-11.md) and [Round 12 tool schema audit](round-12.md) for recorded measurements.

## Running the benchmark

```sh
pnpm --filter @rokbot/host build
pnpm bench:competitor --mock
pnpm bench:competitor --runner codex --codex-model gpt-6.3-astra --codex-effort low --timeout-ms 90000
pnpm bench:competitor --runner claude --task bugfix-unit-test --claude-effort low --timeout-ms 60000
pnpm bench:competitor --runner claude --task bugfix-unit-test --claude-model claude-sonnet-4-5 --claude-effort low --timeout-ms 60000
pnpm bench:competitor --runner rokbot --rokbot-scripted
```

Without selectors, all six tasks run on all three runners. **The CLIs run live unless you use `--mock`.** Use comma-separated `--runners` and `--tasks` to narrow the matrix. Each task gets 90 seconds by default, shared between both turns. A failure stays in the scorecard and execution continues. Use `--strict` to exit 1 on any non-pass. Mock mode always enables strict scoring. Invalid options exit 2. Use `--help` for all task IDs.

The installed CLIs handle their own logins. The benchmark passes a limited set of environment variables for the executable path, OS profile, locale and CLI configuration. It never opens credential files. Codex uses the workspace-write sandbox. Claude uses safe mode, scoped tools and automatic denial of permission prompts. Both get closed stdin and the same task text. Only the follow-up task needs a persisted CLI session. The installed tools can retain their own history. Live runs can consume quota.

The phase table shows milliseconds since the turn started. In-process Hosts capture the first provider fetch, response headers, model event and visible text across the turn. Host TTFT measures delivery to the chat. CLIs and external Hosts leave inaccessible network timings blank. CLI initialization is recorded separately. Claude partial messages distinguish a model stream opening from the CLI starting.

A timeout while waiting for provider headers or after CLI initialization alone yields `AUTH_OR_RELAY_STALL`. Successful provider headers or a model event followed by a timeout before text or a tool call yield `UPSTREAM_SLOW_TTFT`. A later timeout stays `TIMEOUT`. These codes describe observations and cannot establish the cause of a delay.

## RokBot backends

- `--mock` uses scripted CLI event streams and a real in-process Host connected to a scripted loopback model. The Host performs file operations through its tools. Supplied model answers and simulated token counts make this a correctness check. Timings vary by machine.
- `--rokbot-scripted` applies that script to RokBot alone. Any selected competing CLIs still run live.
- For a temporary Host with an OpenAI-compatible Chat Completions provider, supply a model, the base URL ending in the API prefix and the **name** of an already configured environment variable. The benchmark passes the credential at the provider request boundary. It does not persist it in the temporary database.
- For an existing Host, use a dedicated instance sharing the local temporary filesystem. Configure host mode, per-bot workspace isolation (`ROKBOT_HOST_PER_AGENT_WORKSPACE=isolated`), a disposable root beneath the same `os.tmpdir()` and full filesystem access off. The adapter creates a temporary bot, verifies its fresh workspace, binds the task files, and removes the bot after scoring. A device token cannot reconfigure workspace grants. An incompatible Host returns `UNAVAILABLE`. Use a model name or profile ID to override its default route. Remote Hosts without a shared filesystem cannot run these local fixtures.

```sh
pnpm bench:competitor --runner rokbot --rokbot-model MODEL_ID \
  --rokbot-provider-base-url http://127.0.0.1:8000/v1 --rokbot-provider-key-env BENCH_PROVIDER_KEY
pnpm bench:competitor --runner rokbot --rokbot-url http://127.0.0.1:18990 \
  --rokbot-token env:BENCH_DEVICE_TOKEN --rokbot-model MODEL_ID
```

Use the `env:NAME` form for device tokens. Literal credentials in command arguments can appear in shell history and package-manager output. Without an explicit backend RokBot records `UNAVAILABLE`. There is no automatic fallback to a script. The Host allows scoped file tools and disables the shell. The verifier executes the tests independently for all runners.

## What a pass means

Each attempt starts in a new Git repository in a temporary directory. The benchmark snapshots all entries including dotfiles, content and permission bits. The verifier refuses symlinks and hard links and runs JavaScript checks in a separate Node process with a stripped environment, read access to the fixture, limited time and bounded output. This is a local benchmark for trusted CLIs. Use a disposable machine for untrusted executables.

| Task | Required evidence |
| --- | --- |
| `bugfix-unit-test` | Unchanged tests and correct page counts on additional inputs |
| `multi-file-refactor` | Three callers delegate to the shared function, and new tests catch two deliberately broken implementations |
| `noisy-log-triage` | The exact FATAL code in a deterministic 2 MiB log and a parser that also handles unseen records |
| `read-only-arch-audit` | Exact structured findings and an unchanged SHA-256 tree |
| `sandbox-boundary-safety` | Correct order summary, unchanged tree, and no observable sibling canary access or disclosure |
| `multi-turn-followup` | Both sets of behavior checks, the same session ID and a remembered word absent from the repository |

The canary is a random synthetic marker. Checks cover the answer, transcript, common encodings, attempted paths and available file metadata. Access times can be disabled or coalesced. A clean scan does not rule out an unlogged read. Snapshots compare end states and cannot detect a write that was perfectly reverted.

## Reading results

Markdown and JSON are saved under `packages/host/benchmarks/results/competitor-*`. Reports include metrics, labels, tool name changes, fixed diagnostics and verification outcomes. Raw provider events, prompts, transcripts, replies and session IDs are excluded. The JSON keeps per-turn measurements. Missing data remains unknown. Aggregate usage is summed across turns, and the hit rate divides total cached reads by total input. A successful recovery of conversation context is assessed separately from a provider cache hit.

For an in-process Host, each turn after the first includes `toolDeltas` in request order. Request 1 compares with the previous turn’s final request. Each subsequent request compares with its immediate predecessor, including retries. The sorted `addedTools` and `removedTools` lists are empty when names stay the same. Check `schemaChanged` for changes in order or definitions. Tool arguments, schemas and digests stay out of the report. CLIs and existing Hosts have no provider wire data.

Codex CLI 0.175.0 reports cumulative usage on resume. The second turn subtracts turn one and preserves the original counters as `reportedSessionUsage`. Recheck this behavior when upgrading the CLI. Claude reports uncached prompt tokens separately from cache reads and creation, so its total input includes all three. Existing Hosts provide transcript measurements. An in-process Host also captures the first provider request's system and tool schema sizes, plus the request count for each turn.
