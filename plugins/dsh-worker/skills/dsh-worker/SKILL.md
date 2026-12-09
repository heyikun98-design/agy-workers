---
name: dsh-worker
description: 用户显式调用 DSH Worker 时，由 Antigravity 做规划与验收闭环；与 /swarm 同时调用时覆盖原生 Swarm，改用 dsh-dispatch.mjs swarm 在本地 DeepSeek 上运行全部子工（除非用户显式指定子任务使用 Google/Claude）。
disable-model-invocation: true
---

# DSH Worker

## 路由与职责

仅用户显式调用 `/dsh-worker` 或 `/dsh-worker:dsh-worker` 时执行。同时出现 `/dsh-worker` 与 `/swarm` 时，严禁调用原生 `swarm(...)`（含 add/title/status），严禁加载 `native_swarm`、`swarm_pane`、`swarm_monitor`、`swarm_narrator`，也不得用原生 Gemini Swarm 子工套壳调用 DSH CLI；仅用户显式指定某子任务使用 Google/Claude 时例外。并行子工使用 `dsh-dispatch.mjs swarm`。派工前以磁盘最新本 `SKILL.md` 为准，不沿用旧会话缓存。

AGY 负责澄清、边界、路由与验收；Worker 负责检索、Git 状态、定位、实现和自测，保留已有改动。需求明确时默认零预读、直接派工；必要规划读取合为一轮并行调用。工单仅含目标、范围、已知事实、验收，不重复注入项目规则、源码或无关历史。Worker 自主闭环，遇权限、范围或关键需求阻塞交回。

同任务修复、补测优先 `wake` / `--resume`；不同任务、上下文失效或主仓大幅变更时新建会话或 `wake --fresh`。不同任务不得用仅按 conversationId + cwd 匹配的 `single --resume`。异常再展开日志；不得省略验证或降低必要推理强度。

## 选档

| tier | effort | 场景 |
| --- | --- | --- |
| `flash`（默认） | `low` | 仅目标明确、验证直接的窄范围只读检索、查找、日志定位 |
| `flash` | `high` | 一般性总结、简单机械改动、常规多文件实现、重构、排错和测试修复 |
| `flash` | `max` | 复杂逻辑、深层 bug、多文件联动推理 |
| `pro` | `high` / `max` | 高难架构、疑难根因、算法，或 `flash/max` 明确受阻 |

留在用户已授权的引擎内，用户指定档位或模型优先；模型须遵守下述 CLI 能力限制。否则按三类可观察信号选档：诊断歧义度（候选原因及证据缺口）、不变量/并发复杂度（须同时保持的约束和共享状态）、跨模块契约耦合度（接口影响面及联动依赖）。以一次通过验收为目标，不宣称已校准的通过概率，关键任务不得为省额度降档。`flash/low` 仅限表中的窄范围只读任务，探索性根因诊断不默认用 `low`。验收标准不清时先澄清需求，绝不升更强模型去猜。

当前 dsh headless CLI 没有直接的模型参数；本插件的 `tier` 选择预设补丁。`single --patch <文件>` 可追加 dsh 配置补丁（可用 `agent-default-model` 的 `config.model`，以及匹配的 provider），需自行确认当前安装及账号支持；补丁在预设补丁之后应用。swarm 不支持传递自定义模型或补丁，也不会在 wake 中继承它们，因此不要使用 `--model` 或 JSON `model`。不同模型的可用性与会话续接行为尚未验证。


## 派工与并发

默认 1 个单工完成定位、实现和验证闭环，包括普通单点排错和未定位的单点问题。仅当直接写入会跨越未明确的范围、权限或跨子工接口边界时，先派 1 个只读诊断子工，在已授权的只读范围内收集证据后重评；诊断不能替代或补齐缺失的权限授权，写入仍须满足范围、权限和接口约束。

按阶段弹性从 1 扩到 N：独立只读广度探索、多维审查，或接口已锁定、权责清晰且语义独立的并行实现，才考虑多工。独立性不仅检查文件路径，还检查共享可变资源（schema、fixture、构建产物、运行态）；存在冲突时先隔离或串行。可以组合单工闭环、只读诊断、并行实现和审查阶段，不要求每个任务走全流程。选择最小有用批次，每批后按证据重评人数、阶段和选档；扩工须说明可观察收益，如覆盖不同证据源、独立风险维度或缩短独立任务的等待，不编造启动开销公式或套用固定比例阈值。

工单四段：`目标`（预期产出）、`范围`（可改路径及须保留行为）、`已知事实`（路径、行号、契约、依赖；无则写无）、`验收`（命令及预期）。单任务默认 `single`（用于单文件、强依赖多文件或未定位问题）；同时并行派发 ≥2 个子工时（即使未显式写 `/swarm`）必须走 `dsh-dispatch.mjs swarm`（`swarm run --auto-kill` 或 `init` + `add`），严禁并行拉起多个 `single`（`single` 无 `@name` 短名与 `board.md`，且会隐藏侧栏 BOARD）。多文件 ≠ 多独立任务：强依赖任务先锁接口；多工明确 `depends_on`、`owned_paths`（同路径单写者）、`interface_contract`，下游复用前序路径、行号和契约。

独立只读或无需隔离写入的一次性并行任务用 `swarm run --auto-kill`；持久写入、多轮续聊或交叉验证用 `init` + `add`，写作者用 `share` worktree。share 从 HEAD 检出，不含主仓未提交改动。在目标目录执行，按工单调整选档与权限：

```bash
node ~/.gemini/config/plugins/dsh-worker/bin/dsh-dispatch.mjs single --cwd "$(pwd -P)" --mode workspace-write --tier flash --effort high - <<'ORDER'
目标：...
范围：...
已知事实：...
验收：...
按结构化回执汇报。
ORDER
DSH=(node ~/.gemini/config/plugins/dsh-worker/bin/dsh-dispatch.mjs swarm)
SWARM_ID="dsh-swarm-$(date +%s)"
"${DSH[@]}" init --swarm "$SWARM_ID" --cwd "$(pwd -P)" --title "标题" --goal "目标" --board "$SHARED_BOARD"
"${DSH[@]}" add --swarm "$SWARM_ID" - <<'WORKERS'
[{"name":"impl","tier":"flash","effort":"high","mode":"workspace-write","workspace":"share","brief":"目标：...；范围：...；已知事实：...；验收：..."}]
WORKERS
"${DSH[@]}" land --swarm "$SWARM_ID" --name impl
"${DSH[@]}" land --swarm "$SWARM_ID" --name impl --apply --kill
```

仅当用户明确授权覆盖双引擎时，才启用跨引擎协作；授权不要求字面同时输入两条命令，但规则中的建议本身不构成切换授权。实现与冷审互补是可选组合，不强制，也不作未经实测的跨引擎排名。上例 `--board` 用于跨引擎协作，双方 `init --board "$SHARED_BOARD"` 指向同一仓外绝对路径；单引擎可省略。共享技能可在工单写 `技能：$<skill-name>`，但严禁递归调用 `/codex-worker`、`/dsh-worker` 或 `/swarm` 调度器。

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

`checks_passed` 与 `checks_not_run` 严格分开；PARTIAL/BLOCKED 说明阻塞与下一步。L0（机械、文档、小改）检查范围和测试摘要；L1（常规实现）检查关键 diff、范围和验证证据；L2（架构、并发、高风险）独立复验或只读审查；异构审查仅在用户已授权双引擎时选用。

share 写入按序：子工作区审查（`land` 导出或只读预审）→ 主仓状态检查 → `land --apply`（可带 `--kill`）→ 主仓集成验证 → 安全清理。失败附原始证据，先按阻塞类型恢复：

- 缺需求或验收标准：补齐工单，必要时向用户澄清。
- 环境、权限或嵌套沙箱：在授权范围内修环境；缺权限时交回获取授权，不能靠升档绕过。
- 429 或额度：停止增加并发，按服务状态处理限流或额度问题。
- 超时：先区分卡死还是范围过大，再决定重试或拆小范围。
- 仅需求清晰但出现明确推理卡死时，才考虑在已授权引擎内升档；用户指定档位仍优先。

同一任务最多 1 次自主补做，优先 `wake` / `--resume`；仍阻塞则附证据与下一步交回。切换引擎或新开会话不得重置补做次数。
