# AI setup and acceptance

Follow these steps on the machine that will run Antigravity and its workers. Run repository commands from the `agy-workers` checkout. If it is missing, clone it using the [Quick Start](../README.md#quick-start-in-5-minutes). Keep the user's existing configuration and report any step that needs their sign-in or UI access.

## Step 1. Check the local environment

```sh
node --version
git --version
uname -s
command -v "${CODEX_BIN:-codex}"
command -v "${DSH_BIN:-dsh}"
```

Require Node.js 20+ and Git. Record which worker CLIs are available and set up at least one. On macOS, use the following probe to check Seatbelt in the shell that will run the workers.

```sh
/usr/bin/sandbox-exec -p '(version 1)(allow default)' /usr/bin/true
```

If Seatbelt fails or a worker exits with code 71, retry from a shell where the required sandbox can start. Keep the worker sandbox enabled.

## Step 2. Install the three plugins and recommended rules

```sh
bash scripts/install.sh --with-rules --dry-run
bash scripts/install.sh --with-rules
```

The installer links both engine plugins (`codex-worker` and `dsh-worker`) and the optional panel (`workers-hub`) into `~/.gemini/config/plugins` by default. With `--with-rules`, it also links the following templates into `~/.gemini/config/rules`.

- [`worker-swarm-routing.md`](../examples/rules/worker-swarm-routing.md) routes explicit worker swarms to the local dispatchers.
- [`no-custom-agents.md`](../examples/rules/no-custom-agents.md) keeps custom agent definitions out of the workflow.
- [`worker-delegation-hygiene.md`](../examples/rules/worker-delegation-hygiene.md) covers delegation and acceptance evidence.

Keep the checkout in place for symlinks, or add `--copy` to install copies. The installer refuses to overwrite conflicts. If it reports one, identify the conflicting path and let the user decide how to reconcile their rule or plugin before retrying.

## Step 3. Configure worker authentication and optional profiles

**Codex.** Check sign-in with `codex login status` using the configured `CODEX_BIN` if set. If needed, have the user complete local sign-in. Before writing any profile, use the local Codex model picker to confirm the signed-in account's available models and supported reasoning efforts. If present, `~/.codex/models_cache.json` (under `$CODEX_HOME` if set) can supply candidate model IDs. If you cannot confirm access, ask the user to verify the model in Codex or use the default configuration.

`luna`, `terra`, and `sol` are slots for focused work, medium implementations, and complex work, respectively. The `model` values in `examples/codex-profiles/{luna,terra,sol}.config.toml` are placeholders. For each slot you configure, use a verified model and place the corresponding file in `$CODEX_HOME` (default `~/.codex/`). Preserve existing profiles. Omit optional profiles to use the default Codex configuration. See the [profile guide](../examples/codex-profiles/README.md).

**DSH.** Choose one of these options for the worker environment. Have the user enter credentials privately. Never print keys or include them in chat, logs, receipts or commits.

- **Desktop** uses the local Desktop sign-in by default.
- **DeepSeek API Key** uses `DEEPSEEK_API_KEY` and optionally `DEEPSEEK_BASE_URL`. A saved API profile uses `"mode": "api"` and `apiKey`.
- **OpenCode Go** uses `OPENCODE_API_KEY` or a saved API profile with `"provider": "opencode-go"` and `apiKey`. Only this provider applies a saved DSH sidebar model selection. Respect the profile's `allowedModels` if configured.

Precedence is `DEEPSEEK_API_KEY`, then `OPENCODE_API_KEY`, then the active profile in `$DSH_HOME/worker-auth.json` (default `~/.dsh/worker-auth.json`). The file also supports a single top-level configuration. To return to Desktop, unset both environment keys and select the `desktop` profile or set `"mode": "desktop"` in a single configuration.

## Step 4. Enable the requested engines and optional Workers Hub

In **Antigravity → Customizations → Installed**, enable `codex-worker` for Codex CLI and `dsh-worker` for DeepSeek Harness. Enable at least one engine plugin and every engine in scope. For the unified dashboard, also enable `workers-hub` and open **Workers Hub**. Ask the user to complete any UI steps you cannot perform.

Confirm the requested entries under `plugins["<plugin-name>"].enabled` in `~/.gemini/config/config.json` (or `AGY_CONFIG_FILE` if set). Report only those booleans. The static doctor checks the two engine flags and warns if the Hub installation is missing. Verify Hub activation separately.

## Step 5. Run static checks and live smoke tests

```sh
bash scripts/doctor.sh
bash scripts/doctor.sh --smoke
```

The static check covers Node.js, Git, macOS Seatbelt where applicable, installed plugins, engine enablement, recommended rules, and CLI discovery. Review its warnings even if it exits successfully. The smoke test makes a real read-only call for each selected engine and checks that authentication and sandbox startup work and that the worker returns a passing YAML receipt. `--engine auto` uses available engines. Use `--engine codex` or `--engine dsh` to target one engine, or `--engine all` to select both. Choose the requested coverage before running the smoke test. Record each engine actually exercised.

## Step 6. Verify routing and report acceptance

- Confirm installation of `codex-worker`, `dsh-worker`, `workers-hub` and the recommended rules. Record which engine plugins are enabled (at least the ones requested) and the static and live results for each requested engine. If the optional Hub was requested, check that its panel opens for the current conversation.
- Test each requested route in an Antigravity conversation on this checkout. For Codex, send `/swarm /codex-worker Use two read-only workers. Have one check that README.md exists and the other check that CHANGELOG.md exists. Return structured YAML receipts.` For DSH, replace `/codex-worker` with `/dsh-worker`.
- Inspect the trace for `codex-dispatch.mjs swarm` or `dsh-dispatch.mjs swarm` as appropriate, with zero native `swarm` calls or native Swarm helpers. A CLI smoke pass covers only the dispatcher. If UI or trace access is missing, record the unverified route under `checks_not_run`.
- When validating the checkout itself, run `node tests/verify.mjs` and `node tests/scripts.verify.mjs`.
- Report observed passes, attempted failures and omissions separately. Prefix each skipped check with `required:` or `optional:` and give a reason. Use `PASS` only with evidence for every required check, `PARTIAL` for incomplete acceptance and `BLOCKED` for a missing prerequisite. Replace the example below with actual observations.

```yaml
status: PARTIAL
changed_files: []
scope_compliance: PASS
checks_passed: ["Static doctor passed", "Codex smoke returned PASS"]
checks_failed: []
checks_not_run: ["required: Codex routing trace unavailable", "optional: Hub UI unavailable"]
blockers: []
```
