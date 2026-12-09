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

留在用户已授权的引擎内，用户指定档位或模型优先。否则按三类可观察信号选档：诊断歧义度（候选原因及证据缺口）、不变量/并发复杂度（须同时保持的约束和共享状态）、跨模块契约耦合度（接口影响面及联动依赖）。以一次通过验收为目标，不宣称已校准的通过概率；只有目标明确、验证直接的窄范围只读机械检索考虑 `low`。验收标准不清时先澄清需求，绝不升更强模型去猜。

### 具体模型

用户指定模型代或模型名时，使用账号和当前 Codex CLI 实际支持的完整模型标识，例如 `--profile terra --model gpt-6.2-terra`；swarm `add` / `run` 的 JSON 每项可写 `"model":"gpt-6.2-terra"`，也可用 `--model` 设置所有项的默认值，JSON 优先。`wake --name impl --model ...` 或 wake JSON 的 `model` 可覆盖已保存的模型；省略则继承，`--fresh` 也继承。`single --resume` 和可匹配本地记录的 `--session-id` 同样继承，可用 `--model` 覆盖。新任务省略时交由 profile / Codex 配置选择。状态和留言板记录的是显式模型，而非服务端确认的实际模型。

模型直接传给 Codex `-m`，不维护模型白名单，也不猜测 `6.1` / `6.2` 等代号对应的完整模型；无法确定时询问完整标识。显式模型覆盖所选 profile 的模型配置。侧栏 MODEL 区块仅含 Model 与 Effort 两行。Model 为单一分组选择器：Auto（按任务选档）、Profiles（default / luna / terra / sol，不可用项禁用）和 Models（本机 `models_cache.json` 可见模型及去重的 profile 模型，保留当前已保存但不在目录中的模型）。切换时一次提交互斥偏好：Auto 清空 profile/model 覆盖，Profile 清空 model，Model 将 profile 重置为 auto；Effort 独立保留。历史偏好同时设置 profile 与 model 时，按 `-m` 优先级回显 model。保存非 Auto 模型时优先于调用方模型及续接继承值，恢复 Auto 后重新使用调用方选择或续接继承值；若上次运行使用了锁定模型，续接仍会继承该已记录模型，除非调用方覆盖。Profile 和 Effort 强制偏好的底层优先级不变；“恢复 Auto”会一并重置三项。缓存列表不保证账号可用。模型是否存在或账号可用由 Codex/服务端决定。swarm 的 `-m` 保留给消息，模型一律使用 `--model`。


## 派工与并发

默认 1 个单工完成定位、实现和验证闭环，包括普通单点排错和未定位的单点问题。仅当直接写入会跨越未明确的范围、权限或跨子工接口边界时，先派 1 个只读诊断子工，在已授权的只读范围内收集证据后重评；诊断不能替代或补齐缺失的权限授权，写入仍须满足范围、权限和接口约束。

按阶段弹性从 1 扩到 N：独立只读广度探索、多维审查，或接口已锁定、权责清晰且语义独立的并行实现，才考虑多工。独立性不仅检查文件路径，还检查共享可变资源（schema、fixture、构建产物、运行态）；存在冲突时先隔离或串行。可以组合单工闭环、只读诊断、并行实现和审查阶段，不要求每个任务走全流程。选择最小有用批次，每批后按证据重评人数、阶段和选档；扩工须说明可观察收益，如覆盖不同证据源、独立风险维度或缩短独立任务的等待，不编造启动开销公式或套用固定比例阈值。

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

仅当用户明确授权覆盖双引擎时，才启用跨引擎协作；授权不要求字面同时输入两条命令，但规则中的建议本身不构成切换授权。实现与冷审互补是可选组合，不强制，也不作未经实测的跨引擎排名。跨引擎协作时双方 `init --board "$SHARED_BOARD"` 指向同一仓外绝对路径。共享技能可在工单写 `技能：$<skill-name>`，但严禁递归调用 `/codex-worker`、`/dsh-worker` 或 `/swarm` 调度器。

## 回执与验收

结构化回执不超过 15 行；常规任务只返紧凑回执，回执与原始证据分离。需佐证关键决策时，引用原始文件路径/行号或完整输出指针（`Output: <path>`）；下游直接读取原件，不经 Coordinator 传话压缩。未执行的检查不得记为通过：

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

`checks_passed` 与 `checks_not_run` 严格分开，未执行不得算通过。L0（机械、文档、小改）检查范围和测试摘要；L1（常规实现）检查关键 diff、范围和验证证据；L2（架构、并发、高风险）独立复验或只读审查；异构审查仅在用户已授权双引擎时选用。

share 写入按序：子工作区审查（`land` 导出或只读预审）→ 主仓状态检查 → `land --apply`（可带 `--kill`）→ 主仓集成验证 → 安全清理。失败附原始证据，先按阻塞类型恢复：

- 缺需求或验收标准：补齐工单，必要时向用户澄清。
- 环境、权限或嵌套沙箱：在授权范围内修环境；缺权限时交回获取授权，不能靠升档绕过。
- 429 或额度：停止增加并发，按服务状态处理限流或额度问题。
- 超时：先区分卡死还是范围过大，再决定重试或拆小范围。
- 仅需求清晰但出现明确推理卡死时，才考虑在已授权引擎内升档；用户指定档位仍优先。

同一任务最多 1 次自主补做，优先 `wake` / `--resume`；仍阻塞则附证据与下一步交回。切换引擎或新开会话不得重置补做次数。
