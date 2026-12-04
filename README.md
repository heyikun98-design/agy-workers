[English](README.md) | [简体中文](README.zh-CN.md)

# agy-workers

Lightweight Antigravity plugins for delegating tasks to the local Codex CLI and DeepSeek Harness (`dsh`). Use single-shot workers or native-style Swarms with a shared board, isolated Git worktrees, safe land and kill receipts, and minimalist Sidecar panels. No custom agents are used, preserving the standard 1x quota.

## Use

- **Single-shot:** `/codex-worker` or `/dsh-worker`, followed by a task in natural language.
- **Multi-agent Swarm:** `/swarm /codex-worker` or `/swarm /dsh-worker`, followed by a task. Workers run in parallel, share `board.md`, and use independent worktrees for writing.

## Install

Clone and symlink both plugins into Antigravity's plugin directory:

```sh
git clone https://github.com/heyikun98-design/agy-workers.git agy-workers && mkdir -p ~/.gemini/config/plugins && ln -s "$(pwd -P)/agy-workers/plugins/codex-worker" ~/.gemini/config/plugins/codex-worker && ln -s "$(pwd -P)/agy-workers/plugins/dsh-worker" ~/.gemini/config/plugins/dsh-worker
```

Keep the clone in place for the symlinks to work. Enable the plugins in Antigravity **Customizations → Installed**. Alternatively, copy each plugin directory to the same destination. Existing destination directories must be handled before installing.

## Requirements and configuration

- Node.js 20 or later and Git.
- Codex CLI, installed and logged in. Optionally copy the desired `examples/codex-profiles/*.config.toml` files to `~/.codex/` (or `$CODEX_HOME/`). Missing profile files fall back to the default Codex configuration.
- DeepSeek Harness (`dsh`), authenticated through its desktop app or `DEEPSEEK_API_KEY`.
- Set `CODEX_BIN` or `DSH_BIN` to an executable path to override discovery.

- dsh-worker defaults to Desktop authentication.
- Set `DEEPSEEK_API_KEY` to use API Key mode (optional `DEEPSEEK_BASE_URL`).
- Alternatively, put `{"mode":"api","apiKey":"YOUR_API_KEY"}` in `~/.dsh/worker-auth.json`.
- Set its `mode` to `desktop` to switch back; the environment key takes precedence.
- API Key mode displays the available API balance in the sidecar.

## How it works

- Zero custom agents and `disable-model-invocation: true` keep invocation explicit and preserve the standard 1x quota.
- Snapshots use a temporary `GIT_INDEX_FILE`, leaving the user's Git index untouched.
- `land` exports first and applies only with `--apply`; receipts and default `kill` checks protect unlanded work. `--force` discards that protection.
- Both engines can share an absolute `board.md` path through `--board`.
- Native Sidecar panels keep status visible in a minimal, frameless interface.

## Environment and privacy

Testing has primarily been on macOS. Creating a worktree performs a checkout and can run Git checkout hooks. Task output, board messages, patches and worktree contents can contain sensitive information. When output is truncated, the full text is saved under the system temporary directory in `codex-worker-logs/` or `dsh-worker-logs/`; remove these directories when no longer needed.

Swarm state and boards default to `~/.codex/swarms/` and `~/.dsh/swarms/` (or the corresponding configured home). Land or deliberately discard work and use `kill` before removing obsolete swarm directories; review shared boards stored elsewhere separately. The skills describe `prune --dry-run` for previewing stale worktree cleanup.

Run the repository checks with:

```sh
node tests/verify.mjs
```

[MIT License](LICENSE)
