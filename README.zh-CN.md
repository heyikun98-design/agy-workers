[English](README.md) | [简体中文](README.zh-CN.md)

<p align="center"><img src="assets/logo.svg" width="480" alt="agy-workers"></p>

<p align="center"><strong>多引擎协作，凭证据验收，安全落地。</strong></p>
<p align="center">
  <img alt="MIT" src="https://img.shields.io/badge/license-MIT-blue">
  <img alt="v0.3.0" src="https://img.shields.io/badge/version-v0.3.0-405573">
  <img alt="Antigravity Plugins" src="https://img.shields.io/badge/Antigravity-Plugins-654dd4">
  <img alt="Codex CLI" src="https://img.shields.io/badge/worker-Codex%20CLI-167d68">
  <img alt="DeepSeek Harness" src="https://img.shields.io/badge/worker-DeepSeek%20Harness-167d68">
  <img alt="0 Custom Agents / 1x Quota" src="https://img.shields.io/badge/0%20Custom%20Agents-1x%20Quota-405573">
</p>

agy-workers 让 Antigravity 负责规划、划定范围和最终验收，由 `codex-worker` 和 `dsh-worker` 分别调用本地 Codex CLI 与 DeepSeek Harness（`dsh`），既能单独执行任务，也能并行协作。可选的 `workers-hub` 面板汇总双引擎进度，协调者根据结构化回执和独立审查结论决定是否落地，安全检查未通过时默认拒绝应用改动。

![Antigravity 与 Workers Hub 协调双引擎，支持单任务、并行 Swarm、证据核验和安全门禁](assets/architecture.svg)

## 核心能力

三个插件的版本均为 `v0.3.0`，变更记录见 [CHANGELOG.md](CHANGELOG.md)。

| 能力 | 工作方式 |
| --- | --- |
| 单任务与持久 Swarm | 用 `single` 定点修复。独立任务可跨引擎并行，共用 `board.md`，每个 `share` Worker 在独立的 Git worktree 中工作。 |
| 执行与审查分开判定 | `PASS`、`PARTIAL`、`BLOCKED` 描述执行结果，`review_verdict`（SHIP、SHIP_WITH_NOTES、HOLD）和 `remaining_risks` 记录审查结论与风险。R1 前跑通跨 Worker 接口，最多集中修复一批同类问题，R2 后停止。 |
| 可选目标验收契约 | 用 `--contract` 声明检查项，用 `entrySha256` 锁定可信脚本，再用 `swarm verify` 验证。可先试跑[免密钥离线演示](#workers-hub-与离线目标验收)。 |
| 默认拒绝不安全操作 | 支持壁钟超时、可选空闲超时、POSIX 进程组清理和失效 PID 检测。`wake --fresh` 携带有长度上限的 `priorEvidence`。目录锁校验持有者令牌，`land`、`kill`、`prune` 默认在安全条件不满足时停止。凭据脱敏尽力而为。 |
| Workers Hub | 集中查看 Codex 配额、DSH 费用和余额、双引擎模型控制、Coordinator → Workers 流图及目标验收行。后台更新提醒使用 24 小时缓存。 |
| 标准 1x 配额 | 两个 Skill 均需显式调用（`disable-model-invocation: true`），不创建自定义 Agent。外部引擎各自计量和计费。 |

## 5 分钟快速开始

### 让 AI 一键配置

用本地 AI 助手打开仓库，粘贴下方提示词，让它按[安装与验收手册](docs/AI_SETUP.md)操作。

```text
按 docs/AI_SETUP.md 在这台机器上安装并验收 agy-workers。保留我现有的设置，需要我登录或操作 Antigravity 界面时请告诉我，最后用 YAML 回执汇报结果。
```

### 手动配置

1. **安装插件。** 准备支持插件的 Antigravity、Node.js 20+、Git 和至少一个已完成认证的 Worker CLI。

   ```sh
   git clone https://github.com/heyikun98-design/agy-workers.git
   cd agy-workers
   bash scripts/install.sh
   ```

   改用 `bash scripts/install.sh --with-rules` 可把涵盖 Swarm 路由、自定义 Agent 和派工验收的[推荐规则](examples/rules/)一并安装到 `~/.gemini/config/rules`。脚本默认给三个插件创建软链接，遇到冲突会拒绝覆盖。请保留克隆目录，也可用 `--copy` 安装副本，或用 `--dry-run` 预览。

2. **启用并检查。** 在 **Antigravity → Customizations → Installed** 中启用 `codex-worker` 和 `dsh-worker`，也可只启用所需的引擎插件。需要统一面板时再启用 `workers-hub`。

   ```sh
   bash scripts/doctor.sh
   bash scripts/doctor.sh --smoke
   ```

   第一条命令检查依赖、插件安装、引擎启用状态和规则。第二条会发起真实只读调用，验证认证、沙盒启动和 YAML 回执。默认 `--engine auto` 测试所有可用 CLI，也可用 `--engine codex`、`--engine dsh` 或 `--engine all` 指定必须通过的引擎。

3. **在项目对话中试用。** 按已启用的引擎选择一条指令。

   ```text
   /codex-worker 修复失败的测试，运行相关检查并返回回执。
   /dsh-worker 排查一个小问题，给出修复建议和测试用例。
   /swarm /codex-worker 分别审查 API 和测试，附上文件位置和审查结论。
   ```

**卸载**时在克隆目录运行 `bash scripts/uninstall.sh`。使用 `bash scripts/uninstall.sh --with-rules` 可一并移除配套规则。加 `--dry-run` 可预览。凭据和引擎数据会保留。

## 从派工到验收

1. **分配任务，跑通接口。** 明确每个写入者的范围。若多个 Worker 改动同一接口，指定集成负责人，让真实生产端和消费端按默认设置运行，直接将原始输出交给消费端。R1 前记录往返验证通过的证据。
2. **审阅证据。** 核对范围、失败项、未执行项和引用位置。审查可以同时给出 `status: PASS` 和 `review_verdict: HOLD`。即使补丁具备落地资格，HOLD 仍应阻止发布。R1 审查约定范围，最多集中修复一批相关问题，R2 只复核修复及回归。
3. **预览并落地。** 对 `share` 工作区，通过引擎派工器运行 `swarm land --swarm <id> --name <worker>`。检查导出的差异和目标工作区，批准后用 `swarm land --apply --kill --swarm <id> --name <worker>` 应用并清理，再检查落地回执。需要保留 worktree 做集成验证时，先只加 `--apply`，稍后再清理。
4. **在主工作区复验。** 对落地后的改动重新运行集成测试和目标检查。本仓库应运行 `node tests/verify.mjs` 及任务专项检查，由 Antigravity 最终验收。

| 方案 | 侧重点 | 使用取舍 |
| --- | --- | --- |
| 原生 AGY | 内置调度与 Agent | 无需配置外部 Worker，沿用原生执行和配额规则。 |
| MCP 加速层（如 agy-fast） | 提高工具访问效率 | 覆盖范围取决于具体集成。 |
| 单引擎封装 | 委派给一个 CLI | Swarm 和清理保护能力因封装而异。 |
| agy-workers | 多引擎协作与证据验收 | 需配置本地 CLI，支持隔离写入、共享看板和显式落地。 |

## Workers Hub 与离线目标验收

在当前对话打开 **Workers Hub**，展开首屏目标行即可查看待补验的项目。面板提供 Coordinator → Workers SVG 流图、去重共享看板、Codex 配额进度条、DSH Token 用量、估算费用和可用 API 余额，还能展开两个引擎各自的模型和推理强度控件。

```sh
node examples/verification/demo.mjs
```

三个 Worker 都报告了 PASS，但离线样本只跑过两项独立检查，验收进度为 **2/3**。补跑一次回放即可达到 **3/3**。替换同名样本会使旧证据失效，损坏的帧会令回放失败。演示无需模型密钥，结果仅适用于离线样本，未测量实机延迟。

| 字段 | 各自回答的问题 |
| --- | --- |
| `receiptOutcome` | 派工器从 Worker 回执中判定了什么执行结果？ |
| `landEligible` | Worker 完成时是否满足落地条件？实际应用时还会再次核对快照。 |
| `verification` | 当前验收对象的独立证据是否覆盖目标所需的全部必验项？ |

给 `swarm init` 或 `swarm run` 加上 `--contract <file>`，用只读的 `swarm status` 查看缺口，再用 `swarm verify --swarm <id> --check <id>` 执行检查。人工检查须先获得明确批准，再加 `--approve-manual --verifier <id>` 指定契约中的验收人。

要检查 `share` worktree，可给 status 或 verify 加上 `--worker <name>`。验收器读取工作区内显式声明的输入，并按契约中的 `entrySha256` 核对入口脚本。**只运行可信脚本。** 验收器不提供脚本沙盒。从 `share` 落地后仍需在主工作区复验。未提供契约时，单任务、Swarm 和落地流程保持不变。

## 引擎配置与超时

用 `CODEX_BIN` 或 `DSH_BIN` 指定可执行文件路径，覆盖自动查找。派工前先解决侧栏偏好与任务要求的冲突。显示的生效选项不能证明服务商已授权访问。

| 引擎 | 认证与默认配置 | 模型与推理强度 |
| --- | --- | --- |
| [Codex CLI](plugins/codex-worker/skills/codex-worker/SKILL.md) | 本地登录后，`single --profile default` 沿用本机配置。可选的 [luna、terra、sol 配置](examples/codex-profiles/README.md)放在 `$CODEX_HOME`（默认 `~/.codex/`），缺失时回退到默认配置。模板中的占位模型需换成已确认可用的模型。 | `--model <id>` 覆盖 profile，Swarm JSON 的 `model` 优先于命令行。用 `--reasoning-effort` 或 JSON `reasoningEffort` 指定推理强度。侧栏保存的选项优先于调用参数，重置为 Auto 后解除覆盖。 |
| [DeepSeek Harness](plugins/dsh-worker/skills/dsh-worker/SKILL.md) | 默认使用 Desktop 登录。DeepSeek API Key 使用 `DEEPSEEK_API_KEY`（可配 `DEEPSEEK_BASE_URL`），OpenCode Go 使用 `OPENCODE_API_KEY`。两者按此顺序优先于 `$DSH_HOME/worker-auth.json`（默认 `~/.dsh/worker-auth.json`）。 | 单任务可用 `single --tier flash --effort high`，Swarm 用 JSON `tier` 和 `effort`。Flash 支持 low/high/max，支持 Pro 的环境可选 high/max。仅 `single` 可在预设后追加 `--patch <file>`。Swarm 拒绝 `--model` 和 JSON `model`。 |

- **Codex** 默认以 `-c approval_policy="never"` 非交互运行 `codex exec` 和 `codex exec resume`。如需保留外部会话已保存的审批策略，使用 `--approval-policy inherit`。即使新开会话，wake 也会继承记录的模型和推理强度。侧栏重置为 Auto 后，除非显式覆盖，wake 和匹配的单任务续跑会继承已记录的模型。单任务续跑需重新指定必需的 profile 和推理强度。缓存中的模型未必可用。
- **DSH** 支持 `{"mode":"api","apiKey":"YOUR_API_KEY"}` 或已选中的 API 配置。OpenCode Go 需加 `"provider":"opencode-go"`。切回 Desktop 时先取消两个环境变量密钥，再选择 Desktop 或设置 `"mode":"desktop"`。无界面 CLI 没有直接的 `--model` 参数。仅 OpenCode Go 会在单任务和 Swarm 中使用侧栏保存的模型，其他认证模式会清空状态中的生效模型。Swarm 不继承单任务补丁。内置的 OpenCode Go 档位预设使用 Flash。

### 超时设置

以整数秒配置，壁钟时限至少为 1 秒，空闲时限设为 0 即关闭。优先级从高到低为 Worker JSON → 命令行 → 环境变量 → 默认值。

| 限制 | 命令行 | Worker JSON | Codex | DSH |
| --- | --- | --- | --- | --- |
| 壁钟时限 | `--timeout` | `timeout` | `CODEX_WORKER_TIMEOUT`（1800 秒） | `DSH_WORKER_TIMEOUT`（300 秒） |
| 空闲时限 | `--idle-timeout` | `idleTimeout` | `CODEX_WORKER_IDLE_TIMEOUT`（0，关闭） | `DSH_WORKER_IDLE_TIMEOUT`（0，关闭） |

派工器识别到事件时只重置空闲计时器。启用空闲时限后，长时间无输出的测试也可能超时。长任务运行约 10 分钟时，用只读的 `swarm status --swarm <id>` 查看 `last activity`，再决定继续还是取消。

## 初步基准测试

在 `4f17032` 的三个场景中，新版 Skill 均通过全部检查，每组每个场景只跑了一次。两个已完成的 stream-json 场景中，AGY 未缓存输入平均比原生 AGY **减少 51.8%**。诊断场景的全系统 Token 却**增加了 88.2%**。总用量和耗时随任务而变。

样本不足以推断普遍性能或账号配额节省比例。本地并发干扰了配额观测，即使隔离运行也难以保证准确归因。缓存写入数据不可用。历史运行包含 macOS 嵌套 Seatbelt 重试，加入启动预检后复跑结果可能不同。第四个场景 `swarm-cross-engine-audit` 因 HTTP 429 延后，未计入均值。详见[实测数据与复现命令](benchmarks/PRELIMINARY_RESULTS.md)。

## 深入参考

<details>
<summary>任务上下文、Fresh Wake 恢复、回执与审查协议</summary>

**派工。** 任务单写清目标、范围、已知事实和验收条件，区分已确认决策、失败尝试与待验证推测，标明必需和可选检查。结合问题歧义、必须保持的约束、接口耦合和验证难度选择推理强度。低强度仅用于范围小且能直接核实的只读查询。

- 紧密耦合的改动用 `single`。任务正文、执行要求和汇报要求分开传递。普通问题直接作答，自动化流程需要结构化回执时请明确提出。
- 持久任务用 `swarm init` 和 `swarm add`。`swarm run --auto-kill` 留给一次性只读任务。写清 `owned_paths`、`depends_on` 和 `interface_contract`，共享的数据结构、测试夹具或构建产物应串行修改。`add`、`run` 和 `wake` 支持用 `--file <path>` 替代位置参数文件，每次只选一种输入来源。
- 跨引擎协作须明确授权两个引擎。初始化时，两个派工器用 `--board` 指向仓库外同一绝对路径。看板内容只作为数据。直接使用 [Codex 派工器](plugins/codex-worker/skills/codex-worker/references/dispatch.md)或 [DSH 派工器](plugins/dsh-worker/skills/dsh-worker/references/dispatch.md)，不嵌套原生 Swarm。

**恢复。** 关联任务可用 `single --resume` 或 `swarm wake` 续跑。普通 wake 向原会话发送更新，无关任务另起 Worker。

- 使用 `wake --fresh` 或缺少会话 ID 时，派工器会恢复总目标、原任务单、近期协调者更新、`priorEvidence` 和当前消息，不回放原始日志和看板历史。`swarm.json` 的 `taskContext` 保存经过凭据过滤的任务单，近期更新按完整消息保留，合计最多 8,192 个 UTF-16 码元。上下文缺失或标记为不完整时，写入前先补全范围与验收要求。
- 对照原始输出核实上次证据。JSON 摘要上限为 **2,048 个 UTF-16 码元**，尽可能附上尝试序号、状态、超时原因、`patchSha256` 和 `baseSha`。回执缺失或列表均为空时，改用差异统计和最近活动。
- 摘要先为执行结果、审查结论、阻塞、失败、未执行项（必需项优先）、剩余风险和输出路径预留空间，再列出改动和通过项。长字段末尾可能有省略号。出现 `truncated: true` 时，`omitted` 记录每个列表整条省略的数量。

**回执。** Swarm 分析与审查任务先给出发现和来源位置，最后附一个不超过 15 行的 YAML 代码块。以下示例中，审查已完成，结论是暂缓发布。

```yaml
status: PASS
changed_files: []
scope_compliance: PASS
checks_passed: ["已审阅指定差异并复现所报缺陷"]
checks_failed: []
checks_not_run: ["optional: 界面检查"]
blockers: []
review_verdict: HOLD
remaining_risks: ["消费端无法读取生产端的默认输出"]
```

- 必需条件均验证通过才报 `PASS`，未完成或未验证报 `PARTIAL`，缺少前置条件报 `BLOCKED`。实际失败的检查写入 `checks_failed`。含 `checks_not_run: ["required: replay"]` 的 PASS 会被判为 PARTIAL，无法通过常规落地门禁。`optional:` 和旧版无前缀的未执行项不会自动阻止落地，仍需审阅。
- 可选的 `review_verdict: SHIP | SHIP_WITH_NOTES | HOLD` 和 `remaining_risks` 说明是否建议发布。输出截短时，紧凑回执仍保留结论、风险摘要与未执行项，批量摘要优先展示 HOLD。新会话交接携带 `verdict` 和 `remainingRisks`，做决定前应查阅完整证据。

**两套独立预算。** 协调者依据 Skill 和规则跟踪轮次，CLI 不强制计次。

- Worker 可在一次执行内自行排障。同一未解决任务只有在出现新证据或改变方案时才可自主补派，最多一次。更换引擎或会话不会重置预算。
- 每个目标默认最多审查两轮，跨任务、批次、Worker、引擎和会话累计。审查完成即计次，结论为 HOLD 也一样。阻塞性 P1 须列出违反的要求、触发条件、实际影响，以及复现用例或确定的代码路径。证据不足时标记 `UNVERIFIED` 并说明缺口。非阻塞 P2 可保留为备注。
- R1 后只集中修复已确认的阻塞项及受影响路径和消费端中的同类缺陷，补充回归测试，重新跑通改过的接口。R2 后停止，汇报证据、剩余风险和待决事项。即使新发现 P0，也应阻止发布并等待决策，不自动追加轮次。

</details>

<details>
<summary>安全机制、本地存储、外部只读监听与隐私</summary>

**工作区与门禁。** 目前主要在 macOS 上测试。检出时可能触发 Git 钩子。每个 `share` worktree 都从 `HEAD` 开始，不含主工作区未提交的改动。快照使用临时 `GIT_INDEX_FILE`，保留用户暂存区。

- 小改核对范围和证据，常规改动审查关键差异，高风险改动独立复验。默认落地门禁检查 Worker 的等待状态、回执、范围、检查项、阻塞及本次执行的快照。快照漂移、主工作区 HEAD 变化或本地改动冲突都会令应用停止。成功导出补丁不代表可以直接应用。
- `swarm kill --swarm <id> (--name <worker> | --all) [--force]` 用于清理，指定单个 Worker 和全部 Worker 两种选项互斥。默认根据落地回执保护未落地工作。进程退出后，`--force` 可能放弃这项保护。进程仍在运行或无法确认是否退出时，即使强制也会拒绝清理。
- 超时时尽力清理 POSIX 进程组，先发 `SIGTERM`，宽限 5 秒后再发 `SIGKILL`。派工器收到 `SIGINT` 或 `SIGTERM` 时会记录中断。SSH 命令还需在远端配置超时或监管。只读状态会标记 `interrupted (stale pid)`。只有确认派工进程和已记录的子进程均退出，wake 才能接管仍标为 `working` 的 Worker。

**敏感信息与保留期限。** 发给服务商的请求、任务、看板、补丁、日志和 worktree 都可能含有私人信息。派工器尽力把常见凭据替换为 `REDACTED`，无法保证清除所有敏感内容。请勿在提示词和看板中放入密钥。

- 单任务输出被截断时，完整文本保存在系统临时目录的 `codex-worker-logs/` 或 `dsh-worker-logs/` 下。不再需要时请清理日志。
- Swarm 状态和看板默认位于对应引擎主目录下的 `~/.codex/swarms/` 和 `~/.dsh/swarms/`。可用 `CODEX_SWARM_ROOT` 或 `DSH_SWARM_ROOT` 指定其他根目录。每次完成后的输出写入 `<swarmDir>/outputs/<name>-<executionId>-a<n>.md`，防止唤醒或同名复用时覆盖。看板上可查 `Output:` 或 `Output-Error:`。整批标准输出上限为 8,000 个字符，超限时改用紧凑索引，索引仍过长则写入 `<swarmDir>/outputs/batch-<id>.md`。
- `kill` 和 `prune` 均保留 `outputs/`，其中引用的 worktree 路径可能失效。显式删除旧 Swarm 目录及其输出前，先落地或明确放弃工作，再用 `kill` 清理。外部共享看板需另行检查。

**外部只读监听。** 桌面伴侣或状态面板可监听原子更新的 `codex-worker-state.json`、`dsh-worker-state.json` 和 `swarms/<id>/swarm.json`，无需 webhook 或运行时耦合。两端对齐的 Swarm Worker 字段包括 `state`、`executionId`、`runAttempt`、`receiptOutcome`、`landEligible`、`outputPath`、`updatedAt` 和 `usage`。Token 明细保留各引擎的原生格式，如 `cachedInputTokens` 与 `cacheReadTokens`、`steps`。

**更新检查。** 三个面板在后台向 GitHub 查询更新的发布版或 `main` 分支插件版本。诊断脚本也会检查，可传 `--no-update-check` 跳过。结果和按版本记录的忽略状态默认保存在 `~/.config/agy-workers/update-check.json`。成功结果缓存 24 小时，离线失败后静默等待一小时，本地检出领先上游时自动跳过。可设置 `AGY_WORKERS_NO_UPDATE_CHECK=1`、创建 `~/.config/agy-workers/no-update-check` 文件，或在克隆仓库中运行 `git config agy-workers.updateCheck false` 关闭检查。

</details>

<details>
<summary>故障排查与常见问题</summary>

- **找不到插件？** 检查软链接或副本，在 **Customizations → Installed** 中启用对应插件，运行 `bash scripts/doctor.sh`。手动创建软链接前先处理已存在的目标，并保留克隆目录。
- **找不到引擎或登录失败？** 检查 CLI 登录、`CODEX_BIN` 或 `DSH_BIN` 和 DSH 认证优先级。遇到 HTTP 429 时先核实服务商配额，避免加大并发。
- **落地或清理被拒绝？** 检查回执、worktree 差异、提交和主工作区冲突。已落地但清理失败时只重试清理。用 `swarm prune --dry-run` 预览。孤立 worktree、缺失或无效的 `baseSha` 记录，以及 `HEAD` 与 `baseSha` 不同的 worktree 都会保留。
- **崩溃后等待锁超时？** 状态、看板及 `swarm-land.lock` 目录锁在释放时校验持有者令牌，不会因存续时间过长而被抢占。确认没有运行中的 `codex-dispatch.mjs` 或 `dsh-dispatch.mjs` 进程后，才可手动移除残留的 `.lock` 目录并重试。
- **macOS 出现 exit 71 或 `status: blocked`？** 嵌套 Seatbelt 可能阻止 Codex 启动。检查回执后，换到能启动所需沙盒的终端重试，保持沙盒启用。
- **1x 意味着免费吗？** 外部引擎有独立的用量和计费规则。基准数据也无法证明账号配额节省比例。

如需手动创建软链接，在仓库根目录执行以下命令。

```sh
mkdir -p ~/.gemini/config/plugins
ln -s "$(pwd -P)/plugins/codex-worker" ~/.gemini/config/plugins/codex-worker
ln -s "$(pwd -P)/plugins/dsh-worker" ~/.gemini/config/plugins/dsh-worker
ln -s "$(pwd -P)/plugins/workers-hub" ~/.gemini/config/plugins/workers-hub
```

</details>

<details>
<summary>完整本地验证命令</summary>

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
node tests/lock.verify.mjs
node tests/prune.verify.mjs
node tests/update-check.verify.mjs
node tests/verification.verify.mjs
node tests/verification-cases.verify.mjs
node tests/verification-counterexamples.verify.mjs
node tests/verification-demo.verify.mjs
```

</details>

## 参与贡献与许可证

欢迎[参与贡献](CONTRIBUTING.md)和提交问题。提交改动前请运行上述检查。本项目采用 [MIT 许可证](LICENSE)。
