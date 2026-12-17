[English](README.md) | [简体中文](README.zh-CN.md)

<p align="center"><img src="assets/logo.svg" width="480" alt="agy-workers"></p>

<p align="center"><strong>Delegate more. Consume less.</strong></p>
<p align="center">
<img alt="License: MIT" src="https://img.shields.io/badge/license-MIT-blue"> <img alt="Antigravity Plugins" src="https://img.shields.io/badge/Antigravity-Plugins-654dd4"> <img alt="Codex CLI" src="https://img.shields.io/badge/worker-Codex%20CLI-167d68"> <img alt="DeepSeek Harness" src="https://img.shields.io/badge/worker-DeepSeek%20Harness-167d68"> <img alt="0 Custom Agents / 1x Quota" src="https://img.shields.io/badge/0%20Custom%20Agents-1x%20Quota-405573">
</p>

Antigravity plans and verifies; local Codex CLI or DeepSeek Harness (`dsh`) workers investigate, implement, and test. Run one worker or coordinate parallel workers with a shared board and isolated Git worktrees. No custom agents are used, preserving the standard 1x quota.

## Why agy-workers?

Keep orchestration in Antigravity while delegating execution to the engine that fits the task. Workers return concise evidence for review; persistent swarms support parallel work, explicit landing, and safe cleanup. Token savings depend on the workload and are not guaranteed.

![Architecture: orchestration, workers, single or parallel execution, and verification](assets/architecture.svg)

## 5-Minute Quick Start

### Let Your AI Set This Up

Open this repository in your local AI assistant and paste this prompt. The assistant can follow [the setup playbook](docs/AI_SETUP.md) from installation through acceptance.

```text
Follow docs/AI_SETUP.md to install and verify agy-workers on this machine. Preserve my existing settings, tell me when a sign-in or Antigravity UI step needs my input, and report the results in a YAML receipt.
```

### Manual setup

1. Install Node.js 20+, Git, and at least one authenticated worker engine (see configuration below), then clone and install:

   ```sh
   git clone https://github.com/heyikun98-design/agy-workers.git
   cd agy-workers
   bash scripts/install.sh
   ```

   Use `bash scripts/install.sh --with-rules` to also install the recommended [global rules](examples/rules/) in `~/.gemini/config/rules`. The templates cover worker swarm routing, the custom agent policy, and delegation and verification. Installation defaults to symlinks and refuses to overwrite conflicts. Add `--copy` for copies or `--dry-run` to preview.

   Manual symlink alternative (keep the clone in place; resolve existing destinations first):

   ```sh
   mkdir -p ~/.gemini/config/plugins
   ln -s "$(pwd -P)/plugins/codex-worker" ~/.gemini/config/plugins/codex-worker
   ln -s "$(pwd -P)/plugins/dsh-worker" ~/.gemini/config/plugins/dsh-worker
   ln -s "$(pwd -P)/plugins/workers-hub" ~/.gemini/config/plugins/workers-hub
   ```

2. In Antigravity, enable the worker plugins under **Customizations → Installed**. Check your setup:

   ```sh
   bash scripts/doctor.sh
   bash scripts/doctor.sh --smoke
   ```

   The first command checks local prerequisites, plugin enablement, and rules. The second makes real read-only worker calls to check authentication, sandbox startup, and YAML receipts. Use `--engine auto` (default), `--engine codex`, `--engine dsh`, or `--engine all` to select coverage.

3. In an Antigravity conversation opened on your project, try one of these:

   ```text
   /codex-worker Find and fix the failing test; run the relevant checks.
   /dsh-worker Review this project for a small bug and propose a tested fix.
   /teamwork /codex-worker Independently review the API and tests, then report findings with file references.
   ```

Run `bash scripts/uninstall.sh` from the clone to remove the plugins. Use `bash scripts/uninstall.sh --with-rules` to also remove the recommended rule files. Add `--dry-run` to preview. User credentials and engine data are retained.

## Workers Hub

Workers Hub is an optional Antigravity panel for the current conversation that fuses the Codex Worker and DSH Worker views into one layout. It shows Codex quota bars, DSH token/cost stats and balance, collapsible model/effort controls for both engines, a unified Coordinator → Workers SVG flow graph, and a deduplicated shared board. The installer includes it by default. To use it, enable **Workers Hub** under **Customizations → Installed**, then open its panel.

## Preliminary Benchmark Results

Across three scenarios at `4f17032` (one run per group), the new Skill passed all checks. In the two completed stream-json scenarios, mean AGY uncached input fell **51.8% vs native**, while one scenario used **88.2% more system tokens**. These are not general performance estimates or established account quota savings. Local concurrency contaminated quota observations; even without it, clean quota attribution is not guaranteed. Cache writes were unavailable, historical runs included nested Seatbelt retries, and a fourth scenario was deferred after a 429. See the [preliminary report](benchmarks/PRELIMINARY_RESULTS.md) for all results and reproduction commands.

## Offline goal verification demo

```sh
node examples/verification/demo.mjs
```

No external model key is needed. Three self-reported PASS receipts still leave replay missing at 2/3; one replay check reaches 3/3, replacing the sample invalidates old evidence, and a corrupted frame fails the replay. This is an offline sample, not a claim about real-world latency.

Optional Swarm goal verification starts with `swarm init --contract <file>` (also available on `swarm run`). Use read-only `swarm status` to inspect gaps, `swarm verify --swarm <id> --check <id>` to run a declared check, or add `--approve-manual --verifier <id>` for a manual check. Compact receipts expose `checks_not_run`; Workers Hub shows goal acceptance on the first-screen goal row with expandable details. Worker `receiptOutcome`, landing `landEligible`, and goal `verification` are separate judgments.

The verification framework reads explicitly declared inputs inside the workspace. Local scripts require a predeclared `entrySha256` in the contract; run only trusted scripts, which are not sandboxed by this check. Verification in a `share` worktree does not replace integration verification in the main workspace after `land --apply`. Without `--contract`, existing `single`, `swarm`, and landing Gate workflows remain unchanged.

## Demo Walkthrough

1. In a project conversation, dispatch `/codex-worker Fix the failing test and run relevant checks.` For parallel work, use `/teamwork /codex-worker` with distinct assignments.
2. Inspect the structured YAML receipt for status, evidence, and any worker or worktree details. Resolve blocked or failed work before proceeding.
3. For a writing swarm, review the exported changes and use `land --apply` only after review; inspect the landing receipt.
4. Run `node tests/verify.mjs` and any task-specific checks in the integration workspace.

## How It Compares

| Approach | Main focus | Practical distinction |
| --- | --- | --- |
| Native AGY | Built-in orchestration and agents | No external worker setup; execution and quota behavior follow the native workflow. |
| MCP acceleration (e.g. agy-fast) | Faster or more efficient tool access | Addresses the tool layer; scope and capabilities depend on the integration. |
| Single-engine wrapper | Delegate to one external engine | Fewer engine choices; swarm and safety features depend on the wrapper. |
| agy-workers | Delegate to Codex or dsh with optional swarms | Shared board, isolated writing worktrees, review and explicit landing; requires local engine setup. |

## 3 Typical Scenarios

- **Focused fix:** delegate a bounded bug and its relevant tests to one worker.
- **Parallel review:** split independent read-only reviews across a swarm and compare findings.
- **Independent implementation:** assign non-overlapping paths to writing workers, inspect their exports, land, and run integration checks.

## Requirements & Configuration

- Node.js **20 or later** and Git; Antigravity with plugin support.
- Install and log in to Codex CLI. Optional `luna`, `terra`, and `sol` profiles go in `~/.codex/` or `$CODEX_HOME/`. Template `model` values are placeholders. Check which models your signed-in account can use before filling them in. Missing profiles use the default Codex configuration. See the [profile guide](examples/codex-profiles/README.md).
- Codex dispatch supports `single --profile terra --model gpt-6.2-terra` and swarm `--model` or per-worker JSON `model`. Use a complete model ID supported by your CLI and account; explicit models override the profile model and are inherited on wake/resume. Saved sidebar Model and Effort selections override caller selections for single, swarm, and wake until reset to Auto. After reset, wake/resume inherits the last recorded model unless the caller overrides it. Cached models may not be available to your account. See the [Codex worker skill](plugins/codex-worker/skills/codex-worker/SKILL.md) for details.
- The `dsh` headless CLI has no direct `--model` flag: `single` accepts a custom `--patch`, while swarm CLI/JSON rejects `--model` / `model`. A saved sidecar model preference applies to both single and swarm with OpenCode Go authentication; other authentication modes ignore it and clear the effective model in worker state. See the [dsh worker skill](plugins/dsh-worker/skills/dsh-worker/SKILL.md).
- Install DeepSeek Harness (`dsh`). dsh-worker defaults to Desktop authentication. Set `DEEPSEEK_API_KEY` for API Key mode (optionally `DEEPSEEK_BASE_URL`), or put `{"mode":"api","apiKey":"YOUR_API_KEY"}` in `~/.dsh/worker-auth.json`. Set its `mode` to `desktop` to switch back; the environment key takes precedence. API Key mode displays available API balance in the sidecar.
- Set `CODEX_BIN` or `DSH_BIN` to an executable path to override discovery.
- The dispatcher runs `codex exec` and `codex exec resume` non-interactively with `-c approval_policy="never"` by default. Use `--approval-policy inherit` to keep an external session’s saved policy.

### Timeouts and recovery

Set limits in whole seconds. Per-worker JSON takes precedence over CLI flags, then environment variables, then defaults.

| Limit | CLI | Worker JSON | Codex (default) | DSH (default) |
| --- | --- | --- | --- | --- |
| Wall time | `--timeout` | `timeout` | `CODEX_WORKER_TIMEOUT` (1800s) | `DSH_WORKER_TIMEOUT` (300s) |
| Idle time | `--idle-timeout` | `idleTimeout` | `CODEX_WORKER_IDLE_TIMEOUT` (0, disabled) | `DSH_WORKER_IDLE_TIMEOUT` (0, disabled) |

- For unattended runs, opt into an idle limit if useful. Recognized worker events reset only the idle timer. A long, quiet test can trigger it.
- Around 10 minutes into a long task, the coordinator should check live `last activity` with read-only `swarm status --swarm <id>`. It flags stale PIDs as `interrupted (stale pid)`. After an interruption, `wake` can reclaim a worker still marked `working` only once the dispatcher and any recorded child process are confirmed dead.
- On timeout, local process-group cleanup is best effort. For commands run over SSH, configure a timeout or supervision on the remote host.
- For `swarm add`, `run` and `wake`, `--file <path>` aliases the positional input file. Choose only one input source.

## Worker context and acceptance

- For Codex, `single --profile default` uses the local configuration when no explicit model or sidebar override applies. Choose by actual capabilities, task ambiguity, coupling and verification needs. Resolve conflicting pinned choices before dispatch.
- Both engines share execution, scope and evidence guidance. A brief can include confirmed decisions, failed attempts and tentative hypotheses. State required and optional checks explicitly. Single separates the task from execution and reporting guidance. Ordinary questions get direct answers. Request a structured receipt for a machine-readable result. Swarm includes findings before a compact YAML receipt for analysis and review.
- Normal `wake` sends the update to the existing session. With `wake --fresh` or a missing session ID, the dispatcher sends the goal, original assignment, recent coordinator updates, a bounded prior evidence summary and the current message. It does not replay the shared board or raw logs. Restate current scope and acceptance for legacy or incomplete context. Start a new worker for unrelated tasks.
- Verify the structured `priorEvidence` in a fresh handoff before relying on it. It includes the attempt number, state, timeout reason and snapshot hashes (`patchSha256`, `baseSha`) when available. If the receipt is missing or its lists are empty, the dispatcher falls back to diff statistics and last activity.
- Prior evidence is a JSON summary capped at 2,048 UTF-16 code units. It reserves space for the outcome, blockers, failures, skipped checks (required first) and output path before listing changes and passes. Long fields may end in an ellipsis. When `truncated` is true, `omitted` counts whole entries left out of each list. Consult the original output for full details.
- The local `swarm.json` stores a credential-filtered brief and recent coordinator updates in `taskContext`. Updates retain whole messages up to 8,192 UTF-16 code units. Omissions are flagged. Keep secrets and sensitive details out of requests. Filtering is best effort.
- Use PASS for verified requirements, PARTIAL for unmet or unverified requirements and BLOCKED for missing prerequisites. A PASS with `checks_not_run: ["required: replay"]` becomes PARTIAL and fails the normal landing gate. Optional entries such as `"optional: UI"` and legacy untagged entries do not automatically fail the gate. Inspect omissions and use goal contracts for independent verification.
- Worker self-correction stays within the execution budget. The coordinator skill allows one evidence-based autonomous re-dispatch per unresolved task across engines and sessions. This is guidance, not a CLI counter.

## How It Works & Safety

- **0 custom agents:** explicit invocation with `disable-model-invocation: true` preserves the standard 1x quota.
- Snapshots use a temporary `GIT_INDEX_FILE` and leave the user's Git index untouched. Writing swarm workers use isolated worktrees checked out from HEAD; uncommitted main-workspace changes are not included.
- Use `swarm kill --swarm <id> (--name <worker> | --all) [--force]` for cleanup. Select one worker or all workers. Even with `--force`, cleanup refuses active workers and those whose process status is uncertain.
- Review the exported snapshot before `land --apply`. Default `kill` checks protect unlanded work and use landing receipts; `--force` discards that protection. An applied change followed by a failed cleanup must not be landed again.
- Use `--board` with the same absolute board path to coordinate across engines. Verification is tiered: check scope and evidence for small work, review key diffs for ordinary changes, and independently verify high-risk changes.
- See the [Codex worker skill](plugins/codex-worker/skills/codex-worker/SKILL.md) and [dsh worker skill](plugins/dsh-worker/skills/dsh-worker/SKILL.md) for commands, receipts, and cleanup details.

## Troubleshooting / FAQ

- **Plugin missing?** Check the symlink or copy, enable it under **Customizations → Installed**, and run `bash scripts/doctor.sh`. Keep a symlinked clone in place.
- **Engine not found or authentication fails?** Check the relevant CLI and login, or configure `CODEX_BIN` / `DSH_BIN` and the dsh authentication options above.
- **Why did land or kill refuse?** Review the receipt, worktree changes, commits, and main-workspace conflicts. Do not force cleanup until you deliberately accept losing unlanded work. Use the skills' `prune --dry-run` guidance to preview stale cleanup. `swarm prune` is also fail-closed: orphan worktrees, missing or invalid `baseSha`, or worktrees whose `HEAD` differs from `baseSha` are preserved rather than silently deleted.
- **Lock timeout after an abrupt crash?** State, board, and `swarm-land.lock` directory locks are fail-closed and never auto-stolen by age. After confirming no active `codex-dispatch.mjs` or `dsh-dispatch.mjs` process is running, remove the stale `.lock` directory manually and retry.
- **macOS exit 71 or `status: blocked`?** A nested Seatbelt sandbox can prevent Codex from starting. Run the worker outside the enclosing sandbox or use an environment where the required sandbox can start; inspect the receipt before retrying.
- **Does 1x mean all usage is free?** No. External engines have their own usage and billing; the preliminary results do not establish account quota savings.

## Environment & Privacy

Testing has primarily been on macOS. Worktree checkout can run Git checkout hooks. Tasks, board messages, patches, worktrees, and worker-provider requests may contain sensitive information. In single mode, truncated output is saved in full under the system temporary directory in `codex-worker-logs/` or `dsh-worker-logs/`; remove it when no longer needed.

In swarm mode, each worker's completed output is persisted at `<swarmDir>/outputs/<name>-<executionId>-a<n>.md`, using the execution ID and attempt number so that a same-name re-add or wake cannot overwrite an earlier result. When the whole batch's stdout would exceed the fixed 8,000-character cap, output switches to a bounded compact index; if that index still exceeds the cap, it is written to `<swarmDir>/outputs/batch-<id>.md`.

Swarm state and boards default to `~/.codex/swarms/` and `~/.dsh/swarms/` (or their configured homes). Land or deliberately discard work and use `kill` before removing obsolete swarm directories; review shared boards stored elsewhere separately. `outputs/` survives `kill` and `prune` and is removed only when the swarm directory is explicitly deleted. Output text that references paths inside a worktree may become stale after that worktree is cleaned up. Replacing common credentials and keys with `REDACTED` is best-effort credential sanitation; it does not guarantee removal of all arbitrary sensitive content.

For external visualization or desktop companions (such as pixel agents or status panels), the local worker state files (`codex-worker-state.json` / `dsh-worker-state.json`) and `swarms/<id>/swarm.json`, which are updated atomically, can be watched read-only. Core aligned swarm worker fields include `state`, `executionId`, `runAttempt`, `receiptOutcome`, `landEligible`, `outputPath`, `updatedAt`, and `usage` (top-level fields are aligned; token breakdowns inside `usage` retain each engine’s native format, such as `cachedInputTokens` versus `cacheReadTokens`/`steps`); no webhook or runtime coupling is required.

Update checks: the Workers Hub, Codex Worker, and DSH Worker panels (non-blocking background check) and `scripts/doctor.sh` (unless `--no-update-check` is passed) check GitHub for a newer release or `main` plugin version at most once every 24 hours, caching the result and per-version dismissals in `~/.config/agy-workers/update-check.json` and failing quietly when offline. Update checks are automatically skipped for local Git checkouts ahead of upstream, and can be disabled via `AGY_WORKERS_NO_UPDATE_CHECK=1`, creating `~/.config/agy-workers/no-update-check`, or running `git config agy-workers.updateCheck false` in a cloned repo.

## Verification

```sh
git diff --check
cmp plugins/codex-worker/bin/receipt-gate.mjs plugins/dsh-worker/bin/receipt-gate.mjs
cmp plugins/codex-worker/lib/worker-prompt.mjs plugins/dsh-worker/lib/worker-prompt.mjs
cmp plugins/codex-worker/lib/verification.mjs plugins/dsh-worker/lib/verification.mjs
cmp plugins/codex-worker/lib/swarm-verification.mjs plugins/dsh-worker/lib/swarm-verification.mjs
node examples/verification/demo.mjs
node tests/contract-lint.mjs
node tests/verify.mjs
node tests/swarm-verification.verify.mjs
node tests/cli-args.property.mjs
node tests/scripts.verify.mjs
node tests/hub.verify.mjs
node tests/hub-ui.verify.mjs
node tests/token-monitor.verify.mjs
```

## Contributing / License

Contributions and issue reports are welcome. Run the verification commands above before submitting changes. Licensed under the [MIT License](LICENSE).
