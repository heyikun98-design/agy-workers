# Codex dispatch reference

Use `--profile default` to inherit Codex configuration. Missing optional profiles fall back to default. To require a particular model, confirm its availability and pass its full ID with `--model`. An explicit model overrides the profile model. In Swarm, JSON `model` takes precedence over the command option and `-m` means message. Use `--reasoning-effort` or JSON `reasoningEffort` for effort. Wake inherits recorded model and effort even when fresh. Matching single resumes inherit an explicit model. Re-specify required profile and effort on single resumes. Restoring Auto restores caller selection and applicable inheritance.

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

## Evidence

Pass `--contract <file>` to `swarm init` or `swarm run` for goal checks. Inspect read-only `swarm status`. Use `swarm verify --swarm <id> --check <id>` for declared checks. Manual checks require explicit approval and `--approve-manual --verifier <id>`. Only run trusted scripts pinned by `entrySha256`. The checker does not sandbox them.

Read `checks_not_run`, failures and blockers. For key decisions inspect source locations or `Output:` evidence directly. Report required omissions as PARTIAL, missing prerequisites as BLOCKED, and PASS only for verified required acceptance. Check `receiptOutcome`, `landEligible` and `verification` separately. For timeout or quota issues identify the cause before retrying. Escalate reasoning only for a genuine reasoning stall within the authorized engine.
