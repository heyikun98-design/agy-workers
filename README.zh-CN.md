[English](README.md) | [简体中文](README.zh-CN.md)

<p align="center"><img src="assets/logo.svg" width="480" alt="agy-workers"></p>

<p align="center"><strong>Delegate more. Consume less.</strong><br>多委派，少消耗。</p>
<p align="center">
<img alt="MIT 许可证" src="https://img.shields.io/badge/license-MIT-blue"> <img alt="Antigravity 插件" src="https://img.shields.io/badge/Antigravity-Plugins-654dd4"> <img alt="Codex CLI" src="https://img.shields.io/badge/worker-Codex%20CLI-167d68"> <img alt="DeepSeek Harness" src="https://img.shields.io/badge/worker-DeepSeek%20Harness-167d68"> <img alt="0 自定义 Agent / 1x 配额" src="https://img.shields.io/badge/0%20Custom%20Agents-1x%20Quota-405573">
</p>

Antigravity 负责规划和验收，本地 Codex CLI 或 DeepSeek Harness（`dsh`）Worker 负责调查、实现和测试。既可运行单个 Worker，也可通过共享留言板和独立 Git worktree 协调并行工作。不使用自定义 Agent，保留标准 1x 配额。

## 为什么选择 agy-workers？

让 Antigravity 继续负责调度，将执行工作交给适合任务的引擎。Worker 返回精简的验收证据；持久 Swarm 支持并行协作、显式落地和安全清理。Token 节省取决于具体任务，不能保证。

![架构：调度、Worker、单工或并行执行与验收](assets/architecture.svg)

## 5 分钟快速开始

### 让 AI 帮你一键配置

在本地 AI 助手中打开此仓库，粘贴下方提示词。助手可按[配置手册](docs/AI_SETUP.md)完成安装和验收。

```text
按 docs/AI_SETUP.md 在这台机器上安装并验收 agy-workers。保留我现有的设置，需要我登录或操作 Antigravity 界面时请告诉我，最后用 YAML 回执汇报结果。
```

### 手动配置

1. 安装 Node.js 20+、Git 和至少一个已认证的 Worker 引擎（见下方配置），然后克隆并安装：

   ```sh
   git clone https://github.com/heyikun98-design/agy-workers.git
   cd agy-workers
   bash scripts/install.sh
   ```

   使用 `bash scripts/install.sh --with-rules`，可将推荐的[全局规则](examples/rules/)一同安装到 `~/.gemini/config/rules`。模板涵盖 Worker Swarm 路由、自定义 Agent 规则、委派与验收。安装默认使用软链接，遇到冲突会拒绝覆盖。加 `--copy` 可改用复制，加 `--dry-run` 可预览。

   也可手动创建软链接（保留克隆目录；目标已存在时请先处理）：

   ```sh
   mkdir -p ~/.gemini/config/plugins
   ln -s "$(pwd -P)/plugins/codex-worker" ~/.gemini/config/plugins/codex-worker
   ln -s "$(pwd -P)/plugins/dsh-worker" ~/.gemini/config/plugins/dsh-worker
   ln -s "$(pwd -P)/plugins/workers-hub" ~/.gemini/config/plugins/workers-hub
   ```

2. 在 Antigravity 的 **Customizations → Installed** 中启用 Worker 插件，然后检查环境：

   ```sh
   bash scripts/doctor.sh
   bash scripts/doctor.sh --smoke
   ```

   第一条命令检查本地依赖、插件启用状态和规则。第二条命令发起真实只读 Worker 调用，检查认证、沙盒启动和 YAML 回执。可用 `--engine auto`（默认）、`--engine codex`、`--engine dsh` 或 `--engine all` 选择验收范围。

3. 在项目的 Antigravity 对话中试用以下任一指令：

   ```text
   /codex-worker 找出并修复失败的测试，运行相关检查。
   /dsh-worker 检查项目中的一个小问题，并提出经过测试的修复。
   /teamwork /codex-worker 并行独立审查 API 和测试，报告发现并附上文件位置。
   ```

在克隆目录运行 `bash scripts/uninstall.sh` 可卸载插件。使用 `bash scripts/uninstall.sh --with-rules` 可同时移除推荐规则文件。加 `--dry-run` 可预览。用户凭据和引擎数据会保留。

## Workers Hub

Workers Hub 是 Antigravity 的可选融合面板，以与 Codex Worker、DSH Worker 一致的界面格式汇总当前对话状态：集中展示 Codex 配额进度条、DSH Token/费用与余额、可折叠的双引擎模型/档位控制、统一的 Coordinator → Workers 曲线图及去重后的共享留言板。安装脚本默认包含该插件。要使用它，在 **Customizations → Installed** 中启用 **Workers Hub**，然后打开面板。

## 初步基准测试结果

在 `4f17032` 的三个场景中（每组各运行一次），新 Skill 均通过验收。两个已完成的 stream-json 场景中，AGY 未缓存输入平均比原生方案**减少 51.8%**，但其中一个场景的全系统 Token **增加 88.2%**。结果不能作为普遍性能估计，也未确立真实账号额度节省比例。本地并发污染了额度观察；即使没有本地并发，也不能保证额度归因干净。缓存写入数据不可用，历史跑次包含嵌套 Seatbelt 重试，第四个场景因 429 延后。完整结果与复现命令见[初步报告](benchmarks/PRELIMINARY_RESULTS.md)。

## 离线目标验收演示

```sh
node examples/verification/demo.mjs
```

无需配置外部模型密钥。三份自报 PASS 回执仍有缺口、仅达 2/3；补跑一次 replay 达到 3/3，替换样本使旧证据失效，破坏帧则令 replay 实测失败。这是离线样本，不代表实机延迟。

Swarm 可选目标验收以 `swarm init --contract <file>` 开始（`swarm run` 也支持）。用只读 `swarm status` 查看缺口，使用 `swarm verify --swarm <id> --check <id>` 运行声明的检查；人工检查加上 `--approve-manual --verifier <id>`。紧凑回执显示 `checks_not_run`；Workers Hub 在首屏目标行展示验收状态并可展开明细。Worker 的 `receiptOutcome`、落地的 `landEligible` 与目标的 `verification` 各自独立判定。

验收框架只读取工作区内显式声明的输入；运行本地脚本须在合同中预置 `entrySha256`。只运行可信脚本，此检查不为脚本提供沙箱。`share` worktree 的验收不能替代 `land --apply` 后主工作区的集成复验。不传 `--contract` 时，原有 `single`、`swarm` 和落地 Gate 工作流保持不变。

## Demo 演示流程

1. 在项目对话中派工：`/codex-worker 修复失败的测试并运行相关检查。` 并行任务可用 `/teamwork /codex-worker` 分配互不重叠的工作。
2. 检查结构化 YAML 回执中的状态、证据及 Worker 或 worktree 信息；先处理阻塞或失败。
3. 对写入型 Swarm，审查导出改动后再使用 `land --apply`，并检查落地回执。
4. 在集成工作区运行 `node tests/verify.mjs` 和任务相关检查。

## 方案对比

| 方案 | 主要关注点 | 实际区别 |
| --- | --- | --- |
| 原生 AGY | 内置调度与 Agent | 无需配置外部 Worker；执行与配额行为遵循原生工作流。 |
| MCP 层加速（如 agy-fast） | 更快或更高效地访问工具 | 面向工具层；范围与能力取决于具体集成。 |
| 单引擎封装 | 委派给一个外部引擎 | 引擎选择较少；Swarm 和安全能力取决于具体封装。 |
| agy-workers | 委派给 Codex 或 dsh，可选 Swarm | 提供共享留言板、隔离写入 worktree、审查和显式落地；需要配置本地引擎。 |

## 3 个典型场景

- **定点修复：** 把范围明确的 bug 和相关测试交给单个 Worker。
- **并行审查：** 用 Swarm 拆分互不依赖的只读审查，再对照发现。
- **独立实现：** 把不重叠的路径分给写入 Worker，检查导出结果、落地并运行集成检查。

## 依赖与配置

- Node.js **20 或更高版本**、Git，以及支持插件的 Antigravity。
- 安装并登录 Codex CLI。可选的 `luna`、`terra` 和 `sol` profile 放在 `~/.codex/` 或 `$CODEX_HOME/`。模板中的 `model` 值是占位示例，填写前先确认当前登录账号可以使用哪些模型。缺少对应 profile 时使用 Codex 默认配置。详见 [profile 配置指南](examples/codex-profiles/README.md)。
- Codex 派工支持 `single --profile terra --model gpt-6.2-terra`，swarm 支持 `--model` 或每个 Worker 的 JSON `model`。请使用当前 CLI 和账号支持的完整模型标识；显式模型覆盖 profile 的模型，并在 wake/resume 时继承。保存的侧栏 Model 与 Effort 选择会覆盖 single、swarm 和 wake 的调用方选择，直到恢复 Auto。重置后，wake/resume 会继承上次记录的模型，除非调用方再次指定。缓存中的模型不一定对当前账号可用。详见 [Codex Worker skill](plugins/codex-worker/skills/codex-worker/SKILL.md)。
- `dsh` headless CLI 没有直接的 `--model` 参数：`single` 接受自定义 `--patch`，swarm CLI/JSON 则拒绝 `--model` / `model`。使用 OpenCode Go 认证时，保存的侧栏模型偏好同时适用于 single 和 swarm；其他认证模式会忽略该偏好，并清空 Worker 状态中的实际模型。详见 [dsh Worker skill](plugins/dsh-worker/skills/dsh-worker/SKILL.md)。
- 安装 DeepSeek Harness（`dsh`）。dsh-worker 默认使用 Desktop 认证。设置 `DEEPSEEK_API_KEY` 可使用 API Key 模式（可选 `DEEPSEEK_BASE_URL`）；也可在 `~/.dsh/worker-auth.json` 中写入 `{"mode":"api","apiKey":"YOUR_API_KEY"}`。将文件的 `mode` 设为 `desktop` 可切回；环境变量密钥优先。API Key 模式会在 Sidecar 显示可用 API 余额。
- 设置 `CODEX_BIN` 或 `DSH_BIN` 为可执行文件路径，可覆盖自动查找。
- 派工器默认给 `codex exec` 和 `codex exec resume` 传入 `-c approval_policy="never"`，以非交互方式运行。如需保留外部会话已保存的审批策略，使用 `--approval-policy inherit`。

### 超时与恢复

超时以整数秒设置。优先级从高到低依次为单个 Worker 的 JSON 配置、命令行参数、环境变量和默认值。

| 限制 | 命令行参数 | Worker JSON | Codex（默认值） | DSH（默认值） |
| --- | --- | --- | --- | --- |
| 总时限 | `--timeout` | `timeout` | `CODEX_WORKER_TIMEOUT`（1800 秒） | `DSH_WORKER_TIMEOUT`（300 秒） |
| 空闲时限 | `--idle-timeout` | `idleTimeout` | `CODEX_WORKER_IDLE_TIMEOUT`（0，关闭） | `DSH_WORKER_IDLE_TIMEOUT`（0，关闭） |

- 无人值守时可按需启用空闲超时。派工器识别到 Worker 事件时只重置空闲计时器。长时间没有输出的测试也可能触发空闲超时。
- 长任务运行约 10 分钟时，协调者应通过只读的 `swarm status --swarm <id>` 查看实时更新的 `last activity`。该命令会将 PID 已失效的 Worker 标为 `interrupted (stale pid)`。任务中断后，只有确认派工进程和已记录的子进程均已退出，`wake` 才能接管仍标为 `working` 的 Worker。
- 超时后，派工器会尽力清理本地进程组。通过 SSH 执行命令时，仍需在远端设置超时或进程监管。
- `swarm add`、`run` 和 `wake` 可用 `--file <path>` 代替位置参数指定输入文件。每次只选一种输入来源。

## Worker 上下文与验收

- Codex 在没有显式模型和侧栏覆盖时，使用 `single --profile default` 继承本机配置。结合实际能力、诊断难度、模块耦合与验证要求选择模型。派工前解决固定选项冲突。
- 两个引擎共用执行、范围与证据要求。任务单可补充已确认的决策、失败尝试和待验证的推测，并区分必需检查与可选检查。单任务分开呈现任务正文、执行要求和汇报要求。普通问答直接作答，需要机器解析时请明确要求结构化回执。Swarm 的分析和审查任务先提供发现，再附简短 YAML 回执。
- 普通 `wake` 向原会话发送更新。`wake --fresh` 或缺少会话 ID 时，派工器发送总目标、原任务单、近期协调者更新、上次证据摘要和最新消息，不回放共享看板或原始日志。旧任务或上下文缺失时应重述当前范围与验收要求。无关任务另起 Worker。
- 使用新会话交接的结构化摘要 `priorEvidence` 前，请先核实证据。摘要会尽可能附上尝试序号、状态、超时原因和快照哈希（`patchSha256`、`baseSha`）。若缺少回执或回执各列表均为空，派工器会改用差异统计和最近活动。
- 上次证据摘要为完整 JSON，最多 2,048 个 UTF-16 码元。优先为结果、阻塞原因、失败项、未执行项（必测优先）和输出路径预留空间，再列出改动和通过项。超长字段可能以省略号结尾。`truncated` 为真时，`omitted` 记录每个列表中整条省略的数量。完整细节请查阅原始输出。
- 本地 `swarm.json` 的 `taskContext` 保存经过凭据过滤的任务单和近期协调者更新。更新按完整消息保留，合计最多 8,192 个 UTF-16 码元，省略时会标记。过滤有局限，请勿在请求中放入密钥或敏感细节。
- 必需条件均验证通过才报 PASS，未满足或未验证报 PARTIAL，缺少前置条件报 BLOCKED。含 `checks_not_run: ["required: replay"]` 的 PASS 会被判为 PARTIAL，无法通过常规落地检查。可选项如 `"optional: UI"` 和旧版无标记项不会自动阻止落地。仍需核实遗漏项，独立验收可用目标契约。
- Worker 在执行预算内自主纠错。协调 Skill 规定同一未解决任务在有新证据或新方案时可自主补派一次，跨引擎和会话累计。CLI 不强制计次。

## 工作原理与安全

- **零自定义 Agent：** 使用 `disable-model-invocation: true`，仅在显式调用时运行，保留标准 1x 配额。
- 快照使用临时 `GIT_INDEX_FILE`，不改动用户的 Git 暂存区。写入型 Swarm Worker 从 HEAD 检出独立 worktree，不包含主工作区未提交的改动。
- 使用 `swarm kill --swarm <id> (--name <worker> | --all) [--force]` 清理指定 Worker 或全部 Worker，两种选择互斥。即使加上 `--force`，也会拒绝清理仍在运行或无法确认进程是否已退出的 Worker。
- 先审查导出的快照，再使用 `land --apply`。默认 `kill` 会利用落地回执检查并保护未落地工作；`--force` 会放弃保护。若已落地但清理失败，不要重复 land。
- 用 `--board` 指定同一个绝对路径留言板，可跨引擎协作。验收按风险分级：小改检查范围和证据，常规改动审查关键 diff，高风险改动独立复验。
- 命令、回执和清理细节见 [Codex Worker skill](plugins/codex-worker/skills/codex-worker/SKILL.md) 与 [dsh Worker skill](plugins/dsh-worker/skills/dsh-worker/SKILL.md)。

## 故障排查 / 常见问题

- **找不到插件？** 检查软链接或副本，在 **Customizations → Installed** 启用，并运行 `bash scripts/doctor.sh`。使用软链接时需保留克隆目录。
- **找不到引擎或认证失败？** 检查对应 CLI 和登录状态，或按上文配置 `CODEX_BIN` / `DSH_BIN` 与 dsh 认证。
- **为什么 land 或 kill 被拒绝？** 检查回执、worktree 改动、提交和主工作区冲突。确认愿意丢弃未落地工作前不要强制清理。可按 skill 的 `prune --dry-run` 说明预览过期 worktree 清理。`swarm prune` 同样按 fail-closed 处理：无对应 Worker 记录的孤儿 worktree、缺失或无效的 `baseSha`，以及 `HEAD` 与 `baseSha` 不一致的 worktree 会被保留，而不会静默删除。
- **异常崩溃后锁超时？** 状态、留言板和 `swarm-land.lock` 目录锁均按 fail-closed 处理，不会因存在时间过长而被自动抢占。确认没有正在运行的 `codex-dispatch.mjs` 或 `dsh-dispatch.mjs` 进程后，手动删除残留的 `.lock` 目录并重试。
- **macOS 出现 exit 71 或 `status: blocked`？** 嵌套的 Seatbelt 沙盒可能阻止 Codex 启动。请在外层沙盒之外运行 Worker，或切换到能够启动所需沙盒的环境；重试前先检查回执。
- **1x 是否意味着所有用量免费？** 不是。外部引擎有各自的用量与计费方式；试跑也尚未确立账号额度节省比例。

## 环境与隐私

目前主要在 macOS 上测试。创建 worktree 时的 checkout 可能触发 Git checkout hooks。任务、留言板、补丁、worktree 和发送给 Worker 服务提供方的请求可能包含敏感信息。single 模式下，输出被截断时，完整文本保存在系统临时目录的 `codex-worker-logs/` 或 `dsh-worker-logs/` 下；不再需要时请删除。

swarm 模式下，每个子工完成后的输出会持久化到 `<swarmDir>/outputs/<name>-<executionId>-a<n>.md`，路径包含 execution ID 与尝试序号，因此同名重新 add 或 wake 不会覆写先前结果。当整批 stdout 超过固定 8,000 字符上限时，会切换为有界紧凑索引；若紧凑索引仍超限，则写入 `<swarmDir>/outputs/batch-<id>.md`。

Swarm 状态和留言板默认保存在 `~/.codex/swarms/` 和 `~/.dsh/swarms/`（或相应的自定义 home）。删除过期 swarm 目录前，请先落地或明确放弃工作并用 `kill` 清理；另行检查保存在其他位置的共享留言板。`outputs/` 会跨 `kill` 与 `prune` 保留，仅随显式删除 swarm 目录一并清理。输出文本中若引用了 worktree 内部路径，在 worktree 清理后这些引用可能失效。对常见凭证/密钥的 `REDACTED` 替换属于 best-effort 凭证脱敏，不保证移除所有任意敏感内容。

面向外部可视化或桌面伴侣扩展（如 pixel agents / 状态面板），可只读监听本地原子更新的 worker 状态文件（`codex-worker-state.json` / `dsh-worker-state.json`）与 `swarms/<id>/swarm.json`。核心对齐的 swarm Worker 字段包括 `state`、`executionId`、`runAttempt`、`receiptOutcome`、`landEligible`、`outputPath`、`updatedAt` 和 `usage`（仅顶层字段对齐；`usage` 内部 token 细分字段保持各引擎原生格式，如 `cachedInputTokens` 与 `cacheReadTokens`/`steps`）；无需 webhook 或运行时耦合。

更新检查：Workers Hub、Codex Worker 和 DSH Worker 面板（非阻塞后台检查）以及 `scripts/doctor.sh`（除非传入 `--no-update-check`）最多每 24 小时向 GitHub 查询一次是否有更新的 release 或 `main` 分支插件版本，并将结果与按版本记录的忽略状态缓存到 `~/.config/agy-workers/update-check.json`，离线时静默失败。对于本地 Git 检出且领先 upstream 的情况会自动跳过更新检查；也可通过 `AGY_WORKERS_NO_UPDATE_CHECK=1`、创建 `~/.config/agy-workers/no-update-check`，或在克隆仓库中运行 `git config agy-workers.updateCheck false` 来禁用。

## 验证

```sh
git diff --check
cmp plugins/codex-worker/bin/receipt-gate.mjs plugins/dsh-worker/bin/receipt-gate.mjs
cmp plugins/codex-worker/lib/worker-prompt.mjs plugins/dsh-worker/lib/worker-prompt.mjs
cmp plugins/codex-worker/lib/verification.mjs plugins/dsh-worker/lib/verification.mjs
cmp plugins/codex-worker/lib/swarm-verification.mjs plugins/dsh-worker/lib/swarm-verification.mjs
node examples/verification/demo.mjs
node tests/contract-lint.mjs
node tests/verify.mjs
node tests/swarm-verification.verify.mjs
node tests/cli-args.property.mjs
node tests/scripts.verify.mjs
node tests/hub.verify.mjs
node tests/hub-ui.verify.mjs
node tests/token-monitor.verify.mjs
```

## 参与贡献 / 许可证

欢迎贡献和提交问题。提交改动前请运行上述验证命令。本项目使用 [MIT 许可证](LICENSE)。
