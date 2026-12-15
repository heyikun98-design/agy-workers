---
trigger: always_on
description: Keep worker delegation, acceptance checks, and session state bounded.
---

# Worker delegation and verification

- The main agent owns planning, scope, and acceptance. Give the worker a concrete goal, allowed paths, known facts, and acceptance checks. For parallel writes, assign one writer per path and record each task's dependencies and interface expectations.
- Before making a third consecutive direct edit or running a third consecutive troubleshooting command, pause and propose a ready-to-run `/dsh-worker` or `/codex-worker` request. Include the working directory, task brief, and verification commands with expected results. Dispatch only when the user authorizes worker use.
- At a phase or scope change, or when the conversation gets long, refresh the project's existing state summary with the goal, completed work, verification evidence, blockers, and the next step. Suggest a fresh session when it would make the next phase easier to pick up.

| Risk | Acceptance checks |
| --- | --- |
| L0 · Mechanical, documentation, or small edits | Check the changed paths and review the verification summary. |
| L1 · Routine implementation | Review the key diffs, confirm scope, and check relevant test evidence. |
| L2 · Architecture, concurrency, or high-risk changes | Independently rerun critical checks or obtain an independent read-only review, using another engine when appropriate. |

Record executed checks that passed in `checks_passed`, executed checks that failed in `checks_failed`, and skipped or blocked checks in `checks_not_run` with a reason. Give the command and result for each check that ran.

## Review limits

- Prefer `single` for tightly coupled fixes. For cross-worker interface changes, name an integration owner. Before R1, the owner must pass a real produce → consume round trip with unedited output and unchanged defaults. Independent review cannot replace integration verification.
- Allow at most one autonomous execution retry per unresolved task with new evidence or a new approach. Separately, default to two review rounds per goal across tasks, waves, workers, engines and sessions. Prefer `wake` in the same swarm. Renaming waves or creating new `--auto-kill` swarms cannot reset the budget.
- Run an open R1 within scope, then at most one repair batch for confirmed blockers and the same defect class across affected paths. Limit R2 to the fixes and regressions. Stop after R2 and report to the user for a decision. Even a new P0 blocks release without granting more rounds.
- A blocking P1 needs a violated requirement, concrete impact and a reproduction or conclusive source trace. Mark unsupported findings `UNVERIFIED` with the missing evidence. P2 notes can remain open. A completed review may report `status: PASS` with `review_verdict: HOLD`. Read `remaining_risks` separately from execution failures.
