---
trigger: always_on
description: Use built-in Gemini agents to stay on the standard 1x quota path.
---

# Standard 1x quota

- Never create custom agent definitions under `.agents/agents/`, `.agent/agents/`, `_agents/agents/`, `~/.gemini/config/agents/`, or `plugins/*/agents/`.
- Use rules for persistent instructions and skills for reusable workflows. Run them with the default or built-in agent.
- Never pass `--agent` in an `agy` command you run or generate.
- After installing a plugin or migrating configuration, inspect the affected directories for new `agents/` definitions and run `agy agents` when available. Report any introduced definitions and use rules or skills for their instructions. Leave custom agents inactive.
