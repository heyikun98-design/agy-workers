---
name: dsh-worker
description: Delegate a scoped task to local DSH only on explicit /dsh-worker or /dsh-worker:dsh-worker invocation. Use the plugin dispatcher for parallel work with /swarm.
disable-model-invocation: true
---

# DSH Worker

Use the current on-disk skill when explicitly invoked. Within runtime and permission boundaries, current user instructions take priority over skill defaults. With `/swarm`, use `dsh-dispatch.mjs swarm`. Do not wrap workers in native Gemini Swarm or load its helpers. A separate Google or Claude subtask requires explicit assignment. No recursive dispatch or custom agents. Cross-engine work requires explicit authorization for both engines.

## Delegate

- AGY owns requirements, authorization, routing and acceptance. Resolve material ambiguities before dispatch. Use only the planning context needed. The worker owns investigation, implementation and verification within scope.
- Default to **Goal**, **Scope**, **Known facts** and **Acceptance**. Preserve original domain terms. Include inaccessible decisions and failed attempts. Separate user requirements, verified facts and tentative explanations. Reference available sources. Identify required versus optional checks and the requested deliverable. Let the worker choose the approach unless constrained.
- Start with one `single` worker for coupled work. Use read-only diagnosis when writes would cross unclear boundaries. Parallelize independent tasks through Swarm only. Specify `depends_on`, `owned_paths` and `interface_contract` in briefs. Isolate or serialize shared mutable resources, including schemas, fixtures and build outputs.
- Choose by ambiguity, invariants, interface coupling and verification difficulty. Use `flash/low` only for narrow, directly verifiable read-only lookups. Use `flash/high` for routine implementation and debugging, `flash/max` for coupled reasoning, and `pro/high` or `pro/max` for complex diagnostics or architecture. DSH uses tier patches. Do not pass `--model` or a JSON model to Swarm.
- Respect user and project requirements. Non-Auto sidebar choices override caller fields. Resolve conflicts with mandatory selections before launch. Report only the effective selection, without claiming server confirmation.
- For commands, model overrides, worktrees and optional goal contracts see [dispatch reference](references/dispatch.md).

## Follow-up and acceptance

- Resume the same task with `wake` or `single --resume`. With stale context, use `wake --fresh` and restate current scope, decisions and acceptance changes. Start unrelated work separately.
- Local debugging within scope and budget is part of one execution. Allow one autonomous re-dispatch per unresolved task only with new evidence or a new approach. Switching engines or sessions does not renew the budget. Do not bypass permissions, increase concurrency on rate limits or retry unchanged failures.
- Check scope and evidence for small edits, inspect key diffs for implementation, and independently re-verify high-risk changes. Read findings and source pointers for investigations. Required checks left undone mean incomplete acceptance. A successful process, worker receipt, landing gate and verified goal are distinct.
- For `share`, review the preview and main workspace before applying, verify integration afterwards, then clean up safely. Keep unlanded work intact.
- Communicate in Chinese unless requested otherwise. Keep launch updates to one or two short sentences. Lead with results, evidence and blockers. Omit internal flags, handles and override details unless requested or needed to resolve a blocker.
