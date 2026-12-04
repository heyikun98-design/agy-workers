---
name: dsh-worker
description: 用户显式调用 DSH Worker 时，由 Antigravity 做规划与验收闭环，以单工或原生同款 Swarm（共享留言板 + 持久花名子工 + 独立 worktree）把任务交给本机 DeepSeek（V4 Flash / V4 Pro），最大限度省 AGY token。
disable-model-invocation: true
---

# DSH Worker (DeepSeek V4 Flash / V4 Pro)

只在用户显式调用 `/dsh-worker`（或 `/dsh-worker:dsh-worker`）时执行。分工原则：**Gemini 负责清晰规划、边界契约与验收闭环，DeepSeek 负责重度阅读、编码、排错与并行协作**。

## 1. 选档：模型（`tier`）与思维度（`effort`）

| `tier` | `effort` | 适用场景 |
| --- | --- | --- |
| `flash`（默认，`deepseek-flash`） | `low` | 只读代码检索、日志定位、批量总结、简单机械改动 |
| `flash`（默认，`deepseek-flash`） | `high` | 常规主力档：多文件实现、重构、排错与测试修复 |
| `flash`（默认，`deepseek-flash`） | `max` | 复杂逻辑实现、深层 bug 排查、多文件联动推理 |
| `pro`（`deepseek-v4-pro`，严格克制） | `high` / `max` | **仅限高难度任务**：复杂架构重构、疑难根因定位、硬核算法，或 `flash/max` 明确受阻后升级攻坚 |

## 2. 派工前规划（关键）

不要预先通读全仓大文件，但派工前必须把 4 件事定死：
1. **目标与预期行为**（明确结果/产出物）
2. **范围与硬边界**（允许修改的路径、需保留的行为）
3. **关键规划 / 接口契约**（多工协作时发到共享留言板对齐）
4. **可执行验收命令与闭环回执**（跑哪些验证命令、回报控制在 15 行内、禁止 `git commit`）

## 3. 执行方式（`~/.gemini/config/plugins/dsh-worker/bin/dsh-dispatch.mjs`）

### 模式 A：单工执行（`single`）
单独调用 `/dsh-worker` 处理单个任务时使用：

```sh
node ~/.gemini/config/plugins/dsh-worker/bin/dsh-dispatch.mjs single \
  --cwd "$(pwd -P)" --mode workspace-write --tier flash --effort high - <<'DSH_WORK_ORDER'
目标：...
范围：...
规划：...
验收：...
回报要求：1) 改动路径或结论 2) 实际执行的验收命令与结果 3) 阻塞（无则写无），15 行内。不要提交 git。
DSH_WORK_ORDER
```

续跑时在 `single` 后添加 `--resume`，自动按当前 conversationId 和 cwd 查找最近的单工 sessionId；无会话 ID 时只匹配同目录且没有会话归属的记录；也可用 `--conversation <id>` 指定会话或用 `--session-id <id>` 指定 session。

### 模式 B：完整复刻原生 Swarm（`swarm`）
- **联动规则**：当用户**同时输入 `/swarm` 和 `/dsh-worker`**（如 `/swarm /dsh-worker ...`），或在 `/dsh-worker` 中拆分并行任务时，统一走本模式——**流程与原生 `/swarm` 完全一致，唯一区别是子代理全部运行在 DeepSeek 上**（不调用原生 `swarm(action="add")` 启动 AGY 子代理，除非用户显式点名某个子任务用 Google/Claude）。
- 只输入 `/swarm` 不提 `/dsh-worker` 时本 skill 不加载，走原生模型 swarm。

标准四步闭环（`init → add → wake → land → kill`）：

- **省 token**：一次性独立并发任务优先用 `swarm run --auto-kill`，把 `init + add + 安全清理` 合并为 **1 次** CLI 调用；工单自包含目标/路径/验收，避免子工额外读 `board.md`，也不要无意义轮询 `status`。
- 需要 `wake` 续聊或 `land` 审查时，仍走下方标准四步。

```sh
DSH=(node ~/.gemini/config/plugins/dsh-worker/bin/dsh-dispatch.mjs swarm)

# 0. 一次性并发（只读/独立任务，推荐）：单次调用完成 init + add + 安全清理
"${DSH[@]}" run --cwd "$(pwd -P)" --title "短标题" --goal "一句话总目标" --concurrency 3 --auto-kill - <<'WORKERS'
[
  {"name": "scout-a", "tier": "flash", "effort": "low", "mode": "read-only", "workspace": "inherit", "brief": "目标：...\n范围：..."},
  {"name": "impl", "tier": "flash", "effort": "high", "mode": "workspace-write", "workspace": "share", "brief": "目标：...\n范围：...\n验收：..."}
]
WORKERS

# 多轮写作者 Swarm（需要 wake / land 审查时使用 init + add）：
# 1. 初始化 Swarm（单引擎默认建在 ~/.dsh/swarms/$SWARM_ID/board.md；跨引擎混编传 --board "$SHARED_BOARD" 指向另一方 board.md，切勿放进目标 Git 仓库内）
SWARM_ID="dsh-swarm-$(date +%s)"
"${DSH[@]}" init --swarm "$SWARM_ID" --cwd "$(pwd -P)" --title "短标题" --goal "一句话总目标"

# 2. 并发招募命名子工（读者 workspace="inherit"，写作者 workspace="share" 获持久独立 worktree）
"${DSH[@]}" add --swarm "$SWARM_ID" --concurrency 3 - <<'WORKERS'
[
  {"name": "scout", "tier": "flash", "effort": "low", "mode": "read-only", "workspace": "inherit", "brief": "目标：...\n范围：..."},
  {"name": "api", "tier": "flash", "effort": "high", "mode": "workspace-write", "workspace": "share", "brief": "目标：...\n范围：...\n验收：..."}
]
WORKERS

# 3. 按花名定点唤醒续聊（保留完整会话记忆与独立 worktree）
"${DSH[@]}" wake --swarm "$SWARM_ID" --name api -m "评审发现边界条件 X 未处理，请补齐测试并重跑验证。"

# 4. 先合入再清理（切勿未 land 就 kill！）
"${DSH[@]}" land --swarm "$SWARM_ID" --name api
"${DSH[@]}" land --swarm "$SWARM_ID" --name api --apply --kill
"${DSH[@]}" kill --swarm "$SWARM_ID" --all   # 多工或需统一清理时使用
```

- 随时可用 `"${DSH[@]}" status --swarm "$SWARM_ID"` 查看花名册/留言板，或 `"${DSH[@]}" post --swarm "$SWARM_ID" -m "..."` 向共享留言板发布契约更新。

- `wake --swarm "$SWARM_ID" --name api --fresh -m "..."` 清空会话但保留 worktree；JSON 目标也可设置 `"fresh": true`。
- `land` 默认只导出快照，`--apply` 检查主仓漂移和路径冲突；确需尝试漂移时使用 `--allow-drift`，超过新文件大小限制时使用 `--allow-large`。默认 `kill` 只清理无修改或与已应用回执一致的 worktree，`--force` 会丢弃未落地工作。
- `land --apply --kill` 合入成功后安全删除 worktree；`--kill` 必须与 `--apply` 同用（单独 `land --kill` 会报错且保留 worktree）。空改动且 0 ahead commit 时也会直接清理并退出 0；若有 ahead commit 仍拒绝。若已合入但清理失败，会输出 `LANDED; KILL_FAILED: <worktreePath> (<reason>)` 并保留 worktree，此时代码已落地，勿重试 land。
- `"${DSH[@]}" prune --swarm "$SWARM_ID" --stale --max-age-hours 24 --dry-run` 预览清理，去掉 `--dry-run` 执行；脏或超前 worktree 会跳过。
- 跨引擎混编：DSH 以 workspace-write 实现 → Codex 以 read-only 审查 diff、逻辑和静态检查 → DSH 使用 `land --swarm "$SWARM_ID" --name api --apply` → 主仓全局跑测。两个 swarm 的 `init --board` 指向同一绝对路径。

## 4. 验收与产出闭环

- 核对回执中的验收命令与 `diff --stat` 是否在允许范围内；高风险改动做局部抽查，不把全量文件读回 AGY。
- 写作者修改经 `land --apply` 合入主工作区后，按需跑一次全局验证，最后再 `kill --all` 清理临时 worktree。
- 失败时优先用 `wake` 定点补充错误证据（必要时在 `wake` 时附带升档 `--tier`/`--effort`），最多重试一次，仍阻塞则交回用户。
