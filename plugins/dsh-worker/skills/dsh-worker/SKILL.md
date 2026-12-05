---
name: dsh-worker
description: 用户显式调用 DSH Worker 时，由 Antigravity 做规划与验收闭环；与 /swarm 同时调用时覆盖原生 Swarm，改用 dsh-dispatch.mjs swarm 在本地 DeepSeek 上运行全部子工（除非用户显式指定子任务使用 Google/Claude）。
disable-model-invocation: true
---

# DSH Worker (DeepSeek V4 Flash / V4 Pro)

## 路由硬规则（最高优先级，覆盖 /swarm）

- 同时出现 `/dsh-worker` 与 `/swarm` 时，严禁调用原生 `swarm(...)` 工具（包括 add/title/status），严禁加载 `native_swarm`、`swarm_pane`、`swarm_monitor`、`swarm_narrator`，也严禁拉起原生 Gemini Swarm 子工套壳调用 DSH CLI；用户显式指定某个子任务用 Google/Claude 时除外。
- 所有并行子工统一通过 `dsh-dispatch.mjs swarm` 执行（`run --auto-kill` 或 `init + add`）。
- 长会话或老会话派工前，务必以磁盘最新 `SKILL.md` 为准，不得沿用早期回合缓存的旧版规则。

只在用户显式调用 `/dsh-worker`（或 `/dsh-worker:dsh-worker`）时执行。**AGY 负责需求澄清、目标/边界定义、任务路由与验收；Worker 负责源码检索、Git 状态检查、技术定位、实现与自测。**

## 1. 选档：模型（`tier`）与思维度（`effort`）

| `tier` | `effort` | 适用场景 |
| --- | --- | --- |
| `flash`（默认，`deepseek-flash`） | `low` | 只读代码检索、日志定位、批量总结、简单机械改动 |
| `flash`（默认，`deepseek-flash`） | `high` | 常规主力档：多文件实现、重构、排错与测试修复 |
| `flash`（默认，`deepseek-flash`） | `max` | 复杂逻辑实现、深层 bug 排查、多文件联动推理 |
| `pro`（`deepseek-v4-pro`，严格克制） | `high` / `max` | **仅限高难度任务**：复杂架构重构、疑难根因定位、硬核算法，或 `flash/max` 明确受阻后升级攻坚 |

选档以“一次通过验收”为目标：**不得为省额度降档**，关键/复杂任务降档导致返工才是最大的额度浪费；仅极简机械检索才用 `low`。

## 2. 主控额度优化（强制）

- **职责分离**：AGY 只做澄清、目标/边界、路由与验收；源码检索、Git 状态检查、技术定位、实现与自测全部下放 Worker。
- **默认零预读**：需求明确时直接派工，不得为写工单提前定位源码、翻 `git diff` 或完成技术诊断；不存在“先通读全仓大文件再派工”的例外。
- **单轮必要读取**：确需主控规划时，把相互独立的必要读取合并为 **1 轮并行调用**，禁止串行零散预读；优先取 `git diff --stat`、路径、行号与摘要。
- **最小上下文与知识沉淀**：工单只传目标、约束、已知事实与验收标准；不重复注入已自动加载的项目规则（如根目录 `AGENTS.md`）、完整源码或无关历史；长期架构/约定沉淀在既有项目文档，不塞进工单。
- **子工自主闭环**：Worker 单次调用内自主完成读取 → 定位 → 修改 → 自测，除权限/范围/关键需求阻塞外不中间往返。
- **热会话边界**：同任务修复/补测/整改优先 `wake` / `--resume`；切换不同任务、上下文失效或主仓大幅变更时新建会话或 `wake --fresh`。
- **异常驱动展开与可观测性**：默认只接收结构化结论、变更路径、检查结果与阻塞；异常时才展开源码/日志或独立复验。总成本按 Sidecar token 明细、实际日志、首次通过率与返工率评估，而非只看调用次数。
- **质量优先**：不得为省调用省略必要验证，也不得为省额度削弱关键任务的推理强度。

## 3. 任务路由与并发边界

- 默认 `single`：单文件、强依赖多文件、尚未定位的复杂问题，先单工闭环。
- `swarm run --auto-kill`：仅限相互独立的只读任务，或无需隔离写入的一次性并发任务；合并 `init + add + 安全清理` 为 1 次调用。
- `swarm init + add`：可独立并行、且需持久 share worktree、多轮 `wake` 或跨引擎交叉验证的任务。
- **铁律**：多文件 ≠ 多独立任务；强依赖任务先锁接口契约再分工。
- **依赖与成果复用**：多工在工单/留言板显式声明 `depends_on`、`owned_paths`（同路径单写者）、`interface_contract`；下游直接内联前序侦察的路径、行号与契约，不重复扫描。

## 4. 派工单与结构化回执

工单只写四段：`目标`（预期行为/产出物）、`范围`（可改路径 + 必须保留的行为）、`已知事实`（路径/行号/契约/依赖，无则写无）、`验收`（命令 + 预期结果）。多工另加 `depends_on` / `owned_paths` / `interface_contract`。

回报统一为结构化回执，**≤20 行**；`checks_passed` 与 `checks_not_run` 必须严格分开，未执行的检查不得写成通过：

```text
status: PASS | PARTIAL | BLOCKED
changed_files: <变更路径，无则 none>
scope_compliance: <是否在允许范围内；越界需说明>
checks_executed: <实际执行的命令>
checks_passed: <通过项>
checks_failed: <失败项 + 关键错误>
checks_not_run: <未跑项 + 原因>
remaining_risks: <残余风险；无则写无>
blockers: <阻塞；无则写无>
```

## 5. 执行方式（`~/.gemini/config/plugins/dsh-worker/bin/dsh-dispatch.mjs`）

### 模式 A：单工执行（`single`）
单独调用 `/dsh-worker` 处理单个任务时使用：

```sh
node ~/.gemini/config/plugins/dsh-worker/bin/dsh-dispatch.mjs single \
  --cwd "$(pwd -P)" --mode workspace-write --tier flash --effort high - <<'DSH_WORK_ORDER'
目标：...
范围：...
已知事实：...
验收：...
回报：按第 4 节结构化回执，≤20 行；不要提交 git。
DSH_WORK_ORDER
```

续跑时在 `single` 后加 `--resume`：它只按当前 conversationId + cwd 匹配最近的单工 session，**没有任务身份校验**；同一目录下开启不同任务时绝勿传 `--resume`，应新建会话。也可用 `--conversation <id>` 指定会话、`--session-id <id>` 指定 session。

### 模式 B：完整复刻原生 Swarm（`swarm`）
- **联动规则**：当用户**同时输入 `/swarm` 和 `/dsh-worker`**（如 `/swarm /dsh-worker ...`），或在 `/dsh-worker` 中拆分并行任务时，统一走本模式——流程与原生 `/swarm` 完全一致，唯一区别是子代理全部运行在 DeepSeek 上（不调用原生 `swarm(action="add")` 启动 AGY 子代理，除非用户显式点名某个子任务用 Google/Claude）。
- 只输入 `/swarm` 不提 `/dsh-worker` 时本 skill 不加载，走原生模型 swarm。
- 下方代码块使用 Bash/Zsh 数组语法（`DSH=(...)`、`"${DSH[@]}"`），**必须标 `bash`**；`sh`/dash 会报 `Syntax error: "(" unexpected`。

```bash
DSH=(node ~/.gemini/config/plugins/dsh-worker/bin/dsh-dispatch.mjs swarm)

# 0. 一次性并发（只读/独立任务）：单次调用完成 init + add + 安全清理
"${DSH[@]}" run --cwd "$(pwd -P)" --title "短标题" --goal "一句话总目标" --concurrency 3 --auto-kill - <<'WORKERS'
[
  {"name": "scout-a", "tier": "flash", "effort": "low", "mode": "read-only", "workspace": "inherit", "brief": "目标：...\n范围：..."},
  {"name": "scout-b", "tier": "flash", "effort": "high", "mode": "read-only", "workspace": "inherit", "brief": "目标：...\n范围：..."}
]
WORKERS

# 多轮写作者 Swarm（需要 wake / land 审查时）：
# 1. 初始化（单引擎默认 board 在 ~/.dsh/swarms/$SWARM_ID/board.md；跨引擎混编另加 --board "$SHARED_BOARD"，两引擎指向同一仓外绝对路径）
SWARM_ID="dsh-swarm-$(date +%s)"
"${DSH[@]}" init --swarm "$SWARM_ID" --cwd "$(pwd -P)" --title "短标题" --goal "一句话总目标"

# 2. 并发招募（读者 workspace="inherit"，写作者 workspace="share" 获持久独立 worktree）
"${DSH[@]}" add --swarm "$SWARM_ID" --concurrency 3 - <<'WORKERS'
[
  {"name": "scout", "tier": "flash", "effort": "low", "mode": "read-only", "workspace": "inherit", "brief": "目标：...\n范围：..."},
  {"name": "api", "tier": "flash", "effort": "high", "mode": "workspace-write", "workspace": "share", "brief": "目标：...\n范围：...\n验收：..."}
]
WORKERS

# 3. 按花名定点唤醒续聊（保留会话记忆与独立 worktree）
"${DSH[@]}" wake --swarm "$SWARM_ID" --name api -m "评审发现边界条件 X 未处理，请补齐测试并重跑验证。"

# 4. 先导出审查，确认主仓状态后再合入并清理（切勿未 land 就 kill！）
"${DSH[@]}" land --swarm "$SWARM_ID" --name api
"${DSH[@]}" land --swarm "$SWARM_ID" --name api --apply --kill
"${DSH[@]}" kill --swarm "$SWARM_ID" --all   # 多工或需统一清理时
```

- `run --auto-kill` 使用**非 force kill**：dirty、未跟踪文件或 ahead commit 的 share worktree 会被拒绝清理并保留；失败仅打印 preserved，**不可用退出码判定已清理**。写入任务仍应走 `init + add` → `land --apply --kill`。
- `workspace="share"` 从主仓 **HEAD** 检出独立 worktree，不包含主工作区未提交或已暂存的改动；需要这些改动时先提交或显式让 Worker 重做。
- `wake --swarm "$SWARM_ID" --name api --fresh -m "..."` 清空会话但保留 worktree；JSON 目标也可设 `"fresh": true`。
- `land` 默认只导出快照；`--apply` 检查主仓漂移和路径冲突后合入。`--allow-drift` **仅跳过 HEAD SHA 一致性检查**，仍保留脏路径碰撞检查与 `git apply --check`；使用后必须复核受影响接口/依赖并重跑主仓验证。超过新文件大小限制时用 `--allow-large`。
- `land --apply --kill` 合入成功后安全删除 worktree；`--kill` 必须与 `--apply` 同用（单独 `land --kill` 报错并保留 worktree）。空改动且 0 ahead commit 会直接清理并退出 0；有 ahead commit 仍拒绝。已合入但清理失败会输出 `LANDED; KILL_FAILED: <worktreePath> (<reason>)` 并保留 worktree——代码已落地，勿重试 land。
- 默认 `kill` 只清理无修改或与已应用回执一致的 worktree，`--force` 会丢弃未落地工作。`"${DSH[@]}" prune --swarm "$SWARM_ID" --stale --max-age-hours 24 --dry-run` 预览清理，去掉 `--dry-run` 执行；脏或超前 worktree 会跳过。
- 随时用 `"${DSH[@]}" status --swarm "$SWARM_ID"` 查看花名册/留言板，或用 `"${DSH[@]}" post --swarm "$SWARM_ID" -m "..."` 发布契约更新；跨引擎时用 `--board <绝对路径>` 指向同一看板。
- 跨引擎混编：DSH `workspace-write` 实现 → Codex `read-only` 审查 diff、逻辑与静态检查 → DSH `land --apply` → 主仓全局跑测；两个 swarm 的 `init --board` 指向同一绝对路径。
- 传入 Worker 的共享技能（`$<skill-name>`）只用于执行该技能本身，**严禁递归调用 `/codex-worker`、`/dsh-worker` 或 `/swarm` 等调度器**（运行时无递归拦截）。

## 6. 验收与产出闭环

share worktree 写入任务严格按序：**子工作区审查**（`land` 导出 diff 或只读预审）→ **主仓状态检查**（`git status`/漂移）→ **`land --apply`**（或 `--apply --kill`）→ **主仓集成测试** → **安全清理**（`kill`）。

| 级别 | 场景 | 验收动作 |
| --- | --- | --- |
| L0 | 机械/文档/小改 | 核 `diff --stat`、范围与测试摘要 |
| L1 | 常规修复/实现 | 核关键 diff、范围与回执证据（命令 + 结果） |
| L2 | 核心架构/并发/高风险 | 独立复验，或派异构只读 Worker 交叉审查 |

- 不把全量文件读回 AGY，只看结构、关键 diff 与证据；`status: PARTIAL/BLOCKED` 必须有 `blockers` 与下一步。
- 失败最多 `wake`/`--resume` 1 次：附失败证据并收窄范围；仅明确复杂度阻塞才升档 `--tier`/`--effort`；仍阻塞则交回用户。
