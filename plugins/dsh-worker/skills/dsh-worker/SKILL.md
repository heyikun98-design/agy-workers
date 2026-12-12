---
name: dsh-worker
description: When the user explicitly invokes DSH Worker, Antigravity owns planning and acceptance closure; when combined with /swarm, overrides native Swarm and runs all workers on local DeepSeek via dsh-dispatch.mjs swarm (unless the user explicitly assigns a subtask to Google/Claude).
disable-model-invocation: true
---

# DSH Worker

## Routing & Responsibilities

Execute ONLY when the user explicitly invokes `/dsh-worker` or `/dsh-worker:dsh-worker`. When both `/dsh-worker` and `/swarm` appear, NEVER call native `swarm(...)` (including `add`/`title`/`status`), NEVER load `native_swarm`, `swarm_pane`, `swarm_monitor`, or `swarm_narrator`, and NEVER wrap DSH CLI inside a native Gemini Swarm worker; the ONLY exception is a subtask the user explicitly assigns to Google/Claude. Run parallel workers via `dsh-dispatch.mjs swarm`. Before dispatching, ALWAYS follow the latest on-disk `SKILL.md`, never a cached version from earlier turns.

AGY owns clarification, scope boundaries, routing, and final acceptance; the Worker owns search, Git status, root-cause localization, implementation, and self-testing while preserving existing changes. ALWAYS communicate with the user and write user-facing summaries in Chinese (keep code, commands, paths, and YAML receipt keys as-is). When launching background workers, reply in 1–2 short, natural Chinese sentences covering only the work started (and the clean effective model/effort when useful, e.g. `deepseek-v4.1-flash / high`). NEVER expose internal plumbing in user replies: omit swarm IDs, raw `@handle` lists (unless blocked or asked), `worker-prefs.json` or override mechanics, raw CLI flags, and verbose safety boilerplate. On completion, lead with the conclusion, verified changes/checks, and blockers — skip process narration. When requirements are clear, default to zero pre-reads and dispatch directly; batch any necessary planning reads into a single parallel round. A task order MUST contain ONLY Goal, Scope, Known Facts, and Acceptance — do NOT re-inject project rules, source code, or unrelated history. Preserve original-language domain terms/requirements inside the task order instead of forcing translation. Workers close the loop autonomously and hand back ONLY when blocked on permissions, scope, or critical requirement gaps.

Prefer `wake` / `--resume` for same-task fixes and follow-up tests; start a fresh session or `wake --fresh` for a different task, stale context, or major main-repo changes. NEVER use `single --resume` (which matches only by `conversationId + cwd`) for a different task. Expand raw logs ONLY on anomalies; NEVER skip verification or lower required reasoning effort.

## Tiers & Effort

| tier | effort | Use Cases |
| --- | --- | --- |
| `flash` (default) | `low` | ONLY narrow, read-only lookups, search, or log localization with clear targets and direct verification |
| `flash` | `high` | General summaries, simple mechanical edits, routine multi-file implementation, refactors, debugging, and test fixes |
| `flash` | `max` | Complex logic, deep bugs, multi-file coupled reasoning |
| `pro` | `high` / `max` | Hard architecture, tough root-cause analysis, algorithms, or explicit block on `flash/max` |

Stay within the user-authorized engine. Active non-`auto` sidebar preferences take precedence over caller flags; otherwise explicit user selections take precedence, subject to the CLI constraints below. For active overrides, the dispatcher prints `[dsh-dispatch] <target>: <selection>` before launch, using model/effort or tier/effort. Never report overridden caller flags as the effective selection. Select a tier/effort from three observable signals: diagnostic ambiguity (candidate causes and evidence gaps), invariant/concurrency complexity (simultaneous constraints and shared state), and cross-module contract coupling (interface blast radius and coordinated dependencies). Aim to pass acceptance on the first run without claiming calibrated pass probabilities, and NEVER downgrade critical tasks to save quota. `flash/low` is strictly limited to narrow read-only tasks in the table above; do NOT default exploratory root-cause diagnosis to `low`. When acceptance criteria are unclear, clarify requirements first — NEVER escalate to a stronger model to guess.

The current `dsh` headless CLI has no direct model flag; this plugin's `tier` selects preset patches. `single --patch <file>` can append a `dsh` config patch (e.g., `config.model` for `agent-default-model` with a matching provider), which MUST be verified against the local installation and account support; custom patches are applied after preset patches. `swarm` does NOT support custom models or patches and does NOT inherit them on `wake`, so NEVER pass `--model` or JSON `model`. An active UI `model` preference applies only with OpenCode Go authentication, uses the same patch path, and is persisted on single/swarm state plus shown in the dispatcher notice and board/status lines; other authentication modes persist an empty model. Availability and resume behavior of custom models are unverified.

## Dispatch & Concurrency

Default to 1 single worker to complete localization, implementation, and verification end-to-end, including routine single-point debugging and unlocalized single-point bugs. Dispatch 1 read-only diagnostic worker first ONLY when direct writes would cross unclear scope, permission, or cross-worker interface boundaries; gather evidence within authorized read-only scope and re-evaluate. Diagnostics CANNOT substitute for missing write permissions; writes MUST still satisfy scope, permission, and interface constraints.

Scale elastically from 1 to N by phase: use multiple workers ONLY for independent read-only breadth exploration, multi-angle review, or parallel implementation with locked interfaces, clear ownership, and semantic independence. Check independence across BOTH file paths and shared mutable resources (schemas, fixtures, build artifacts, runtime state); isolate or serialize on any conflict. Combine single-worker closure, read-only diagnostics, parallel implementation, and review phases as needed — do NOT force every task through all phases. Pick the smallest useful batch and re-evaluate worker count, phase, and tier after each batch based on evidence. Justify scaling with observable gains (distinct evidence sources, independent risk dimensions, or shorter wall-clock wait for independent tasks); do NOT invent startup-overhead formulas or apply fixed ratio thresholds.

Structure each order in four sections: `Goal` (expected deliverable), `Scope` (editable paths and behaviors to preserve), `Known facts` (paths, line numbers, contracts, dependencies; write `None` if none), and `Acceptance` (commands and expected results). Default to `single` for single-task work (single file, tightly coupled multi-file, or unlocalized issues). Whenever dispatching `>=2` workers in parallel (even without an explicit `/swarm`), you MUST use `dsh-dispatch.mjs swarm` (`swarm run --auto-kill` or `init` + `add`) — NEVER launch multiple parallel `single` calls (`single` lacks `@name` handles and `board.md`, and hides the sidebar BOARD). Multi-file != multiple independent tasks: lock interfaces first for tightly coupled work. Multi-worker briefs MUST specify `depends_on`, `owned_paths` (single writer per path), and `interface_contract`; downstream workers reuse upstream paths, line numbers, and contracts.

Use `swarm run --auto-kill` for one-shot parallel read-only tasks or tasks not needing isolated writes; use `init` + `add` for persistent writes, multi-round follow-ups, or cross-verification, with `share` worktrees for writers. `share` checks out from `HEAD` and excludes uncommitted main-repo changes. Run in the target directory, adjusting tier, effort, and mode to fit the order:

```bash
node ~/.gemini/config/plugins/dsh-worker/bin/dsh-dispatch.mjs single --cwd "$(pwd -P)" --mode workspace-write --tier flash --effort high - <<'ORDER'
Goal: ...
Scope: ...
Known facts: ...
Acceptance: ...
Report with a structured receipt.
ORDER
DSH=(node ~/.gemini/config/plugins/dsh-worker/bin/dsh-dispatch.mjs swarm)
SWARM_ID="dsh-swarm-$(date +%s)"
"${DSH[@]}" init --swarm "$SWARM_ID" --cwd "$(pwd -P)" --title "Title" --goal "Goal" --board "$SHARED_BOARD"
"${DSH[@]}" add --swarm "$SWARM_ID" - <<'WORKERS'
[{"name":"impl","tier":"flash","effort":"high","mode":"workspace-write","workspace":"share","brief":"Goal: ...; Scope: ...; Known facts: ...; Acceptance: ..."}]
WORKERS
"${DSH[@]}" land --swarm "$SWARM_ID" --name impl
"${DSH[@]}" land --swarm "$SWARM_ID" --name impl --apply --kill
```

Enable cross-engine collaboration ONLY when the user has explicitly authorized both engines; authorization does not require typing both commands literally, but suggestions in rules alone do NOT constitute switch authorization. Implementation + cold review is an optional pairing, never mandatory, and makes no untested cross-engine ranking claims. `--board` above is for cross-engine collaboration, with both sides passing `init --board "$SHARED_BOARD"` pointing to the same absolute path outside the repo; omit it for single-engine runs. Shared skills may be referenced in an order via `Skill: $<skill-name>`, but NEVER recursively invoke `/codex-worker`, `/dsh-worker`, or `/swarm` dispatchers.

## Optional goal verification

Pass `--contract <file>` to `swarm init` or `swarm run` to enable goal checks; omit it to preserve existing workflows. `swarm status` is read-only. Run `swarm verify --swarm <id> --check <id>` for a declared check; for a manual check add `--approve-manual --verifier <id>`. Local scripts require a contract-pinned `entrySha256` and must be trusted; the checker is not a script sandbox. Verification in a `share` worktree does not replace main-workspace integration verification after `land --apply`. Keep `receiptOutcome` (worker report), `landEligible` (landing gate), and `verification` (goal evidence) separate; inspect `checks_not_run` in compact receipts.

## Receipts & Acceptance

Keep the structured receipt `<=15` lines; routine tasks return ONLY the compact receipt, separating receipt from raw evidence. When backing key decisions, cite raw file paths/line numbers or full output pointers (`Output: <path>`); downstream consumers read originals directly instead of relying on Coordinator summaries. NEVER mark unexecuted checks as passed:

```yaml
status: PASS | PARTIAL | BLOCKED
changed_files: []
scope_compliance: PASS | FAIL | N/A
checks_executed: []
checks_passed: []
checks_failed: []
checks_not_run: []
remaining_risks: []
blockers: []
```

Strictly separate `checks_passed` and `checks_not_run`; for `PARTIAL`/`BLOCKED`, state blockers and next steps. Acceptance tiers: L0 (mechanical, docs, small edits) checks scope and test summary; L1 (routine implementation) checks key diffs, scope, and verification evidence; L2 (architecture, concurrency, high risk) requires independent re-verification or read-only review; use heterogeneous review ONLY when the user has authorized both engines.

Land `share` writes strictly in order: sub-workspace review (`land` preview or read-only pre-check) -> main-repo status check -> `land --apply` (optionally `--kill`) -> main-repo integration verification -> safe cleanup. On failure, attach raw evidence and recover by blocker type:

- Missing requirements or acceptance criteria: complete the order; clarify with the user if needed.
- Environment, permissions, or nested sandbox: fix within authorized scope; hand back for authorization if permissions are missing — NEVER escalate tiers to bypass permission gaps.
- 429 or quota limits: stop increasing concurrency and handle rate/quota limits per service state.
- Timeout: distinguish stall vs. oversized scope before retrying or splitting scope.
- Consider escalating within the authorized engine ONLY when requirements are clear and there is an explicit reasoning stall; user-specified tiers still take precedence.

Allow at most 1 autonomous retry per task, preferring `wake` / `--resume`; if still blocked, hand back with evidence and next steps. Switching engines or opening a new session MUST NOT reset the retry cap.
