---
name: codex-worker
description: 用户显式调用 Codex Worker 时，由 Gemini 把已澄清的编码任务交给本机 Codex 的 luna、terra 或 sol Profile，并亲自验收。与 /swarm 同时调用时覆盖原生 Swarm，改用 codex-dispatch.mjs swarm 在本地 Codex 上运行全部子工。
disable-model-invocation: true
---

# Codex Worker

## 路由与职责

仅用户显式调用 `/codex-worker` 或 `/codex-worker:codex-worker` 时执行。同时出现 `/codex-worker` 与 `/swarm` 时，严禁调用原生 `swarm(...)`（含 add/title/status），严禁加载 `native_swarm`、`swarm_pane`、`swarm_monitor`、`swarm_narrator`，也不得用原生 Gemini Swarm 子工套壳运行 Codex CLI；仅用户显式指定某子任务使用 Google/Claude 时例外。并行子工使用 `codex-dispatch.mjs swarm`。派工前以磁盘最新本 `SKILL.md` 为准，不沿用旧会话缓存。

AGY 负责澄清、边界、路由与验收；Worker 负责检索、Git 状态、定位、实现和自测，保留已有改动。需求明确时默认零预读、直接派工；必要规划读取合为一轮并行调用。工单仅含目标、范围、已知事实、验收，不重复注入项目规则、源码或无关历史。Worker 自主闭环，遇权限、范围或关键需求阻塞交回。

同任务修复、补测优先 `wake` / `--resume`；不同任务、上下文失效或主仓大幅变更时新建会话或 `wake --fresh`。不同任务不得用仅按 conversationId + cwd 匹配的 `single --resume`。异常再展开日志；不得省略验证或降低必要推理强度。

## Profile

| Profile | 推理强度 | 场景 |
| --- | --- | --- |
| `luna` | `high`，疑难单点 `xhigh` | 单点修复、小改、指定测试、独立审查 |
| `terra` | 至少 `medium`，复杂实现 `high` | 中等实现、视觉判断、已定位的跨文件联动 |
| `sol` | `high` / `xhigh` | 疑难诊断、复杂接口、前档明确阻塞 |

用户指定档位优先；否则选足以一次通过的档位，只有极简单机械检索考虑 `low`。

### 具体模型

用户指定模型代或模型名时，使用账号和当前 Codex CLI 实际支持的完整模型标识，例如 `--profile terra --model gpt-6.2-terra`；swarm `add` / `run` 的 JSON 每项可写 `"model":"gpt-6.2-terra"`，也可用 `--model` 设置所有项的默认值，JSON 优先。`wake --name impl --model ...` 或 wake JSON 的 `model` 可覆盖已保存的模型；省略则继承，`--fresh` 也继承。`single --resume` 和可匹配本地记录的 `--session-id` 同样继承，可用 `--model` 覆盖。新任务省略时交由 profile / Codex 配置选择。状态和留言板记录的是显式模型，而非服务端确认的实际模型。

模型直接传给 Codex `-m`，不维护模型白名单，也不猜测 `6.1` / `6.2` 等代号对应的完整模型；无法确定时询问完整标识。显式模型覆盖所选 profile 的模型配置。侧栏 MODEL 区块仅含 Model 与 Effort 两行。Model 为单一分组选择器：Auto（按任务选档）、Profiles（default / luna / terra / sol，不可用项禁用）和 Models（本机 `models_cache.json` 可见模型及去重的 profile 模型，保留当前已保存但不在目录中的模型）。切换时一次提交互斥偏好：Auto 清空 profile/model 覆盖，Profile 清空 model，Model 将 profile 重置为 auto；Effort 独立保留。历史偏好同时设置 profile 与 model 时，按 `-m` 优先级回显 model。保存非 Auto 模型时优先于调用方模型及续接继承值，恢复 Auto 后重新使用调用方选择或续接继承值；若上次运行使用了锁定模型，续接仍会继承该已记录模型，除非调用方覆盖。Profile 和 Effort 强制偏好的底层优先级不变；“恢复 Auto”会一并重置三项。缓存列表不保证账号可用。模型是否存在或账号可用由 Codex/服务端决定。swarm 的 `-m` 保留给消息，模型一律使用 `--model`。


## 派工与并发

单任务默认 `single`（用于单文件、强依赖多文件或未定位问题）；同时并行派发 ≥2 个子工时（即使未显式写 `/swarm`）必须走 `codex-dispatch.mjs swarm`（`swarm run --auto-kill` 或 `init` + `add`），严禁并行拉起多个 `single`（`single` 无 `@name` 短名与 `board.md`，且会隐藏侧栏 BOARD）。多文件 ≠ 多独立任务：强依赖任务先锁定接口。多工明确 `depends_on`、`owned_paths`（同路径单写者）、`interface_contract`，下游复用前序路径、行号和契约。独立只读或无需隔离写入的一次性并行任务用 `swarm run --auto-kill`；持久写入、多轮续聊或交叉验证用 `init` + `add`，写作者用 `share` worktree。share 从 HEAD 检出，不含主仓未提交改动。

在目标目录执行，按工单调整选档与权限：

```bash
node ~/.gemini/config/plugins/codex-worker/bin/codex-dispatch.mjs single --profile luna --reasoning-effort high --sandbox workspace-write --cwd "$(pwd -P)" - <<'ORDER'
目标：...；范围：...；已知事实：...；验收：...
按结构化回执汇报。
ORDER
CDX=(node ~/.gemini/config/plugins/codex-worker/bin/codex-dispatch.mjs swarm)
SWARM_ID="codex-swarm-$(date +%s)"
"${CDX[@]}" init --swarm "$SWARM_ID" --cwd "$(pwd -P)" --title "标题" --goal "目标"
"${CDX[@]}" add --swarm "$SWARM_ID" - <<'WORKERS'
[{"name":"impl","profile":"terra","reasoningEffort":"medium","sandbox":"workspace-write","workspace":"share","brief":"目标：...；范围：...；验收：..."}]
WORKERS
"${CDX[@]}" land --swarm "$SWARM_ID" --name impl
"${CDX[@]}" land --swarm "$SWARM_ID" --name impl --apply --kill
```

跨引擎协作时双方 `init --board "$SHARED_BOARD"` 指向同一仓外绝对路径。共享技能可在工单写 `技能：$<skill-name>`，但严禁递归调用 `/codex-worker`、`/dsh-worker` 或 `/swarm` 调度器。

## 回执与验收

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

`checks_passed` 与 `checks_not_run` 严格分开，未执行不得算通过。L0（机械、文档、小改）检查范围和测试摘要；L1（常规实现）检查关键 diff、范围和验证证据；L2（架构、并发、高风险）独立复验或异构只读审查。

share 写入按序：子工作区审查（`land` 导出或只读预审）→ 主仓状态检查 → `land --apply`（可带 `--kill`）→ 主仓集成验证 → 安全清理。失败附证据并收窄范围，最多 `wake` / `--resume` 补做一次；复杂度阻塞才升档，仍阻塞交回。
