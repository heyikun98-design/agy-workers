# Token Monitor

Standalone Node.js ESM; no npm dependencies. From the repository root:

```sh
node tools/token-monitor/bin/token-monitor.mjs --help
node tools/token-monitor/bin/token-monitor.mjs probe
node tools/token-monitor/bin/token-monitor.mjs bench start --run-id example --group C --scenario bugfix --conversation-id CONVERSATION
# Perform the task, then:
node tools/token-monitor/bin/token-monitor.mjs bench finish --run-id example --acceptance pass --first-pass true
node tools/token-monitor/bin/token-monitor.mjs report --input ~/.token-monitor
node tools/token-monitor/bin/token-monitor.mjs bench run --suite benchmarks/agy-workers-suite.json
```

The last command only prints the 36-run plan. Omitting `--suite` loads the built-in `benchmarks/agy-workers-suite.json` relative to the `token-monitor` module regardless of the caller's working directory, whereas an explicit relative `--suite` path is resolved against the caller's current working directory. `--execute` explicitly runs it in detached worktrees and invokes `agy -p`; worktrees are retained for inspection. Run from the repository whose refs are to be tested. Group A disables slash commands, B uses `db21dfb`, and C uses `4f17032`; change the suite ref to `HEAD` to test the current checkout. Pin models and prepare equivalent task conditions before comparing groups. A run's exit status is not an acceptance judgment: record checks and first-pass results separately. Use `--store`, `--agy-root`, `--codex-root`, and `--dsh-root` to select local data locations. Only inspect telemetry owned by the current user.

| Source / field | Availability and interpretation |
| --- | --- |
| AGY transcript | Planner input is uncached new input; cache reads and output are separate. Checkpoints are counted separately and in total. Available only when transcript entries contain them. |
| AGY usage quota | Remaining fraction delta per matching bucket; a reset or failed snapshot makes the delta unavailable. It is not a token counter. |
| Codex sessions | Input includes cached input, so uncached input subtracts cached input. Last cumulative usage is preferred over per-turn entries; dispatcher fallback is less complete. |
| DSH sessions | Input is uncached new input; cache read/write are separate. Reasoning is unavailable unless explicitly reported; cost is only estimated for known prices and numeric token buckets. |
| Dispatcher | Correlation depends on session IDs, conversation or cwd, and available state files. Missing telemetry is unavailable, not zero. |
| Quality | Acceptance and first-pass status require explicit evidence; process exit alone does not establish quality. |

Reports calculate means and medians using numeric samples only and preserve `unavailable` for missing evidence. Token reduction is not equivalent to AGY quota reduction: no public conversion formula exists.
