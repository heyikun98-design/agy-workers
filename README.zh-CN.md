[English](README.md) | [简体中文](README.zh-CN.md)

# agy-workers

轻量级 Antigravity 插件，将任务交给本地 Codex CLI 和 DeepSeek Harness（`dsh`）。支持单工和原生风格的 Swarm，提供共享留言板、独立 Git worktree、安全的 land 和 kill 回执，以及极简 Sidecar 面板。不使用自定义 agent，保留标准 1x 配额。

## 使用

- **单工：** 输入 `/codex-worker` 或 `/dsh-worker`，用自然语言描述任务。
- **多工 Swarm：** 输入 `/swarm /codex-worker` 或 `/swarm /dsh-worker`，再描述任务。子工并行执行、共享 `board.md`，写入任务使用独立 worktree。

## 安装

克隆仓库并将两套插件软链到 Antigravity 插件目录：

```sh
git clone https://github.com/heyikun98-design/agy-workers.git agy-workers && mkdir -p ~/.gemini/config/plugins && ln -s "$(pwd -P)/agy-workers/plugins/codex-worker" ~/.gemini/config/plugins/codex-worker && ln -s "$(pwd -P)/agy-workers/plugins/dsh-worker" ~/.gemini/config/plugins/dsh-worker
```

请保留克隆目录，以免软链失效。在 Antigravity 的 **Customizations → Installed** 中启用插件。也可以将两个插件目录分别复制到相同目标路径；若目标已存在，请先处理。

## 依赖与配置

- Node.js 20 或更高版本，以及 Git。
- 已安装并登录的 Codex CLI。可选地将需要的 `examples/codex-profiles/*.config.toml` 复制到 `~/.codex/`（或 `$CODEX_HOME/`）；对应文件不存在时自动使用 Codex 默认配置。
- DeepSeek Harness（`dsh`），通过桌面应用登录或使用 `DEEPSEEK_API_KEY`。
- 可通过 `CODEX_BIN` 或 `DSH_BIN` 指定可执行文件路径，覆盖自动查找。

- dsh-worker 默认使用 Desktop 认证。
- 设置 `DEEPSEEK_API_KEY` 可切换 API Key 模式（可选 `DEEPSEEK_BASE_URL`）。
- 也可在 `~/.dsh/worker-auth.json` 中填写 `{"mode":"api","apiKey":"YOUR_API_KEY"}`。
- 将文件的 `mode` 设为 `desktop` 可切回；环境变量密钥优先。
- API Key 模式会在侧栏显示可用 API 余额。

## 工程要点

- 零自定义 agent，配合 `disable-model-invocation: true`，仅在显式调用时运行，并保留标准 1x 配额。
- 快照使用临时 `GIT_INDEX_FILE`，不改动用户的 Git 暂存区。
- `land` 先导出，显式指定 `--apply` 后才应用；回执和默认 `kill` 检查保护未落地工作。`--force` 会放弃这一保护。
- 两个引擎可通过 `--board` 指向同一个绝对路径，分享 `board.md`。
- 原生 Sidecar 以极简无框面板展示状态。

## 环境与隐私

目前主要在 macOS 上测试。创建 worktree 会执行 checkout，可能触发 Git checkout hooks。任务输出、留言板、补丁和 worktree 内容可能包含敏感信息。输出被截断时，完整文本保存在系统临时目录的 `codex-worker-logs/` 或 `dsh-worker-logs/` 下；不再需要时请删除。

Swarm 状态和留言板默认保存在 `~/.codex/swarms/` 和 `~/.dsh/swarms/`（或相应的自定义 home）。删除过期 swarm 目录前，请先落地或明确放弃工作并用 `kill` 清理；另行检查保存在其他位置的共享留言板。各插件 skill 说明了如何使用 `prune --dry-run` 预览过期 worktree 清理。

运行仓库验证：

```sh
node tests/verify.mjs
```

[MIT License](LICENSE)
