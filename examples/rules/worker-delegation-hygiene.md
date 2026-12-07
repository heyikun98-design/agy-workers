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
