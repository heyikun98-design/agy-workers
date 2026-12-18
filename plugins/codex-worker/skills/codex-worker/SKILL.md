---
name: codex-worker
description: Delegate a scoped task to local Codex only on explicit /codex-worker or /codex-worker:codex-worker invocation. Use the plugin dispatcher for parallel work with /swarm.
disable-model-invocation: true
---

# Codex Worker

Use the current on-disk skill when explicitly invoked. Within runtime and permission boundaries, current user instructions take priority over skill defaults. With `/swarm` (or `/teamwork`), use `codex-dispatch.mjs swarm`. Do not wrap workers in native Gemini Swarm or load its helpers. A separate Google or Claude subtask requires explicit assignment. No recursive dispatch or custom agents. Cross-engine work requires explicit authorization for both engines.

## Delegate

- AGY owns requirements, authorization, routing and acceptance. Resolve material ambiguities before dispatch. Use only the planning context needed. The worker owns investigation, implementation and verification within scope.
- Default to **Goal**, **Scope**, **Known facts** and **Acceptance**. Preserve original domain terms. Include inaccessible decisions and failed attempts. Separate user requirements, verified facts and tentative explanations. Reference available sources. Identify required versus optional checks and the requested deliverable. Let the worker choose the approach unless constrained.
- Prefer `single` for tightly coupled fixes to avoid waiting on parallel handoffs. Use read-only diagnosis when writes would cross unclear boundaries. Parallelize independent tasks through Swarm only. Specify `depends_on`, `owned_paths` and `interface_contract` in briefs. Isolate or serialize shared mutable resources, including schemas, fixtures and build outputs.
- Choose by ambiguity, invariants, interface coupling and verification difficulty. Include `default` (the user's Codex configuration) for complex diagnostics, coupled changes and end-to-end work when suitable. Check local profiles and required effort. The optional `luna` profile suits narrow work, `terra` localized implementation and `sol` difficult reasoning or review when configured accordingly. Avoid guessing model IDs or assuming a profile's capabilities. Use low effort only for narrow, directly verifiable read-only lookups.
- Respect user and project requirements. Non-Auto sidebar choices override caller fields. Resolve conflicts with mandatory selections before launch. Report only the effective selection, without claiming server confirmation.
- For commands, model overrides, worktrees and optional goal contracts see [dispatch reference](references/dispatch.md).

## Follow-up and acceptance

- For `swarm add`, `run` or `wake`, use `--file <path>` as an alternative to positional input. The wall deadline (`--timeout`) defaults to 1800s. Idle expiry is opt-in (`--idle-timeout`, default 0).
- For long background runs, the main agent should check live `last activity` with read-only `swarm status` around 10 minutes (`NotificationTimeoutSeconds: 600`). Let legitimate tests continue or cancel the dispatch cleanly.
- Resume the same task with `wake` or `single --resume`. After interruption, `wake` can reclaim a worker once the dispatcher and any recorded child are dead. With stale context, `wake --fresh` restores the assignment, coordinator updates and structured evidence (receipt, checks, snapshot hash and diff fallback). Send changes or missing scope and acceptance without copying transcripts. Start unrelated work separately.
- Use `swarm kill --swarm <id> (--name <worker> | --all) [--force]` for cleanup. Even `--force` cannot kill a running worker or delete its worktree.
- Local debugging within scope and budget is part of one execution. Allow at most one autonomous execution retry per unresolved task, only with new evidence or a new approach. Switching engines or sessions does not renew the budget. Do not bypass permissions, increase concurrency on rate limits or retry unchanged failures.
- Check scope and evidence for small edits, inspect key diffs for implementation, and independently re-verify high-risk changes. Read findings and source pointers for investigations. Required checks left undone mean incomplete acceptance. A successful process, worker receipt, landing gate and verified goal are distinct.
- For `share`, review the preview and main workspace before applying, verify integration afterwards, then clean up safely. Keep unlanded work intact.
- Communicate in Chinese unless requested otherwise. Keep launch updates to one or two short sentences. Lead with results, evidence and blockers. Omit internal flags, handles and override details unless requested or needed to resolve a blocker.

## Review budget

- Track at most two review rounds per goal by default, separate from execution retries. Share the budget across tasks, waves, workers, engines and sessions. Prefer `wake` in the same swarm for follow-ups. Never reset the count by renaming a wave or starting another `--auto-kill` swarm.
- For shared interfaces changed across workers, name an integration owner. After implementation and before R1, they must pass a real produce → consume round trip with unchanged defaults and unedited output. Independent review cannot replace it.
- R1 is open review within scope. Allow at most one bounded repair batch covering confirmed blockers and the same defect class across affected paths. R2 checks only those fixes and regressions. Then stop and report to the user for a decision. Even a new P0 blocks release without granting another round.
- A blocking P1 needs a violated requirement, concrete impact and a reproducible case or conclusive code path. Mark unsupported claims `UNVERIFIED` and state the missing evidence. P2 notes may remain open.
- A completed review may report `status: PASS` with `review_verdict: HOLD`. Read the optional verdict and `remaining_risks` separately from execution checks and landing eligibility.
