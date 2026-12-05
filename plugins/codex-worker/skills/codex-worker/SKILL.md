---
name: codex-worker
description: 用户显式调用 Codex Worker 时，由 Gemini 把已澄清的编码任务交给本机 Codex 的 luna、terra 或 sol Profile，并亲自验收。与 /swarm 同时调用时覆盖原生 Swarm，改用 codex-dispatch.mjs swarm 在本地 Codex 上运行全部子工。
disable-model-invocation: true
---

# Codex Worker

## 路由硬规则（最高优先级，覆盖 /swarm）

- 同时出现 `/codex-worker` 与 `/swarm` 时，严禁调用原生 `swarm(...)`（包括 add/title/status 等），严禁加载 `native_swarm`、`swarm_pane`、`swarm_monitor`、`swarm_narrator`，也严禁拉起原生 Gemini Swarm 子工套壳运行 Codex CLI；仅当用户显式指定某个子任务使用 Google/Claude 时例外。
- 全部并行子工统一通过 `codex-dispatch.mjs swarm`（`run --auto-kill` 或 `init` + `add`）执行。
- 长会话或老会话派工前，务必以磁盘最新的本 `SKILL.md` 为准，不得沿用早期回合缓存的旧规则。

只在用户显式运行 `/codex-worker:codex-worker` 或 `/codex-worker` 时执行。Gemini（AGY）负责需求澄清、目标与边界定义、任务路由和验收；Codex Worker 负责源码检索、Git 状态检查、技术定位、实现与自测。保留已有工作区改动。

## 主控额度优化（强制）

- **职责分离**：AGY 负责澄清、定义目标/边界、路由、验收；Worker 负责源码检索、Git 状态检查、技术定位、实现、自测。
- **默认零预读**：需求明确时 AGY 直接派工，不得为写工单提前定位源码、翻 `git diff` 或完成技术诊断。
- **单轮必要读取**：确需主控规划时，把独立必要读取合并为一轮并行调用；禁止串行零散预读。优先取得 `git diff --stat`、路径、行号和摘要。
- **最小上下文与知识沉淀**：工单只传目标、约束、已知事实、验收标准；不重复注入已自动加载的项目规则（如根目录 `AGENTS.md`）、完整源码或无关历史。长期架构和约定沉淀在既有项目文档。
- **子工自主闭环**：Worker 在单次调用内自主完成读取→定位→修改→自测；除权限、范围或关键需求阻塞外，不中间往返。
- **热会话边界**：同任务修复、补测、整改优先 `wake` / `--resume`；切换不同任务、上下文失效或主仓大幅变更时新建会话或使用 `wake --fresh`。不同任务绝勿传 `single --resume`：它仅按 conversationId + cwd 匹配最近会话。
- **异常驱动展开与可观测性**：默认只返回结构化结论、变更路径、检查结果和阻塞；异常时再展开源码/日志或独立复验。按 Sidecar token 明细、实际日志、首次通过率和返工率评估总成本。
- **质量优先**：不得为省调用省略必要验证，也不得为省额度降低关键任务推理强度。

## Profile 与推理强度

| Profile | 默认推理强度 | 适用范围 |
| --- | --- | --- |
| `luna` | `high`（复杂审计/疑难单点用 `xhigh`） | 单点修复、明确小改、指定测试、独立代码审查。 |
| `terra` | 至少 `medium`（复杂实现用 `high`） | 中等复杂度实现、需视觉判断的工作、已定位文件间的小范围联动。 |
| `sol` | `high` / `xhigh` | 已缩小范围的疑难诊断、复杂接口修改或前一档留下的明确阻塞。 |

用户显式指定档位时用该档。其余情况选足以一次通过验收的档位：**宁可给足推理强度一次做对**。通过 `-p` 加载现有 Profile，用 `--reasoning-effort <low|medium|high|xhigh>`（简写 `--effort`）覆盖强度；仅极简单的机械检索才考虑 `low`。

## 任务路由与并发边界

- 默认使用 `single`：适用于单文件、强依赖多文件或尚未定位的复杂问题。
- `swarm run --auto-kill` 仅用于相互独立的只读任务，或无需隔离写入的一次性并发任务。它执行非 force kill；若 share worktree 脏或有 ahead commit，会拒绝清理并保留 worktree。写入任务仍走 `swarm init` + `add`，之后审查并 `land --apply --kill`。
- `swarm init` + `add` 用于可独立并行且需要持久 share worktree、多轮 `wake` 或跨引擎交叉验证的任务。
- **铁律：多文件 ≠ 多独立任务。** 强依赖任务先锁定接口契约再分工。
- 多工在工单/留言板显式声明 `depends_on`、`owned_paths`（同路径单写者）和 `interface_contract`。下游直接内联前序侦察给出的路径、行号与契约。

## 派工

需求明确后直接给出简短、自包含工单：目标、约束、已知事实和验收标准。附加适用的共享技能（`~/.gemini/config/skills/*` 已软链至 `~/.codex/skills/*`）时，写 `技能：$<skill-name>`。传入 Worker 的共享技能严禁递归调用 `/codex-worker`、`/dsh-worker` 或 `/swarm` 调度器。

在目标项目目录运行命令，根据任务调整 `--profile`、`--reasoning-effort` 和 `--sandbox`。非 Git 工作区加 `--skip-git-repo-check`。续跑用 `--resume`，或用 `--session-id <id>` 指定会话。

```sh
node ~/.gemini/config/plugins/codex-worker/bin/codex-dispatch.mjs single --profile luna --reasoning-effort high --sandbox workspace-write --cwd "$(pwd -P)" - <<'CODEX_WORK_ORDER'
Codex Worker [luna]: 用短标题替换此行末尾
结果：写明预期行为和复现条件。
范围：列出允许修改的路径、需要保留的行为与已知事实。
验收：列出必要验证命令及预期结果。
技能：若适用，加载并使用 $<skill-name>。
按工单直接完成并验证。最后按结构化回执汇报。
CODEX_WORK_ORDER
```

结构化回执（字段不可合并；`checks_not_run` 与 `checks_passed` 严格分开）：

```yaml
status: PASS | PARTIAL | BLOCKED
changed_files: []
scope_compliance: PASS | FAIL | N/A
checks_executed: []
checks_passed: []
checks_failed: []
checks_not_run: []
remaining_risks: []
blockers: []
```

终端调用仍在运行时等待同一进程完成。若权限或范围阻塞，交回 AGY；不得擅自扩大范围。

## Swarm 命令与边界

用户同时输入 `/swarm` 和 `/codex-worker`，或在 `/codex-worker` 中拆分多个独立子任务时，使用本节流程：共享留言板 `board.md`、持久命名子工、独立 `share` worktree、定点 `wake`、先 `land` 后 `kill`；子代理运行在 Codex 上。不调用原生 `swarm(action="add")`，除非用户显式点名某个子任务使用 Google/Claude。只输入 `/swarm` 时本 Skill 不加载。

```bash
# Bash/Zsh 数组语法
CDX=(node ~/.gemini/config/plugins/codex-worker/bin/codex-dispatch.mjs swarm)

# 一次性并发只读/独立任务：单次调用 init + add + 安全清理
"${CDX[@]}" run --cwd "$(pwd -P)" --title "短标题" --goal "一句话总目标" --reasoning-effort high --concurrency 3 --auto-kill - <<'WORKERS'
[
  {"name":"scout-a","profile":"luna","reasoningEffort":"high","sandbox":"read-only","workspace":"inherit","brief":"结果：...\n范围：..."},
  {"name":"scout-b","profile":"luna","reasoningEffort":"xhigh","sandbox":"read-only","workspace":"inherit","brief":"结果：...\n范围：..."}
]
WORKERS

# 多轮写作者任务：init + add；share 从 HEAD 检出，不含主工作区未提交或已暂存改动
SWARM_ID="codex-swarm-$(date +%s)"
"${CDX[@]}" init --swarm "$SWARM_ID" --cwd "$(pwd -P)" --title "短标题" --goal "一句话总目标"
# 跨引擎混编时另加 --board "$SHARED_BOARD"（两引擎指向同一仓外绝对路径）
"${CDX[@]}" add --swarm "$SWARM_ID" --concurrency 3 - <<'WORKERS'
[
  {"name":"scout","profile":"luna","reasoningEffort":"high","sandbox":"read-only","workspace":"inherit","brief":"结果：...\n范围：..."},
  {"name":"impl","profile":"terra","reasoningEffort":"medium","sandbox":"workspace-write","workspace":"share","brief":"结果：...\n范围：...\n验收：..."}
]
WORKERS

# 指定花名续聊/开新会话
"${CDX[@]}" wake --swarm "$SWARM_ID" --name impl -m "补齐边界条件并重跑验证。"
"${CDX[@]}" wake --swarm "$SWARM_ID" --name impl --fresh -m "开启新会话，保留 worktree。"

# 先导出审查，再应用并清理
"${CDX[@]}" land --swarm "$SWARM_ID" --name impl
"${CDX[@]}" land --swarm "$SWARM_ID" --name impl --apply --kill
"${CDX[@]}" kill --swarm "$SWARM_ID" --all
```

- JSON 目标可设 `"fresh": true`。`land` 默认导出完整快照；HEAD 漂移时审查后可显式用 `--allow-drift`，超大新增文件需 `--allow-large`。`--allow-drift` 仅跳过 HEAD SHA 检查，仍执行碰撞检查和 `git apply --check`；使用后复核受影响接口/依赖并重跑主仓验证。同路径主仓脏改动会阻止应用。
- `land --apply --kill` 合入后安全删除 worktree；`--kill` 必须与 `--apply` 同用，单独 `land --kill` 会报错且保留 worktree。空改动且 0 ahead commit 时也会清理并退出 0；有 ahead commit 仍拒绝。若已合入但清理失败，显示 `LANDED; KILL_FAILED: <worktreePath> (<reason>)`；代码已落地，勿重试 land。
- `kill` 默认拒绝删除未安全落地的改动或提交；确认丢弃后才用 `--force`。`prune --swarm "$SWARM_ID" --stale --max-age-hours 24 --dry-run` 预览，移除 `--dry-run` 执行；脏或 ahead worktree 会跳过。
- 跨引擎混编可用 `--board "$SHARED_BOARD"` 指向同一绝对路径留言板：例如 DSH workspace-write 实现 → Codex read-only 审查 → DSH `land --apply` → 主仓验证。`status --swarm "$SWARM_ID"` 查看花名册/留言板；`post --swarm "$SWARM_ID" -m "..."` 发布契约更新。

## 验收

验收分级并按证据判断：

- **L0（机械/文档/小改）**：检查范围合规和测试摘要。
- **L1（常规修复/实现）**：检查关键 diff、范围合规和验证证据。
- **L2（核心架构/并发/高风险）**：独立复验，或派异构只读 Worker 审查。

share worktree 写入任务严格按此顺序：子工作区审查（`land` 导出 diff / 只读预审）→ 主仓状态检查 → `land --apply`（或 `--apply --kill`）→ 主仓集成验证 → 安全清理（`kill`）。

单项具体失败时，附失败证据并收窄范围，最多 `wake` / `--resume` 补做一次。仅明确复杂度阻塞才升档；仍阻塞时交回用户。验收检查结构化回执中的范围、通过/失败/未运行检查和剩余风险。
