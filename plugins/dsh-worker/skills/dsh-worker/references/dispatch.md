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

Use `swarm run --auto-kill` for one-shot read-only work. Use `init` and `add` for persistent tasks or isolated writes. For authorized cross-engine work, pass the same absolute path outside the repository with `--board "$SHARED_BOARD"` to both initializations. Keep credentials and private material out of tasks and boards. A Git `share` worktree starts at HEAD without main-workspace uncommitted edits.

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

## Evidence

Pass `--contract <file>` to `swarm init` or `swarm run` for goal checks. Inspect read-only `swarm status`. Use `swarm verify --swarm <id> --check <id>` for declared checks. Manual checks require explicit approval and `--approve-manual --verifier <id>`. Only run trusted scripts pinned by `entrySha256`. The checker does not sandbox them.

Read `checks_not_run`, failures and blockers. For key decisions inspect source locations or `Output:` evidence directly. Report required omissions as PARTIAL, missing prerequisites as BLOCKED, and PASS only for verified required acceptance. Check `receiptOutcome`, `landEligible` and `verification` separately. For timeout or quota issues identify the cause before retrying. Escalate reasoning only for a genuine reasoning stall within the authorized engine.
