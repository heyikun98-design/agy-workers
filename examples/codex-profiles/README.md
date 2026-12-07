# Optional Codex worker profiles

`luna`, `terra`, and `sol` are local slot names used by `/codex-worker`. Each slot can use any model that your Codex account supports at the required reasoning effort. You can use the same model in several slots.

| Slot | Default reasoning effort | Typical tasks |
| --- | --- | --- |
| `luna` | `high` | Focused fixes, targeted tests, and independent review |
| `terra` | `medium` | Routine implementation and known cross-file changes. Use `--reasoning-effort high` for complex implementation. |
| `sol` | `high` | Difficult diagnosis and complex interfaces |

1. Check `~/.codex/models_cache.json` if present for candidate model IDs. Run the signed-in `codex` CLI and use its model picker to confirm current availability and supported reasoning efforts. If an AI is setting this up and cannot confirm a model locally, ask the user which model ID is supported.
2. For each desired slot, use the matching example to prepare `~/.codex/<slot>.config.toml`, or save it under `$CODEX_HOME` if set. Replace `replace-with-supported-model` with the confirmed model ID before saving. If a profile already exists, update its relevant settings in place.
3. Leave a slot's profile file absent to let the dispatcher fall back automatically to the default Codex configuration when that slot is requested.

See the [Codex worker skill](../../plugins/codex-worker/skills/codex-worker/SKILL.md) for dispatch guidance and reasoning effort overrides.
