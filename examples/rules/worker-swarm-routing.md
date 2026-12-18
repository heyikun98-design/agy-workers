---
trigger: always_on
description: Route worker-backed swarms through the Codex or DSH dispatcher.
---

# Worker swarm routing

- Use native swarm only for `/swarm` requests that invoke neither `/codex-worker` nor `/dsh-worker` (and never route `/swarm` or `/teamwork` requests that include either worker skill to native Gemini Swarm). In a mixed request, the sole exception is a specific subtask the user explicitly assigns to Google or Claude.
- For every other subtask in a mixed request, never call the native Gemini `swarm` tool, including `add`, `title`, and `status`, and never load `native_swarm`, `swarm_pane`, `swarm_monitor`, or `swarm_narrator`. Never launch Codex or DSH through a native Gemini Swarm worker.
- Before every dispatch, read the current `SKILL.md` from disk for each invoked worker skill. In a default installation these are `~/.gemini/config/plugins/codex-worker/skills/codex-worker/SKILL.md` and `~/.gemini/config/plugins/dsh-worker/skills/dsh-worker/SKILL.md`. Use the actual installation path when it differs. Re-read the file even if it appeared earlier in the conversation.
- Run parallel Codex subtasks only through `codex-dispatch.mjs swarm` and parallel DSH subtasks only through `dsh-dispatch.mjs swarm`. When coordinating across engines, pass `--board <shared-abs-path>` to both dispatchers at `swarm init`, using the same absolute path outside the repository.
