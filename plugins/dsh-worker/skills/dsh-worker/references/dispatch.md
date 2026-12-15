# DSH dispatch reference

The headless CLI uses tier and effort patches. An authorized `single --patch <file>` follows presets. Verify local provider support. Swarm does not accept custom patches or inherit single patches. The sidebar model preference applies only with matching OpenCode Go authentication. Check the effective notice before reporting model choices.

## Single task

Run in the target directory. The example assumes authorized writes. For inspection use `--mode read-only`. Request a receipt for implementation. Plain single answers remain supported. A matching conversation and directory alone do not establish task continuity.

```bash
node ~/.gemini/config/plugins/dsh-worker/bin/dsh-dispatch.mjs single --cwd "$(pwd -P)" --mode workspace-write --tier flash --effort high - <<'ORDER'
Goal: ...
Scope: ...
Known facts: ...
Acceptance: ...
Report with a structured receipt.
ORDER
```

## Parallel work

Reserve `swarm run --auto-kill` for one-shot read-only work without expected follow-up. Use `init` and `add` for persistent tasks or isolated writes. For authorized cross-engine work, pass the same absolute path outside the repository with `--board "$SHARED_BOARD"` to both initializations. Keep credentials and private material out of tasks and boards. A Git `share` worktree starts at HEAD without main-workspace uncommitted edits.

```bash
DSH=(node ~/.gemini/config/plugins/dsh-worker/bin/dsh-dispatch.mjs swarm)
SWARM_ID="dsh-swarm-$(date +%s)"
"${DSH[@]}" init --swarm "$SWARM_ID" --cwd "$(pwd -P)" --title "Title" --goal "Goal"
"${DSH[@]}" add --swarm "$SWARM_ID" - <<'WORKERS'
[{"name":"impl","tier":"flash","effort":"high","mode":"workspace-write","workspace":"share","brief":"Goal: ... | Scope: owned_paths=..., depends_on=..., interface_contract=... | Known facts: ... | Acceptance: ..."}]
WORKERS
"${DSH[@]}" land --swarm "$SWARM_ID" --name impl
```

Inspect the preview, receipt, ownership and main workspace. Apply only after review.

```bash
"${DSH[@]}" land --swarm "$SWARM_ID" --name impl --apply
```

Verify the integrated result before `kill`. Preview stale cleanup with `swarm prune --dry-run`. Preserve unlanded work. Do not reapply a landed patch after cleanup fails.

## Timeouts and recovery

For `swarm add`, `run` and `wake`, `--file <path>` aliases the positional input file. Choose one source only (file, stdin or supported message option).

Timeouts use integer seconds. Per-worker JSON overrides CLI flags, then environment variables, then defaults.

| Limit | JSON | Flag | Environment | Default |
| --- | --- | --- | --- | --- |
| Wall deadline | `timeout` | `--timeout` | `DSH_WORKER_TIMEOUT` | 300s |
| Idle timeout | `idleTimeout` | `--idle-timeout` | `DSH_WORKER_IDLE_TIMEOUT` | 0 (disabled) |

Recognized worker events reset only the idle timer. A quiet test may exceed an opted-in idle limit. For long background runs, the main agent should check read-only `swarm status --swarm <id>` around 10 minutes (`NotificationTimeoutSeconds: 600`). Review live `last activity` before letting a long test continue or cancelling the dispatch cleanly.

After interruption, `wake` can reclaim stale `working` state once the dispatcher PID and any recorded child PID are confirmed dead. Use `wake --fresh` for a new session. It restores the original assignment, recent coordinator updates and bounded, untrusted `priorEvidence` with receipt checks, blockers, review verdict, remaining risks, attempt, state, timeout reason and snapshot hashes when available. Empty receipts fall back to diff statistics or last activity. Verify the evidence and supply missing context or changed requirements. No transcript copy is needed.

Use `swarm kill --swarm <id> (--name <worker> | --all) [--force]` only for cleanup. Choose exactly one target selector. Even `--force` cannot kill or delete workers whose processes are live or whose liveness is uncertain. It can discard unlanded work after exit.

## Evidence

Pass `--contract <file>` to `swarm init` or `swarm run` for goal checks. Inspect read-only `swarm status`. Use `swarm verify --swarm <id> --check <id>` for declared checks. Manual checks require explicit approval and `--approve-manual --verifier <id>`. Only run trusted scripts pinned by `entrySha256`. The checker does not sandbox them.

Read `checks_not_run`, failures and blockers. For key decisions inspect source locations or `Output:` evidence directly. Report required omissions as PARTIAL, missing prerequisites as BLOCKED, and PASS only for verified required acceptance. Check `receiptOutcome`, `landEligible` and `verification` separately. For timeout or quota issues identify the cause before retrying. Escalate reasoning only for a genuine reasoning stall within the authorized engine.

## Review and rework

Allow at most one autonomous execution retry per unresolved task with new evidence or a changed approach. A completed review consumes its round even when it recommends changes. The coordinator tracks a separate default limit of two rounds per goal across tasks, waves, workers, engines and sessions. Prefer `wake` in the same swarm. Renaming a wave or creating a new `--auto-kill` swarm never renews either budget.

1. **Before R1**, prefer `single` for tightly coupled fixes. For interfaces shared across workers, assign an integration owner to run the real producer and feed its unedited output to the real consumer with unchanged defaults. Record commands and observed results. Resolve failures before review or report the missing prerequisite. An independent review cannot replace this check.
2. **R1** is an open review of the agreed scope. For a blocking P1, cite the violated contract, trigger and concrete impact, with a failing reproduction or a decisive source trace. Label an unproven concern `UNVERIFIED` and identify the missing evidence. Keep nonblocking P2 findings as notes.
3. **One optional repair batch** may address confirmed blockers. Bound the sweep by defect class and affected paths, including mirrored implementations and consumers. Add regression coverage and repeat the round trip for changed interfaces. Defer unrelated findings.
4. **R2** rechecks only R1 fixes, their regression tests and affected interfaces. Stop after R2 and give the user the verdict, evidence, residual risks and decision needed. A new P0 still blocks release. It does not authorize another repair or review round.

In a structured review receipt, optionally add `review_verdict: SHIP | SHIP_WITH_NOTES | HOLD` and `remaining_risks: []`. A fully executed review can return `status: PASS` with `HOLD`. Record actual failed checks in `checks_failed` and prefix skipped required checks with `required:` in `checks_not_run`. Read the verdict before deciding whether to ship, even when the execution gate is eligible.
