# Preliminary benchmark results

At base revision `4f17032`, each scenario was run once (n=1) with `gemini-4-neon-high` and `--effort high`. A is native AGY, B uses the old Skill (`db21dfb`), and C uses the new Skill (`4f17032`). Results are preliminary, not a general performance estimate. Token counts and elapsed times are observed values, not account quota savings.

## Pilot: dsh-cache-write-bugfix

| Group | Acceptance | AGY uncached input | AGY cache read |
| --- | --- | ---: | ---: |
| A | PASS 6/6 | 117,739 | 435,780 |
| B | PASS 6/6 | 120,438 | 386,266 |
| C | PASS 6/6 | 51,150 (−56.6% vs A; −57.5% vs B) | 88,293 (−79.7% vs A) |

## Completed stream-json scenarios

Token columns are AGY uncached input, AGY cache read, AGY output, Codex and system total respectively. Time is wall-clock seconds.

| Scenario | Group | Acceptance | Turns | Tools | Uncached | Cache read | Output | Codex | System | Time | Recovery |
| --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| multi-file-dsh-telemetry | A | PASS 5/5 | 16 | 26 | 140,089 | 1,292,461 | 47,060 | 0 | 1,479,610 | 450.0 | — |
| | B | PASS 5/5 | 11 | 19 | 117,017 | 673,469 | 15,160 | 592,101 | 1,397,747 | 384.5 | 1 coldRetry |
| | C | PASS 5/5 | 8 | 10 | 73,196 | 143,798 | 8,219 | 617,260 | 842,473 | 324.3 | 1 coldRetry |
| diagnosis-session-attribution | A | PASS 2/2 | 11 | 21 | 159,118 | 964,698 | 47,701 | 0 | 1,171,517 | 526.2 | — |
| | B | FAIL 1/2 | 13 | 17 | 119,104 | 977,403 | 16,031 | 1,567,159 | 2,679,697 | 779.4 | 1 coldRetry + 1 resume |
| | C | PASS 2/2 | 11 | 13 | 70,961 | 317,083 | 14,040 | 1,802,385 | 2,204,469 | 823.9 | 1 coldRetry + 1 resume |

For multi-file telemetry, C vs A: uncached −47.7%, cache read −88.9%, output −82.5%, system −43.1%. For diagnosis, C vs A: uncached −55.4%, cache read −67.1%, output −70.6%, system **+88.2%**. Lower AGY tokens did not consistently mean lower total system usage or time.

### Mean across the two completed stream-json scenarios

The 429-aborted `swarm-cross-engine-audit` is excluded. Rounded values are shown; pass rate counts scenarios passing all checks.

| Metric | A | B | C |
| --- | ---: | ---: | ---: |
| AGY uncached | 149,604 | 118,061 | 72,079 (−51.8% vs A; −38.9% vs B) |
| AGY cache read | 1,128,580 | 825,436 | 230,441 (−79.6% vs A) |
| AGY output | 47,381 | 15,596 | 11,130 (−76.5% vs A) |
| Pass rate | 100% | 50% | 100% |

## Limitations

- Each group has only one run per scenario; variability and generalization are unknown.
- Quota observations were marked `known_contaminated` by local concurrent activity. Even without local concurrency, clean quota attribution is not guaranteed. Token reductions do not imply equivalent AGY quota reductions.
- `cacheWriteTokens` was unavailable in the measurements.
- Historical runs included nested macOS Seatbelt cold retries; preflight now guards that boundary, so reruns may differ.
- `swarm-cross-engine-audit` was deferred after a 429 and is excluded from the two-scenario mean.

## Reproduction

Run from the repository with the suite refs available and configured AGY and worker CLIs. Dry runs print the plan; execution invokes AGY, consumes provider resources, and creates worktrees retained for inspection. The expanded suite includes the deferred scenario. Record acceptance and environmental conditions independently; new runs will not necessarily reproduce these values.

```sh
node tools/token-monitor/bin/token-monitor.mjs bench run --suite benchmarks/pilot-bugfix-suite.json --dry-run
node tools/token-monitor/bin/token-monitor.mjs bench run --suite benchmarks/pilot-bugfix-suite.json --execute --model gemini-4-neon-high --effort high
node tools/token-monitor/bin/token-monitor.mjs bench run --suite benchmarks/expanded-v1-suite.json --dry-run
node tools/token-monitor/bin/token-monitor.mjs bench run --suite benchmarks/expanded-v1-suite.json --execute --model gemini-4-neon-high --effort high
```
