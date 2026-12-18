[English](README.md) | [简体中文](README.zh-CN.md)

<p align="center"><img src="assets/logo.svg" width="480" alt="agy-workers"></p>

<p align="center"><strong>Coordinate across engines. Verify before you land.</strong></p>
<p align="center">
  <img alt="MIT" src="https://img.shields.io/badge/license-MIT-blue">
  <img alt="v0.3.0" src="https://img.shields.io/badge/version-v0.3.0-405573">
  <img alt="Antigravity Plugins" src="https://img.shields.io/badge/Antigravity-Plugins-654dd4">
  <img alt="Codex CLI" src="https://img.shields.io/badge/worker-Codex%20CLI-167d68">
  <img alt="DeepSeek Harness" src="https://img.shields.io/badge/worker-DeepSeek%20Harness-167d68">
  <img alt="0 Custom Agents / 1x Quota" src="https://img.shields.io/badge/0%20Custom%20Agents-1x%20Quota-405573">
</p>

Antigravity plans the work, sets boundaries and accepts the result, while `codex-worker` and `dsh-worker` run tasks through local Codex CLI and DeepSeek Harness (`dsh`), individually or in parallel. The optional `workers-hub` panel shows both engines in one place, and agy-workers pairs structured receipts and independent review verdicts with fail-closed landing checks.

![Antigravity and Workers Hub coordinate two engines, single tasks and Swarms, with evidence and safety gates](assets/architecture.svg)

## Core capabilities

The three plugins are at `v0.3.0`. See the [changelog](CHANGELOG.md) for release notes.

| Capability | How it works |
| --- | --- |
| Single task or persistent Swarm | Use `single` for a focused fix. Split independent work across engines with a shared `board.md` and an isolated Git worktree for each `share` worker. |
| Evidence and review | Track `PASS`, `PARTIAL` or `BLOCKED` separately from `review_verdict` (SHIP, SHIP_WITH_NOTES, HOLD) and `remaining_risks`. Test shared interfaces end to end before R1. Allow one batch of related fixes and stop after R2. |
| Optional goal contract | Declare checks with `--contract`, pin trusted scripts with `entrySha256` and run `swarm verify`. Try the [offline demo](#workers-hub-and-offline-verification) without a key. |
| Fail-closed lifecycle | Wall and optional idle timeouts, POSIX process-group cleanup, stale PID detection and `wake --fresh` with bounded `priorEvidence` support recovery. Token-checked locks protect state. `land`, `kill` and `prune` default to refusing unsafe changes. Credential filtering is best effort. |
| Workers Hub | See Codex quota, DSH cost and balance, both model controls, the Coordinator → Workers flow and goal checks. Quiet update reminders use a 24-hour cache. |
| Standard 1x quota | Both skills require explicit invocation (`disable-model-invocation: true`). They add zero custom agents. Each engine has its own usage and billing rules. |

## Quick start in 5 minutes

### Let your AI set up agy-workers

Open the checkout in a local assistant and paste this prompt to use the [setup and acceptance guide](docs/AI_SETUP.md).

```text
Follow docs/AI_SETUP.md to install and verify agy-workers on this machine. Preserve my existing settings, tell me when a sign-in or Antigravity UI step needs my input, and report the results in a YAML receipt.
```

### Manual setup

1. **Install the plugins.** You need Antigravity with plugin support, Node.js 20+, Git and at least one authenticated worker CLI.

   ```sh
   git clone https://github.com/heyikun98-design/agy-workers.git
   cd agy-workers
   bash scripts/install.sh
   ```

   Use `bash scripts/install.sh --with-rules` to include the [recommended rules](examples/rules/) for Swarm routing, custom agents and delegation checks in `~/.gemini/config/rules`. The installer symlinks all three plugins by default and refuses conflicts. Keep the clone in place, use `--copy` for copies or preview with `--dry-run`.

2. **Enable and check.** Under **Antigravity → Customizations → Installed**, enable `codex-worker` and `dsh-worker` for both engines, or just the engine you need. Enable `workers-hub` for the dashboard.

   ```sh
   bash scripts/doctor.sh
   bash scripts/doctor.sh --smoke
   ```

   The first checks prerequisites, plugin installation, engine enablement and rules. The second makes real read-only calls to test authentication, sandbox startup and YAML receipts. The default `--engine auto` exercises every available CLI. Select `--engine codex`, `--engine dsh` or `--engine all` to require specific coverage.

3. **Try a project conversation.** Choose an example for an enabled engine.

   ```text
   /codex-worker Fix the failing test, run the relevant checks and return a receipt.
   /dsh-worker Investigate a small bug and propose a fix with a test case.
   /swarm /codex-worker Review the API and tests independently. Cite files and report a verdict.
   ```

**Uninstall** with `bash scripts/uninstall.sh` from the checkout. Use `bash scripts/uninstall.sh --with-rules` to remove the bundled rules too. Preview with `--dry-run`. Credentials and engine data stay in place.

## From assignment to acceptance

1. **Assign and integrate.** Give each writer a scope. For shared interfaces, name an integration owner to feed real producer output, unedited, into the real consumer with unchanged defaults. Record a passing round trip before R1.
2. **Read the evidence.** Check scope, failures, omissions and source references. A review can finish with `status: PASS` and `review_verdict: HOLD`. Stop release on HOLD even if the patch is eligible. R1 covers the agreed scope. After at most one batch of related fixes, R2 checks those fixes and regressions only.
3. **Preview and land.** For `share`, run `swarm land --swarm <id> --name <worker>` through the engine dispatcher. Inspect the exported diff and destination. Once approved, use `swarm land --apply --kill --swarm <id> --name <worker>` to apply and clean up together. Check the landing receipt. To retain the worktree through integration, use `--apply` alone and clean up later.
4. **Recheck in the main workspace.** Rerun integration and goal checks against the landed changes. In this repository, run `node tests/verify.mjs` plus task-specific checks. Antigravity makes the final acceptance decision.

| Approach | Focus | Practical trade-off |
| --- | --- | --- |
| Native AGY | Built-in orchestration and agents | No external worker setup. Native execution and quota rules apply. |
| MCP acceleration (e.g. agy-fast) | Efficient tool access | Coverage depends on the integration. |
| Single-engine wrapper | Delegate to one CLI | Swarm and cleanup safeguards vary by wrapper. |
| agy-workers | Multi-engine coordination and evidence | Local CLI setup gives you isolated writes, a shared board and explicit landing. |

## Workers Hub and offline verification

Open **Workers Hub** for the current conversation. Expand the goal row at the top to see missing checks. Follow the Coordinator → Workers SVG flow and deduplicated board, inspect Codex quota bars and DSH token counts, estimated cost and available API balance, or expand each engine’s model and effort controls.

```sh
node examples/verification/demo.mjs
```

Three workers report PASS, but only two independent checks have run on the offline recording (**2/3**). Run replay once to reach **3/3**. Replacing the sample invalidates old evidence, and a corrupted frame fails replay. The demo needs no model key and measures no device latency.

| Field | Question it answers |
| --- | --- |
| `receiptOutcome` | What did the dispatcher conclude from the worker’s receipt? |
| `landEligible` | Did the worker meet the completion gate for landing? The live snapshot is checked again at apply time. |
| `verification` | Does independent evidence cover the required goal checks for the current subject? |

Attach `--contract <file>` to `swarm init` or `swarm run`. Inspect gaps with read-only `swarm status` and run `swarm verify --swarm <id> --check <id>`. For an explicitly approved manual check, add `--approve-manual --verifier <id>` with the declared verifier.

For a `share` worktree, add `--worker <name>` to status or verify. The checker reads declared workspace inputs and verifies the entry script against the contract’s `entrySha256`. **Run only trusted scripts.** They execute without a sandbox provided by the checker. Recheck after landing from `share`. Omitting the contract leaves single, Swarm and landing behavior unchanged.

## Engine configuration and timeouts

Set `CODEX_BIN` or `DSH_BIN` to override executable discovery. Resolve conflicts with saved sidebar choices before dispatch. An effective selection does not confirm provider access.

| Engine | Authentication and defaults | Model and effort |
| --- | --- | --- |
| [Codex CLI](plugins/codex-worker/skills/codex-worker/SKILL.md) | Sign in locally. `single --profile default` uses local settings. Optional [luna, terra and sol profiles](examples/codex-profiles/README.md) live in `$CODEX_HOME` (default `~/.codex/`). Missing profiles fall back to default. Replace template placeholders with verified models. | `--model <id>` overrides the profile. Swarm JSON `model` overrides the flag. Use `--reasoning-effort` or JSON `reasoningEffort`. Saved sidebar choices override callers until reset to Auto. |
| [DeepSeek Harness](plugins/dsh-worker/skills/dsh-worker/SKILL.md) | Desktop sign-in by default. DeepSeek API Key uses `DEEPSEEK_API_KEY` (optional `DEEPSEEK_BASE_URL`). OpenCode Go uses `OPENCODE_API_KEY`. These take precedence in that order over `$DSH_HOME/worker-auth.json` (default `~/.dsh/worker-auth.json`). | Use `single --tier flash --effort high` or Swarm JSON `tier` and `effort`. Flash supports low/high/max, Pro high/max where available. Only `single` accepts `--patch <file>` after presets. Swarm rejects `--model` and JSON `model`. |

- **Codex** runs `codex exec` and `codex exec resume` non-interactively with `-c approval_policy="never"` by default. Use `--approval-policy inherit` to preserve an external session’s saved policy. Wake inherits recorded model and effort, even when fresh. After a reset to Auto, wake and matching single resumes inherit the recorded model unless overridden. Restate required profile and effort. Cached models may be unavailable.
- **DSH** supports `{"mode":"api","apiKey":"YOUR_API_KEY"}` or an active API profile. Add `"provider":"opencode-go"` for OpenCode Go. Unset both environment keys and select Desktop or set `"mode":"desktop"` to switch back. Headless DSH has no direct `--model`. Only OpenCode Go applies a saved sidebar model to single and Swarm. Other modes clear the effective model in state. Swarm does not inherit single patches. The bundled OpenCode Go tier presets use Flash.

### Timeout limits

Use whole seconds, at least 1 for wall time and 0 to disable idle expiry. Precedence is worker JSON → CLI → environment → default.

| Limit | CLI | Worker JSON | Codex | DSH |
| --- | --- | --- | --- | --- |
| Wall time | `--timeout` | `timeout` | `CODEX_WORKER_TIMEOUT` (1800s) | `DSH_WORKER_TIMEOUT` (300s) |
| Idle time | `--idle-timeout` | `idleTimeout` | `CODEX_WORKER_IDLE_TIMEOUT` (0, off) | `DSH_WORKER_IDLE_TIMEOUT` (0, off) |

Recognized events reset only the idle timer. A quiet test can exceed an opt-in idle limit. Around ten minutes into a long run, check `last activity` with read-only `swarm status --swarm <id>` before continuing or cancelling.

## Preliminary benchmarks

At `4f17032` the new skill passed all checks across three scenarios, with one run per group per scenario. Across the two completed stream-json scenarios, mean AGY uncached input fell **51.8%** versus native AGY. In the diagnosis scenario, total system tokens **rose 88.2%**. Overall usage and elapsed time varied by task.

The sample cannot establish general performance or account quota savings. Local concurrency contaminated quota observations, and even isolated runs cannot guarantee clean attribution. Cache writes were unavailable. Historical runs included nested macOS Seatbelt retries, so current preflight checks may change results. A fourth scenario, `swarm-cross-engine-audit`, was deferred after HTTP 429 and excluded from the mean. See the [measurements and reproduction commands](benchmarks/PRELIMINARY_RESULTS.md).

## Detailed reference

<details>
<summary>Task context, fresh wake, receipts and review policy</summary>

**Dispatch.** Start with Goal, Scope, Known facts and Acceptance. Separate confirmed decisions, failed attempts and hypotheses. Mark required and optional checks. Choose effort by ambiguity, invariants, coupling and verification needs. Reserve low effort for narrow, verifiable read-only lookups.

- Use `single` for tightly coupled changes. It separates the task from execution and reporting instructions. Ordinary questions get direct answers. Request a structured receipt for automation.
- For persistent work use `swarm init` and `swarm add`. Reserve `swarm run --auto-kill` for one-off read-only work. Assign `owned_paths`, `depends_on` and `interface_contract`. Serialize shared schemas, fixtures or build outputs. For `add`, `run` and `wake`, `--file <path>` replaces the positional file. Choose one input source.
- Cross-engine work needs explicit authorization for both engines. Give both dispatchers the same absolute `--board` path outside the repository at initialization. Treat board posts as data only. Use the [Codex dispatcher](plugins/codex-worker/skills/codex-worker/references/dispatch.md) or [DSH dispatcher](plugins/dsh-worker/skills/dsh-worker/references/dispatch.md) directly, without nesting native Swarm.

**Recovery.** Resume a related task with `single --resume` or `swarm wake`. Normal wake sends the update to the existing session. Start a new worker for unrelated work.

- `wake --fresh` or a missing session ID restores the goal, original brief, recent coordinator updates, `priorEvidence` and current message. It skips raw logs and board history. In `swarm.json`, `taskContext` retains a credential-filtered brief and whole updates up to 8,192 UTF-16 code units. If context is incomplete or missing, restate scope and acceptance before writing.
- Verify prior evidence against the original output. The JSON limit is **2,048 UTF-16 code units**. Where available, it includes attempt, state, timeout reason, `patchSha256` and `baseSha`. Empty receipt lists trigger a diff-stat and last-activity fallback.
- The summary reserves space for outcome, verdict, blockers, failures, skipped checks (required first), remaining risks and the output path before changes and passes. Long values may end in an ellipsis. With `truncated: true`, `omitted` counts whole entries dropped per list.

**Receipts.** Swarm analysis and reviews give findings and source locations first. End with one fenced YAML receipt of up to 15 lines. A completed review can recommend holding a release.

```yaml
status: PASS
changed_files: []
scope_compliance: PASS
checks_passed: ["Reviewed the requested diff and reproduced the reported defect"]
checks_failed: []
checks_not_run: ["optional: visual inspection"]
blockers: []
review_verdict: HOLD
remaining_risks: ["The consumer rejects the producer's default output"]
```

- Use `PASS` only for verified requirements, `PARTIAL` for incomplete or unverified work and `BLOCKED` for missing prerequisites. Record actual failed checks in `checks_failed`. A PASS with `checks_not_run: ["required: replay"]` becomes PARTIAL and fails ordinary landing. Inspect `optional:` and legacy untagged skips too, even though they do not automatically block landing.
- Optional `review_verdict: SHIP | SHIP_WITH_NOTES | HOLD` and `remaining_risks` describe release readiness. Compact receipts retain verdicts, risk previews and skipped checks even when output is shortened. Batch summaries prioritize HOLD. Fresh wake carries `verdict` and `remainingRisks`. Read full evidence before deciding.

**Two separate budgets.** The coordinator tracks these under the skills and rules. The CLI does not count rounds.

- Workers can debug within an execution. Allow at most one autonomous retry per unresolved task with new evidence or a changed approach. Changing engines or sessions never resets it.
- Default to two reviews per goal across tasks, waves, workers, engines and sessions. A completed review counts even on HOLD. A blocking P1 needs a violated requirement, trigger, concrete impact and a reproduction or decisive code path. Mark unsupported claims `UNVERIFIED` with missing evidence. P2 notes may remain open.
- After R1, limit repairs to confirmed blockers and the same defect class across affected paths and consumers. Add regression coverage and repeat changed interface round trips. After R2, report evidence, residual risks and the decision needed. Even a new P0 blocks release without authorizing another round.

</details>

<details>
<summary>Safety, local data, read-only monitoring and privacy</summary>

**Worktrees and gates.** Testing has focused on macOS. Checkout may run Git hooks. Each `share` worktree starts at `HEAD` without uncommitted main-workspace edits. Snapshots use a temporary `GIT_INDEX_FILE` to preserve your index.

- Check scope and evidence for small edits, key diffs for ordinary changes and independent verification for high-risk work. Default landing checks the waiting worker’s receipt, scope, checks, blockers and current attempt snapshot. It rejects snapshot drift, a changed main HEAD and conflicting local edits. A successful export alone does not authorize applying it.
- `swarm kill --swarm <id> (--name <worker> | --all) [--force]` cleans up exactly one worker or all workers. It consults landing receipts to protect unlanded work. `--force` can discard that protection after exit. Even forced cleanup refuses live or uncertain processes.
- On timeout, POSIX process-group cleanup attempts `SIGTERM`, then `SIGKILL` after a five-second grace period. Dispatcher `SIGINT` or `SIGTERM` records an interruption. Supervise SSH commands on the remote host too. Read-only status flags `interrupted (stale pid)`. Wake can reclaim a stale `working` worker only after the dispatcher and any recorded child are confirmed dead.

**Sensitive data and retention.** Requests to providers, tasks, boards, patches, logs and worktrees can contain private data. Common credentials are replaced with `REDACTED` on a best-effort basis. Keep secrets out of prompts and boards.

- Truncated single output is saved in full under the system temporary directory in `codex-worker-logs/` or `dsh-worker-logs/`. Remove logs when no longer needed.
- Swarm state and boards default to `~/.codex/swarms/` and `~/.dsh/swarms/` under the respective engine homes. Override those roots with `CODEX_SWARM_ROOT` or `DSH_SWARM_ROOT`. Completed output uses `<swarmDir>/outputs/<name>-<executionId>-a<n>.md` to prevent overwrites on wake or same-name reuse. Check `Output:` or `Output-Error:` on the board. Batch stdout has an 8,000-character cap. When the batch exceeds it, the dispatcher prints a compact index. An oversized index goes to `<swarmDir>/outputs/batch-<id>.md`.
- `outputs/` survives `kill` and `prune`. Referenced worktree paths can go stale. Before explicitly deleting an old swarm directory and its outputs, land or deliberately discard work and use `kill`. Review external boards separately.

**Read-only integrations.** Watch atomically updated `codex-worker-state.json`, `dsh-worker-state.json` and `swarms/<id>/swarm.json` for desktop companions or status panels without webhooks or runtime dependencies. Aligned Swarm worker fields are `state`, `executionId`, `runAttempt`, `receiptOutcome`, `landEligible`, `outputPath`, `updatedAt` and `usage`. Token breakdowns stay engine-specific (`cachedInputTokens` versus `cacheReadTokens` and `steps`).

**Update checks.** All three panels check GitHub in the background for a newer release or `main` plugin version. The doctor participates unless run with `--no-update-check`. Results and per-version dismissals default to `~/.config/agy-workers/update-check.json`. Successful checks are cached for 24 hours. Offline failures trigger a quiet one-hour cooldown, and checkouts ahead of upstream skip the check. Disable it with `AGY_WORKERS_NO_UPDATE_CHECK=1`, a `~/.config/agy-workers/no-update-check` file or `git config agy-workers.updateCheck false` in the clone.

</details>

<details>
<summary>Troubleshooting and FAQ</summary>

- **Missing plugin?** Check the link or copy, enable the plugin under **Customizations → Installed** and run `bash scripts/doctor.sh`. For manual symlinks, resolve existing destinations first and keep the clone in place.
- **Engine or login unavailable?** Check CLI sign-in, `CODEX_BIN` or `DSH_BIN` and DSH credential precedence. For HTTP 429, check provider quota before retrying. Avoid increasing concurrency.
- **Landing or cleanup refused?** Inspect the receipt, worktree diff, commits and main-workspace conflicts. If landing succeeded but cleanup failed, retry cleanup only. Preview `swarm prune --dry-run`. Prune preserves orphan worktrees, missing or invalid `baseSha` records and worktrees with `HEAD` different from `baseSha`.
- **Lock timeout after a crash?** State, board and `swarm-land.lock` directory locks check ownership tokens on release and never expire by age. Confirm no `codex-dispatch.mjs` or `dsh-dispatch.mjs` process is active before manually removing a stale `.lock` directory and retrying.
- **macOS exit 71 or `status: blocked`?** Nested Seatbelt can prevent Codex startup. Inspect the receipt, then rerun from a shell where the required sandbox can start. Keep sandboxing enabled.
- **Is 1x free?** External engines have separate usage and billing. The benchmark establishes no account quota savings.

To create the symlinks manually, run these commands from the checkout root.

```sh
mkdir -p ~/.gemini/config/plugins
ln -s "$(pwd -P)/plugins/codex-worker" ~/.gemini/config/plugins/codex-worker
ln -s "$(pwd -P)/plugins/dsh-worker" ~/.gemini/config/plugins/dsh-worker
ln -s "$(pwd -P)/plugins/workers-hub" ~/.gemini/config/plugins/workers-hub
```

</details>

<details>
<summary>Full local verification commands</summary>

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
node tests/lock.verify.mjs
node tests/prune.verify.mjs
node tests/update-check.verify.mjs
node tests/verification.verify.mjs
node tests/verification-cases.verify.mjs
node tests/verification-counterexamples.verify.mjs
node tests/verification-demo.verify.mjs
```

</details>

## Contributing and license

[Contributions](CONTRIBUTING.md) and issue reports are welcome. Run the checks above before submitting changes. Licensed under the [MIT License](LICENSE).
