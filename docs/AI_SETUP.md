# AI setup and acceptance

Follow these steps on the machine that will run Antigravity and its workers. Run repository commands from the `agy-workers` checkout. If it is missing, clone it using the [Quick Start](../README.md#5-minute-quick-start). Keep the user's existing configuration and report any step that needs their sign-in or UI access.

## Step 1. Check the local environment

```sh
node --version
git --version
uname -s
command -v "${CODEX_BIN:-codex}"
command -v "${DSH_BIN:-dsh}"
```

Require Node.js 20+ and Git. Record which worker CLIs are available and set up at least one. On macOS, probe Seatbelt from the shell that will run the workers:

```sh
/usr/bin/sandbox-exec -p '(version 1)(allow default)' /usr/bin/true
```

If Seatbelt fails or a worker exits with code 71, retry from a shell where the required sandbox can start. Keep the worker sandbox enabled.

## Step 2. Install both plugins and the recommended rules

```sh
bash scripts/install.sh --with-rules --dry-run
bash scripts/install.sh --with-rules
```

The default install symlinks plugins into `~/.gemini/config/plugins` and, with `--with-rules`, these templates into `~/.gemini/config/rules`:

- [`worker-swarm-routing.md`](../examples/rules/worker-swarm-routing.md) routes explicit worker swarms to the local dispatchers.
- [`no-custom-agents.md`](../examples/rules/no-custom-agents.md) keeps custom agent definitions out of the workflow.
- [`worker-delegation-hygiene.md`](../examples/rules/worker-delegation-hygiene.md) covers delegation and acceptance evidence.

Keep the checkout in place for symlinks, or add `--copy` to install copies. The installer refuses to overwrite conflicts. If it reports one, identify the conflicting path and let the user decide how to reconcile their rule or plugin before retrying.

## Step 3. Configure worker authentication and optional profiles

**Codex.** Check sign-in with `codex login status` using the configured `CODEX_BIN` if set. If needed, have the user complete local sign-in. Before writing any profile, use the local Codex model picker to confirm the signed-in account's available models and supported reasoning efforts. If present, `~/.codex/models_cache.json` (under `$CODEX_HOME` if set) can supply candidate model IDs. If you cannot confirm access, ask the user to verify the model in Codex or use the default configuration.

`luna`, `terra`, and `sol` are slots for focused work, medium implementations, and complex work, respectively. The `model` values in `examples/codex-profiles/{luna,terra,sol}.config.toml` are placeholders. For each slot you configure, use a verified model and place the corresponding file in `$CODEX_HOME` (default `~/.codex/`). Preserve existing profiles. Omit optional profiles to use the default Codex configuration. See the [profile guide](../examples/codex-profiles/README.md).

**dsh.** Desktop is the default mode. Have the user sign in to the local Desktop account if needed. For API Key mode, have the user set `DEEPSEEK_API_KEY` in the local worker environment (optionally `DEEPSEEK_BASE_URL`) or configure `mode: api` and `apiKey` in `~/.dsh/worker-auth.json` (under `$DSH_HOME` if set). The environment key takes precedence. To use Desktop again, clear the environment key and use `desktop` mode in the file if it exists. Have the user enter credentials privately. Never print keys or include them in chat, logs, receipts, or commits.

## Step 4. Enable both plugins in Antigravity

Ask the user to open **Antigravity → Customizations → Installed** and enable `codex-worker` and `dsh-worker`. Recheck `~/.gemini/config/config.json` (or `AGY_CONFIG_FILE` if set) and confirm `plugins["codex-worker"].enabled` and `plugins["dsh-worker"].enabled` are both `true`. Read only those values for reporting. The static doctor also checks them and reports warnings for missing or disabled entries.

## Step 5. Run static checks and live smoke tests

```sh
bash scripts/doctor.sh
bash scripts/doctor.sh --smoke
```

The static check covers Node.js, Git, macOS Seatbelt where applicable, installed plugins and their enabled status, recommended rules, and CLI discovery. Review its warnings even if it exits successfully. The smoke test makes a real read-only worker call and checks that authentication and sandbox startup work and that the worker returns a passing YAML receipt. `--engine auto` uses available engines. Use `--engine codex` or `--engine dsh` to target one engine, or `--engine all` to select both. Record each engine actually exercised.

## Step 6. Verify routing and report acceptance

- Confirm both plugins are enabled, the recommended rules are present, and the static and live results satisfy the requested engine coverage.
- In an Antigravity conversation opened on this checkout, send `/swarm /codex-worker Use two read-only Codex workers. Have one check that README.md exists and the other check that CHANGELOG.md exists. Return structured YAML receipts.` Inspect the tool trace. Confirm it invoked `codex-dispatch.mjs swarm` and used zero native `swarm` calls or native Swarm helpers. If UI or trace access is unavailable, record the routing check under `checks_not_run`. A CLI smoke pass only covers the dispatcher path.
- When validating the checkout itself, run `node tests/verify.mjs`, `node tests/scripts.verify.mjs`, and `node tests/contract-lint.mjs`.
- Return a short YAML receipt. Put observed successes in `checks_passed`, attempted failures in `checks_failed`, and skipped checks in `checks_not_run`. Use `PARTIAL` for incomplete acceptance and `BLOCKED` if a prerequisite prevents progress. Include a reason for each pending or failed check.

```yaml
status: PASS | PARTIAL | BLOCKED
checks_passed: []
checks_failed: []
checks_not_run: []
blockers: []
```
