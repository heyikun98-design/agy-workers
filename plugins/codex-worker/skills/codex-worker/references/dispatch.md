# Codex dispatch reference

Use `--profile default` to inherit Codex configuration. Missing optional profiles fall back to default. To require a particular model, confirm its availability and pass its full ID with `--model`. An explicit model overrides the profile model. In Swarm, JSON `model` takes precedence over the command option and `-m` means message. Use `--reasoning-effort` or JSON `reasoningEffort` for effort. Wake inherits recorded model and effort even when fresh. Matching single resumes inherit an explicit model. Re-specify required profile and effort on single resumes. Restoring Auto restores caller selection and applicable inheritance.

By default, `codex exec` and `codex exec resume` run non-interactively with `-c approval_policy="never"`. Use `--approval-policy inherit` only to preserve an external thread's saved approval policy intentionally.

## Single task

Run in the target directory. The example assumes authorized writes. For inspection use `--sandbox read-only`. Request a receipt for implementation. Plain single answers remain supported. A matching conversation and directory alone do not establish task continuity.

```bash
node ~/.gemini/config/plugins/codex-worker/bin/codex-dispatch.mjs single --profile default --sandbox workspace-write --cwd "$(pwd -P)" - <<'ORDER'
Goal: ...
Scope: ...
Known facts: ...
Acceptance: ...
Report with a structured receipt.
ORDER
```

## Parallel work

Use `swarm run --auto-kill` for one-shot read-only work. Use `init` and `add` for persistent tasks or isolated writes. For authorized cross-engine work, pass the same absolute path outside the repository with `--board "$SHARED_BOARD"` to both initializations. Keep credentials and private material out of tasks and boards. A Git `share` worktree starts at HEAD without main-workspace uncommitted edits.

```bash
CDX=(node ~/.gemini/config/plugins/codex-worker/bin/codex-dispatch.mjs swarm)
SWARM_ID="codex-swarm-$(date +%s)"
"${CDX[@]}" init --swarm "$SWARM_ID" --cwd "$(pwd -P)" --title "Title" --goal "Goal"
"${CDX[@]}" add --swarm "$SWARM_ID" - <<'WORKERS'
[{"name":"impl","profile":"default","sandbox":"workspace-write","workspace":"share","brief":"Goal: ... | Scope: owned_paths=..., depends_on=..., interface_contract=... | Known facts: ... | Acceptance: ..."}]
WORKERS
"${CDX[@]}" land --swarm "$SWARM_ID" --name impl
```

Inspect the preview, receipt, ownership and main workspace. Apply only after review.

```bash
"${CDX[@]}" land --swarm "$SWARM_ID" --name impl --apply
```

Verify the integrated result before `kill`. Preview stale cleanup with `swarm prune --dry-run`. Preserve unlanded work. Do not reapply a landed patch after cleanup fails.

## Timeouts and recovery

For `swarm add`, `run` and `wake`, `--file <path>` aliases the positional input file. Choose one source only (file, stdin or supported message option).

Timeouts use integer seconds. Per-worker JSON overrides CLI flags, then environment variables, then defaults.

| Limit | JSON | Flag | Environment | Default |
| --- | --- | --- | --- | --- |
| Wall deadline | `timeout` | `--timeout` | `CODEX_WORKER_TIMEOUT` | 1800s |
| Idle timeout | `idleTimeout` | `--idle-timeout` | `CODEX_WORKER_IDLE_TIMEOUT` | 0 (disabled) |

Recognized worker events reset only the idle timer. A quiet test may exceed an opted-in idle limit. For long background runs, the main agent should check read-only `swarm status --swarm <id>` around 10 minutes (`NotificationTimeoutSeconds: 600`). Review live `last activity` before letting a long test continue or cancelling the dispatch cleanly.

After interruption, `wake` can reclaim stale `working` state once the dispatcher PID and any recorded child PID are confirmed dead. Use `wake --fresh` for a new session. It restores the original assignment, recent coordinator updates and bounded, untrusted `priorEvidence` with receipt checks, blockers, attempt, state, timeout reason and snapshot hashes when available. Empty receipts fall back to diff statistics or last activity. Verify the evidence and supply missing context or changed requirements. No transcript copy is needed.

Use `swarm kill --swarm <id> (--name <worker> | --all) [--force]` only for cleanup. Choose exactly one target selector. Even `--force` cannot kill or delete workers whose processes are live or whose liveness is uncertain. It can discard unlanded work after exit.

## Evidence

Pass `--contract <file>` to `swarm init` or `swarm run` for goal checks. Inspect read-only `swarm status`. Use `swarm verify --swarm <id> --check <id>` for declared checks. Manual checks require explicit approval and `--approve-manual --verifier <id>`. Only run trusted scripts pinned by `entrySha256`. The checker does not sandbox them.

Read `checks_not_run`, failures and blockers. For key decisions inspect source locations or `Output:` evidence directly. Report required omissions as PARTIAL, missing prerequisites as BLOCKED, and PASS only for verified required acceptance. Check `receiptOutcome`, `landEligible` and `verification` separately. For timeout or quota issues identify the cause before retrying. Escalate reasoning only for a genuine reasoning stall within the authorized engine.
