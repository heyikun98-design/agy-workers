# Changelog

Notable changes to agy-workers are recorded here.

## [Unreleased]

## [0.3.0] - 2026-12-18

- Antigravity restored `/swarm` for message-board Swarms. Worker skills, sidecar command buttons, setup and design docs, benchmarks, and installer and doctor checks now use `/swarm` again. Routing rules still intercept both `/swarm` and `/teamwork` when paired with a worker command.
- Separate optional `review_verdict` and `remaining_risks` from execution status and landing eligibility in both workers. Surface them in compact results, batch summaries and fresh-session handoffs (`dba0b7e`).
- Give coordinators a default two-round review budget per goal, separate from execution retries. Require a real round trip for shared interfaces before R1, allow one bounded repair batch, then stop after a focused R2 (`dba0b7e`).
- Rework the English and Chinese READMEs and architecture diagram around evidence, safe landing, Workers Hub and optional goal verification. Update the AI setup guide for all three plugins, OpenCode Go and required versus optional skipped checks.
- Fix `sidecar_sdk` loading for symlinked installs of `codex-worker`, `dsh-worker` and `workers-hub` (`da61484`). Detect the entry point with `import.meta.main` or `realpathSync`. If the package is missing, try `~/.gemini/config/node_modules/sidecar_sdk/index.mjs` then `${ANTIGRAVITY_APP_DATA_DIR:-~/.gemini/antigravity}/lib/node_modules/sidecar_sdk/index.mjs`.
- Align all three plugin manifests at stable `0.3.0`, superseding `0.3.0-beta.1`–`0.3.0-beta.5`.

## [0.3.0-beta.3] - 2026-12-14

- Validate the links and engine-specific Bash array examples in both dispatch references. Missing references and empty examples now fail the contract check.
- Separate single-task execution and reporting instructions. Default to direct answers for ordinary questions and keep structured receipts available on request. Swarm still requires a receipt.
- Keep prior evidence valid JSON within 2,048 UTF-16 code units. Reserve space for blockers, failures, required skips and output paths. Flag truncation and count omitted entries.
- Upgrade timeout and lifecycle handling across Codex and DSH: raise Codex default wall deadline to `1800s` (DSH stays `300s`), add opt-in `--idle-timeout` (default `0`, with env/JSON precedence), add POSIX process-group cleanup (`SIGTERM` + 5s grace + `SIGKILL`), and handle dispatcher `SIGINT`/`SIGTERM` cleanly as `interrupted`.
- Fix Codex same-session `resume` usage double-counting by tracking per-session cumulative baselines (`sessionUsage`) and preserving previous totals when an interrupted attempt produces no usage event.
- Add throttled, redacted live progress fields to `swarm.json`, surface live activity and read-only `[interrupted (stale pid)]` status in `swarm status`, align Codex/DSH sidecar liveness with live PIDs and effective deadlines, and emit redacted multi-message timeout diagnostics without polluting receipt classification.
- Harden Swarm lifecycle controls: atomic `wake` admission and stale-PID recovery, `--name` XOR `--all` validation on `swarm kill` while refusing to delete active worker worktrees (even with `--force`), `--file <path>` input alias on `add`/`run`/`wake`, enhanced `wake --fresh` `priorEvidence` (attempt, timeout reason, snapshot hash, diff/activity fallback), and Codex non-interactive `exec -c approval_policy="never"` (with `--approval-policy inherit` opt-out).

## [0.3.0-beta.2] - 2026-12-14

- Include the configured Codex default profile in routing. Move command examples into plugin-local references and clarify authorization, independent tasks and the coordinator retry budget.
- Align single and Swarm execution guidance across Codex and DSH. Restore worker-specific context on fresh or sessionless wakes using the original assignment, bounded coordinator updates and previous receipt evidence. Swarm state now retains filtered task context.
- Preserve substantive findings before Swarm receipts. Normalize PASS with explicitly required skipped checks to PARTIAL and block ordinary landing. Preserve optional and untagged receipt behavior.
- Test delivered prompts, redaction, fresh and legacy recovery, and required versus optional omissions with isolated fake workers.

## [0.3.0-beta.1] - 2026-12-12

0.3.0-beta.1 is an optional Beta test release. Users who prefer stable releases can dismiss the update reminder or remain on 0.2.0 until 0.3.0 ships.

- Show `checks_not_run` counts and bounded details in compact worker and batch receipts.
- Add pure goal-evidence evaluation and an offline recording demo covering a missing check, re-verification, stale evidence, and a corrupted-frame failure.
- Add optional Swarm contracts and trusted local or explicitly approved manual verification to both CLIs, with read-only status and evidence tied to the verified subject.
- Surface goal verification in worker sidecars and the Workers Hub goal row; strengthen counterexample checks and exercise 12 evaluation cases across both engines.
- Label prerelease update reminders as optional Beta in the Workers Hub, both worker sidecars, and the `update-check` CLI, and align all three plugin manifests at `0.3.0-beta.1`.

## [0.2.0] - 2026-12-11

- Show effective model/effort pills in worker sidecars and Workers Hub; persist Codex `reasoningEffort` and inherit it on swarm wake. Apply saved DSH OpenCode Go model preferences to single/swarm only with matching authentication, clearing the effective model for other auth modes.
- Emit concise one-line `[codex-dispatch]` / `[dsh-dispatch]` sidebar override notices on stderr without global PreInvocation preference hooks; tighten both worker skills’ user-reply hygiene.
- Remove unused dispatch, Codex sidecar, and token-collector helpers; shorten bilingual model-selection guidance and remove redundant standalone contract lint from full verification instructions.

- Add an optional, 24h-cached version update reminder to the Workers Hub, Codex Worker, and DSH Worker sidecars (a quiet, dismissible top banner with a copyable update command and release/changelog link) and to `scripts/doctor.sh` (`--no-update-check`), backed by three byte-identical plugin-local `lib/update-check.mjs` modules; align `plugins/workers-hub/plugin.json` to `0.2.0`.
- Keep update reminders quiet when offline, when the local version is at least the remote version, on local Git checkouts ahead of upstream, and when opted out via `AGY_WORKERS_NO_UPDATE_CHECK=1`, `~/.config/agy-workers/no-update-check`, or `git config agy-workers.updateCheck false`.

- Add Workers Hub, a unified Antigravity panel matching Codex Worker and DSH Worker UI with fused quota/stats, collapsible dual-engine model controls, unified Coordinator → Workers SVG flow, and deduplicated shared board. Include it in installation and uninstall, with an optional doctor check.

- Harden `swarm prune` fail-closed in both `codex-worker` and `dsh-worker`: refuse and preserve orphan worktrees, records with missing or invalid `baseSha`, and worktrees whose `HEAD` differs from `baseSha`, matching worktree paths via `path.resolve()`.
- Replace age-based directory-lock stealing with a plugin-local fail-closed `lib/dir-lock.mjs`, byte-identical across `codex-worker` and `dsh-worker`, using `Atomics.wait`, per-owner tokens, `dev`/`ino` checks, and token-verified release; crashed locks now require explicit manual recovery instead of automatic age eviction.
- Validate persisted DSH model preferences on both `readPrefs` and `writePrefs`, keep Codex quota `resetDelay` as strings with a separate `stale` indicator, resolve the built-in `tools/token-monitor` default suite relative to the module while preserving caller-cwd resolution for explicit `--suite` paths, and keep `tests/verify.mjs` HTML fixtures module-relative.
- Decompose `handleSwarm` and share add/wake completion finalization inside both `codex-dispatch.mjs` and `dsh-dispatch.mjs`, backed by new add/wake contract tests, `--copy` isolated-HOME runtime smoke, prune safety tests, and multi-process directory-lock concurrency tests.

- Phase 1: make swarm staffing elastic from 1 to N, defaulting to one closed-loop worker and adding a read-only diagnostic checkpoint only when direct writes would cross unclear scope, authority, or cross-worker interface boundaries; judge independence by shared mutable resources, not file paths alone.
- Phase 1: choose effort from three observable complexity signals (diagnostic ambiguity, invariant/concurrency complexity, cross-module contract coupling), clarify unclear acceptance criteria instead of guessing with a stronger model, and restrict dsh flash/low to narrow, directly verifiable read-only lookup, search, and log location.
- Phase 1: recover by blocker type (requirements, environment or permissions, quota/429, timeout, reasoning deadlock), allow at most one autonomous rework, and do not reset that cap after an engine switch or new session.
- Phase 1: enable cross-engine collaboration only with explicit user authorization, and separate compact receipt summaries from raw evidence, which downstream readers open directly by file/line reference or output path.

- Phase 2: redact credentials before both engines classify, persist, print, or post output, using syntax-neutral `REDACTED` markers that preserve YAML, JSON, and code fences.
- Phase 2: persist each completed swarm worker output with exclusive creation at `<swarmDir>/outputs/<name>-<executionId>-a<n>.md`, so same-name re-add and wake cannot overwrite earlier results; report `outputError` instead of returning a false path.
- Phase 2: enforce an 8,000-character cap on whole-batch swarm stdout, fall back to a bounded compact index, and write `<swarmDir>/outputs/batch-<id>.md` when the index still exceeds the cap.
- Phase 2: keep board completion posts compact with a one-line status headline and a plain `Output:`/`Output-Error:` line, and protect both sidecar summaries from letting multi-line receipt content displace that headline.
- Phase 2: align the read-only file-state fields `state`, `executionId`, `runAttempt`, `receiptOutcome`, `landEligible`, `outputPath`, `updatedAt`, and `usage` across both engines for external visualization.

- Upgrade both `codex-worker` and `dsh-worker` sidecars with Swarm-style delegation flow, live activity cards, board agent filtering, and collapsible model controls.
- Add explicit Codex model selection (`--model` / JSON `model`, wake/resume inheritance) and a cached-model selector in the Codex sidecar with persisted overrides; document `dsh` model-selection limitations.
- Add a bilingual AI setup entry point, an acceptance playbook, and reusable rules and Codex profile guidance.
- Add `--with-rules` to installation and uninstall, and extend `doctor.sh` with plugin enablement, rule checks, and live read-only `--smoke` verification.
- Align both plugin manifests at version 0.2.0.
- Guard the nested macOS Seatbelt boundary with preflight and report blocked workers correctly.
- Classify 429 responses in reports and publish preliminary benchmark results with limitations and reproduction commands.
- Add a demo walkthrough and an informational macOS sandbox diagnostic.

- Add installation, uninstall, and environment diagnostic scripts with safe plugin target handling.
- Add GitHub issue and pull request templates plus contributor guidance.

## [0.1.4] - 2026-12-04

- Align `land --apply` and `kill` behavior across both workers.
- Improve lock safety and preserve complete output when applying output caps.

## [0.1.3] - 2026-12-04

- Add Swarm `--auto-kill`, reasoning effort overrides, and token breakdowns to both workers.

## [0.1.2] - 2026-12-04

- Add dsh Desktop and API Key authentication modes, estimated CNY cost, and an API balance indicator.

## [0.1.1] - 2026-12-03

- Isolate Sidecar conversations and prevent ghost tasks in both workers.

## [0.1.0] - 2026-12-03

- Initial release of Codex and dsh workers, including native-style Swarms and Sidecar panels.
