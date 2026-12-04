---
name: codex-worker
description: 用户显式调用 Codex Worker 时，由 Gemini 把已澄清的编码任务交给本机 Codex 的 luna、terra 或 sol Profile，并亲自验收。
disable-model-invocation: true
---

# Codex Worker

只在用户显式运行 `/codex-worker:codex-worker` 或 `/codex-worker` 时执行。Gemini 负责澄清需求、选档、准备工单和验收。Codex 负责完成工单指定的工作并运行最小验证。

## 派工前

先读项目约定、相关文件和当前改动。把工单压缩为短标题、预期结果、允许修改的路径、必须保留的行为、可执行的验收命令。只附与验收直接相关的复现信息和代码位置。影响验收或修改范围的歧义由 Gemini 向用户确认。
若任务匹配本机共享 Skill（`~/.gemini/config/skills/*` 已软链至 `~/.codex/skills/*`），在工单中附上 `技能：$<skill-name>`，指示 Codex 按该 Skill 执行。

| Profile | 默认推理强度 | 适用范围 |
| --- | --- | --- |
| `luna` | `high`（复杂审计/疑难单点可用 `xhigh`） | 单点修复、明确的小改动、补指定测试、独立代码审查。范围清楚时优先选这一档。 |
| `terra` | 至少 `medium`（复杂实现用 `high`） | 中等复杂度实现、需要视觉判断的工作，或多个已定位文件之间的小范围联动。 |
| `sol` | `high` / `xhigh` | 已缩小范围的疑难诊断、接口行为复杂的修改，或前一档留下明确且需要更深推理的阻塞。 |

用户显式指定档位时用该档。其余情况选足以一次通过验收的档位：**宁可给足 Codex 推理强度一次做对，也不要降档导致漏检、返工而增加 AGY 往返轮次**。通过 `-p` 加载现有 Profile，并可用 `--reasoning-effort <low|medium|high|xhigh>`（简写 `--effort`）覆盖推理强度；仅极简单的机械检索才考虑 `low`。

## 节省 Token 原则

- **单点任务优先用 `single`**：能用一个子工解决的，不要拉起 `swarm`。
- **一次性并发任务优先用 `swarm run --auto-kill`**：把 `init + add + kill` 合并为 **1 次** CLI 调用，减少 Antigravity 侧往返与上下文重发。
- **工单自包含**：把目标、路径与验收直接写进 `brief`，避免子工额外多跑一轮去读 `board.md`；避免无意义的 `status` 轮询。

## 执行

在目标项目目录运行下面的命令，根据任务调整 `--profile`、`--reasoning-effort` 和 `--sandbox`。非 Git 工作区加 `--skip-git-repo-check`。续跑加 `--resume`，会按当前会话和目录自动查找 sessionId；也可用 `--session-id <id>` 指定会话。

```sh
node ~/.gemini/config/plugins/codex-worker/bin/codex-dispatch.mjs single --profile luna --reasoning-effort high --sandbox workspace-write --cwd "$(pwd -P)" - <<'CODEX_WORK_ORDER'
Codex Worker [luna]: 用短标题替换此行末尾
结果：写明预期行为和复现条件。
范围：列出允许修改的路径、需要保留的行为与现有改动。
验收：列出要运行的最小验证命令及预期结果。
技能：若适用，加载并使用 $<skill-name>（~/.codex/skills/<skill-name>/SKILL.md）。
按工单直接完成并验证。把其它代理、提交和发布留给 Gemini。最后只回报改动路径、实际执行的检查和阻塞（15 行内）。
CODEX_WORK_ORDER
```

终端调用仍在运行时等待同一进程完成。若需要扩大权限或修改范围，先把具体阻塞交回 Gemini。保留已有工作区改动。

### 完整复刻原生 Swarm（`swarm`）

- **联动规则**：当用户**同时输入 `/swarm` 和 `/codex-worker`**（如 `/swarm /codex-worker ...`），或在 `/codex-worker` 中拆分多个独立子任务时，统一走本模式——**流程与原生 `/swarm` 完全一致（共享留言板 `board.md` + 持久花名子工 + 独立 `share` worktree + 定点 `wake` 续聊 + 先 `land` 后 `kill`），唯一区别是子代理全部运行在 Codex 上**，不调用原生 `swarm(action="add")`（除非用户显式点名某个子任务用 Google/Claude）。只输入 `/swarm` 时本 skill 不加载，仍走原生模型 swarm。

```sh
CDX=(node ~/.gemini/config/plugins/codex-worker/bin/codex-dispatch.mjs swarm)

# 0. 一次性并发只读/独立任务（推荐）：单次调用完成 init + add + 安全清理，省去多次往返
"${CDX[@]}" run --cwd "$(pwd -P)" --title "短标题" --goal "一句话总目标" --reasoning-effort high --concurrency 3 --auto-kill - <<'WORKERS'
[
  {"name": "scout-a", "profile": "luna", "reasoningEffort": "high", "sandbox": "read-only", "workspace": "inherit", "brief": "结果：...\n范围：..."},
  {"name": "scout-b", "profile": "luna", "reasoningEffort": "xhigh", "sandbox": "read-only", "workspace": "inherit", "brief": "结果：...\n范围：..."}
]
WORKERS

# 多轮写作者 Swarm（需要 wake / land 审查时使用 init + add）：
# 1. 初始化 Swarm（单引擎省略 --board 默认建在 ~/.codex/swarms/$SWARM_ID/board.md；跨引擎混编可传 --board "$SHARED_BOARD" 复用同一绝对路径，切勿放进目标 Git 仓库内）
SWARM_ID="codex-swarm-$(date +%s)"
"${CDX[@]}" init --swarm "$SWARM_ID" --cwd "$(pwd -P)" --title "短标题" --goal "一句话总目标"

# 2. 并发招募命名子工（读者 workspace="inherit"，写作者 workspace="share" 获持久独立 worktree；可按需在 JSON 中指定 "reasoningEffort"）
"${CDX[@]}" add --swarm "$SWARM_ID" --concurrency 3 - <<'WORKERS'
[
  {"name": "scout", "profile": "luna", "reasoningEffort": "high", "sandbox": "read-only", "workspace": "inherit", "brief": "结果：...\n范围：..."},
  {"name": "impl", "profile": "terra", "reasoningEffort": "medium", "sandbox": "workspace-write", "workspace": "share", "brief": "结果：...\n范围：...\n验收：..."}
]
WORKERS

# 3. 按花名定点唤醒续聊（按 thread_id 精准续跑，保留完整上下文与独立 worktree）
"${CDX[@]}" wake --swarm "$SWARM_ID" --name impl -m "评审发现边界条件 X 未处理，请补齐测试并重跑验证。"

# 4. 先导出审查；确认主仓状态后一步合入并安全清理 worktree
"${CDX[@]}" land --swarm "$SWARM_ID" --name impl
"${CDX[@]}" land --swarm "$SWARM_ID" --name impl --apply --kill
"${CDX[@]}" kill --swarm "$SWARM_ID" --all   # 多工或需统一清理时使用
```

- `wake --swarm "$SWARM_ID" --name impl --fresh -m "..."` 开启新会话并保留 worktree；JSON 目标可设置 `"fresh": true`。
- `land` 默认只导出完整快照；主仓 HEAD 漂移时须审查后显式加 `--allow-drift`，超大新增文件须显式加 `--allow-large`。同路径的主仓脏改动会阻止应用。
- `land --apply --kill` 合入成功后安全删除 worktree；`--kill` 必须与 `--apply` 同用（单独 `land --kill` 会报错且保留 worktree）。空改动且 0 ahead commit 时也会直接清理并退出 0；若有 ahead commit 仍拒绝。若已合入但清理失败，会输出 `LANDED; KILL_FAILED: <worktreePath> (<reason>)` 并保留 worktree，此时代码已落地，勿重试 land。
- `kill` 默认拒绝删除未安全落地的改动或提交；仅在确认丢弃后使用 `--force`。`prune --swarm "$SWARM_ID" --stale --max-age-hours 24 --dry-run` 可预览超龄清理，去掉 `--dry-run` 执行；脏或超前的 worktree 会跳过。
- 跨引擎预审：DSH 以 workspace-write 实现 → Codex 以 read-only 审阅 diff、逻辑与静态检查 → DSH 执行 `land --apply` → 主仓全局跑测。两引擎通过 `--board` 指向同一个绝对路径共享留言板。
- 随时可用 `"${CDX[@]}" status --swarm "$SWARM_ID"` 查看花名册/留言板，或 `"${CDX[@]}" post --swarm "$SWARM_ID" -m "..."` 向共享留言板发布契约更新。

## 验收

Gemini 检查实际 diff、允许修改的路径和验收结果（`swarm` 写作者修改先经 `land --apply` 合入主工作区并补跑验证，最后再 `kill --all` 清理 worktree）。通过后回报改动和验证。若验收有一处具体未通过，用 `wake`（或单工 `resume`）补齐失败证据并收窄范围最多再派一次；只有遇到明确复杂度阻塞时才升档。失败或仍需扩大范围时，把结果和阻塞交回用户。
