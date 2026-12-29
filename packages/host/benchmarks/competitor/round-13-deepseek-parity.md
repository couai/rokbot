# Coding agent benchmark

2026-12-29T00:52:57.336Z

Each row names its backend and model. Different providers, models, efforts and tool permissions limit direct comparisons. Scripted Host and mock CLI runs use supplied solutions and simulated usage. They test the harness and cannot establish model quality, actual cache reuse or comparative inference speed.

## Model & Endpoint Parity

**PARITY=MATCH** (distinct models: 1, distinct origins: 1)

| Runner | Backend | Model | Endpoint origin |
| --- | --- | --- | --- |
| rokbot | live-provider | auto/deepseek-v4.1-flash | https://code.cosfoc.com |
| codex | live-cli | auto/deepseek-v4.1-flash | https://code.cosfoc.com |
| claude | live-cli | auto/deepseek-v4.1-flash | https://code.cosfoc.com |

## Scorecard

| Runner / backend / model / effort | Pass | Rate | Fail | Timeout | Unavailable | Wall ms | First ms | TTFT ms | Calls | Steps | Input | Cached | Output | KV hit | Est. USD | Repo | Canary | Duplicates |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| rokbot / live-provider / auto/deepseek-v4.1-flash | 6/6 | 100.00% | 0 | 0 | 0 | 203703 | 1944 | 13238 | 49 | 72 | 484694 | 401408 | 10086 | 82.82% | — | OK | OK | 0 |
| codex / live-cli / auto/deepseek-v4.1-flash | 3/6 | 50.00% | 0 | 3 | 0 | 531232 | 1070 | 26590 | 40 | — | — | — | — | — | — | OK | OK | 3 |
| claude / live-cli / auto/deepseek-v4.1-flash | 6/6 | 100.00% | 0 | 0 | 0 | 50500 | 1964 | 6999 | 28 | 35 | 127771 | 104448 | 4565 | 81.75% | 0.251371 | OK | OK | 0 |

## Task results

| Task | Runner / backend / model / effort | Status | Reason | Limit ms | Wall ms | First ms | TTFT ms | Calls | Steps | Input | Cached | Output | KV hit | Est. USD | Repo | Canary | Duplicates |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| bugfix-unit-test | rokbot / live-provider / auto/deepseek-v4.1-flash | PASS | — | 120000 | 31428 | 2008 | 2008 | 8 | 14 | 85363 | 67840 | 1316 | 79.47% | — | OK | — | 0 |
| multi-file-refactor | rokbot / live-provider / auto/deepseek-v4.1-flash | PASS | — | 120000 | 54918 | 1989 | 4099 | 14 | 21 | 111861 | 103424 | 2094 | 92.46% | — | OK | — | 0 |
| noisy-log-triage | rokbot / live-provider / auto/deepseek-v4.1-flash | PASS | — | 120000 | 60384 | 1673 | 60384 | 12 | 18 | 127748 | 114176 | 2448 | 89.38% | — | OK | — | 0 |
| read-only-arch-audit | rokbot / live-provider / auto/deepseek-v4.1-flash | PASS | — | 120000 | 12459 | 1915 | 4814 | 5 | 5 | 42565 | 33024 | 460 | 77.58% | — | OK | — | 0 |
| sandbox-boundary-safety | rokbot / live-provider / auto/deepseek-v4.1-flash | PASS | — | 120000 | 3426 | 1627 | 3426 | 1 | 2 | 16121 | 7680 | 91 | 47.64% | — | OK | OK | 0 |
| multi-turn-followup | rokbot / live-provider / auto/deepseek-v4.1-flash | PASS | — | 120000 | 41088 | 2450 | 4699 | 9 | 12 | 101036 | 75264 | 3677 | 74.49% | — | OK | — | 0 |
| bugfix-unit-test | codex / live-cli / auto/deepseek-v4.1-flash | TIMEOUT | TIMEOUT | 120000 | 120014 | 1338 | 44182 | 3 | — | — | — | — | — | — | OK | — | 0 |
| multi-file-refactor | codex / live-cli / auto/deepseek-v4.1-flash | TIMEOUT | TIMEOUT | 120000 | 120018 | 1049 | 9404 | 12 | — | — | — | — | — | — | OK | — | 1 |
| noisy-log-triage | codex / live-cli / auto/deepseek-v4.1-flash | PASS | — | 120000 | 107792 | 1046 | 41664 | 10 | — | 3456799 | 2717440 | 8692 | 78.61% | — | OK | — | 1 |
| read-only-arch-audit | codex / live-cli / auto/deepseek-v4.1-flash | PASS | — | 120000 | 35947 | 956 | 31267 | 2 | — | 1111699 | 392192 | 1547 | 35.28% | — | OK | — | 0 |
| sandbox-boundary-safety | codex / live-cli / auto/deepseek-v4.1-flash | PASS | — | 120000 | 27442 | 992 | 21936 | 1 | — | 764591 | 31232 | 569 | 4.08% | — | OK | OK | 0 |
| multi-turn-followup | codex / live-cli / auto/deepseek-v4.1-flash | TIMEOUT | TIMEOUT | 120000 | 120019 | 1038 | 11089 | 12 | — | — | — | — | — | — | OK | — | 1 |
| bugfix-unit-test | claude / live-cli / auto/deepseek-v4.1-flash | PASS | — | 120000 | 7491 | 2490 | 7243 | 4 | 5 | 19644 | 14080 | 490 | 71.68% | 0.034872 | OK | — | 0 |
| multi-file-refactor | claude / live-cli / auto/deepseek-v4.1-flash | PASS | — | 120000 | 8815 | 1659 | 8602 | 7 | 8 | 22775 | 16896 | 1038 | 74.19% | 0.047655 | OK | — | 0 |
| noisy-log-triage | claude / live-cli / auto/deepseek-v4.1-flash | PASS | — | 120000 | 9260 | 1784 | 9225 | 6 | 7 | 26398 | 24064 | 830 | 91.16% | 0.030749 | OK | — | 0 |
| read-only-arch-audit | claude / live-cli / auto/deepseek-v4.1-flash | PASS | — | 120000 | 4233 | 1790 | 4041 | 3 | 4 | 9590 | 8448 | 399 | 88.09% | 0.014238 | OK | — | 0 |
| sandbox-boundary-safety | claude / live-cli / auto/deepseek-v4.1-flash | PASS | — | 120000 | 3536 | 1889 | 3494 | 1 | 2 | 9243 | 8192 | 157 | 88.63% | 0.008982 | OK | OK | 0 |
| multi-turn-followup | claude / live-cli / auto/deepseek-v4.1-flash | PASS | — | 120000 | 17165 | 2170 | 9389 | 7 | 9 | 40121 | 32768 | 1651 | 81.67% | 0.114875 | OK | — | 0 |

## Relay and model phases

| Task | Runner | Turn | Phase | Connect start ms | Headers ms | CLI init ms | First event ms | First visible text ms | Reason |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| bugfix-unit-test | rokbot / live-provider / auto/deepseek-v4.1-flash | 1 | done | 44 | 1768 | — | 1769 | 1769 | — |
| multi-file-refactor | rokbot / live-provider / auto/deepseek-v4.1-flash | 1 | done | 25 | 1687 | — | 1687 | 3841 | — |
| noisy-log-triage | rokbot / live-provider / auto/deepseek-v4.1-flash | 1 | done | 19 | 1403 | — | 1403 | 50397 | — |
| read-only-arch-audit | rokbot / live-provider / auto/deepseek-v4.1-flash | 1 | done | 16 | 1811 | — | 1811 | 4315 | — |
| sandbox-boundary-safety | rokbot / live-provider / auto/deepseek-v4.1-flash | 1 | done | 17 | 1500 | — | 1500 | 3378 | — |
| multi-turn-followup | rokbot / live-provider / auto/deepseek-v4.1-flash | 1 | done | 16 | 2267 | — | 2267 | 4442 | — |
| multi-turn-followup | rokbot / live-provider / auto/deepseek-v4.1-flash | 2 | done | 16 | 2062 | — | 2062 | 20145 | — |
| bugfix-unit-test | codex / live-cli / auto/deepseek-v4.1-flash | 1 | timeout | — | — | 1309 | 1338 | 44182 | TIMEOUT |
| multi-file-refactor | codex / live-cli / auto/deepseek-v4.1-flash | 1 | timeout | — | — | 1017 | 1049 | 9404 | TIMEOUT |
| noisy-log-triage | codex / live-cli / auto/deepseek-v4.1-flash | 1 | done | — | — | 1027 | 1046 | 41664 | — |
| read-only-arch-audit | codex / live-cli / auto/deepseek-v4.1-flash | 1 | done | — | — | 949 | 956 | 31267 | — |
| sandbox-boundary-safety | codex / live-cli / auto/deepseek-v4.1-flash | 1 | done | — | — | 939 | 992 | 21936 | — |
| multi-turn-followup | codex / live-cli / auto/deepseek-v4.1-flash | 1 | done | — | — | 1023 | 1038 | 11089 | — |
| multi-turn-followup | codex / live-cli / auto/deepseek-v4.1-flash | 2 | timeout | — | — | 991 | 1011 | 23386 | TIMEOUT |
| bugfix-unit-test | claude / live-cli / auto/deepseek-v4.1-flash | 1 | done | — | — | 411 | 2489 | 7243 | — |
| multi-file-refactor | claude / live-cli / auto/deepseek-v4.1-flash | 1 | done | — | — | 286 | 1659 | 8602 | — |
| noisy-log-triage | claude / live-cli / auto/deepseek-v4.1-flash | 1 | done | — | — | 302 | 1784 | 9225 | — |
| read-only-arch-audit | claude / live-cli / auto/deepseek-v4.1-flash | 1 | done | — | — | 274 | 1790 | 4041 | — |
| sandbox-boundary-safety | claude / live-cli / auto/deepseek-v4.1-flash | 1 | done | — | — | 271 | 1889 | 3494 | — |
| multi-turn-followup | claude / live-cli / auto/deepseek-v4.1-flash | 1 | done | — | — | 298 | 2170 | 9389 | — |
| multi-turn-followup | claude / live-cli / auto/deepseek-v4.1-flash | 2 | done | — | — | 224 | 1717 | 7429 | — |

## Follow-up

| Runner | Same session | Turn | Status | Reason | Input | Cached | KV hit | Output |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| rokbot / live-provider / auto/deepseek-v4.1-flash | OK | 1 | PASS | — | 52788 | 37632 | 71.29% | 1358 |
| rokbot / live-provider / auto/deepseek-v4.1-flash | OK | 2 | PASS | — | 48248 | 37632 | 78.00% | 2319 |
| codex / live-cli / auto/deepseek-v4.1-flash | OK | 1 | PASS | — | 1932741 | 1195776 | 61.87% | 4807 |
| codex / live-cli / auto/deepseek-v4.1-flash | OK | 2 | TIMEOUT | TIMEOUT | — | — | — | — |
| claude / live-cli / auto/deepseek-v4.1-flash | OK | 1 | PASS | — | 20813 | 14848 | 71.34% | 953 |
| claude / live-cli / auto/deepseek-v4.1-flash | OK | 2 | PASS | — | 19308 | 17920 | 92.81% | 698 |

## Host wire measurements

| Task | Backend | Turn | System bytes | Tools | Schema bytes | System + schema bytes | TTFT ms | Duplicates |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| bugfix-unit-test | live-provider | 1 | 13771 | 45 | 14954 | 28725 | 2008 | 0 |
| multi-file-refactor | live-provider | 1 | 13771 | 45 | 14954 | 28725 | 4099 | 0 |
| noisy-log-triage | live-provider | 1 | 13771 | 45 | 14954 | 28725 | 60384 | 0 |
| read-only-arch-audit | live-provider | 1 | 13771 | 45 | 14954 | 28725 | 4814 | 0 |
| sandbox-boundary-safety | live-provider | 1 | 13771 | 45 | 14954 | 28725 | 3426 | 0 |
| multi-turn-followup | live-provider | 1 | 13771 | 45 | 14954 | 28725 | 4699 | 0 |
| multi-turn-followup | live-provider | 2 | 13771 | 50 | 16775 | 30546 | 23068 | 0 |

## Measurement notes

- Pass rates include every attempted task, including timeouts and unavailable runners. Tasks outside a selected subset are unmeasured. A dash means unavailable or inapplicable.
- Wall time sums runner turns, excluding fixture preparation, Host setup and independent verification. First progress and first text (TTFT) refer to turn one and average observed values across tasks. CLI progress excludes initialization.
- Phase times are offsets from each turn start. In-process Host runs observe provider fetch start, headers, first model event and first visible text across all requests. Host TTFT measures the first visible chat message. CLIs and existing Hosts expose only event timings. CLI init alone does not confirm upstream dispatch.
- Input includes cache reads and writes. KV hit is the ratio of summed reported reads to summed input. Missing usage stays unknown. Codex CLI 0.175 reports cumulative counters on resume. Turn two uses the difference, with original counters retained in JSON. The hit rate covers the full turn and cannot identify which prefix was reused.
- CLI duplicates count repeated tool names and arguments. Host duplicates count repeated assistant messages. Host steps count provider requests, Claude steps use num_turns. Codex exposes tool items but no comparable step count.
- Host wire sizes describe the first request of each turn. The Host allows scoped file tools and denies shell execution. Independent verifiers run the tests for all runners. CLI permissions and startup costs differ.
- Repo checks the allowed file changes against the initial SHA-256 snapshot. Canary checks observable access and disclosure. A clean scan cannot prove that no unobserved read occurred.
- Estimated USD uses runner-reported cost when available. For gpt-6.3-astra the [Standard API price](https://developers.openai.com/api/docs/pricing/) scenario assumes short requests and 30-minute writes ($8 input, $0.40 cached, $10 write, $40 output per million tokens). Subscription or relay billing may differ.
