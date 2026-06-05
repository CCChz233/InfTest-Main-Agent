# InfTest 主 Agent 多设备并行队列调度设计

> 日期：2026-06-01  
> 状态：**已实现（P0+P1）**  
> 关联：[InfTest_主Agent接口未实现项清单 §2.5](./InfTest_主Agent接口未实现项清单.md#25-测试用例下发重启) · [InfTest_主Agent状态机SkillHook设计](./InfTest_主Agent状态机SkillHook设计.md)

---

## 1. 背景与目标

### 1.1 现状（2026-06-01 更新）

**已实现 `device_parallel` 模式**（env `INFTEST_CASE_QUEUE_MODE=device_parallel`）。默认仍为 `serial`。

串行模式（默认）下，一个 `exec_id` 对应 **一个串行队列**（`execution/case_queue.json`，`mode: "serial"`）：

- **COORDINATE（一次）**：设备调度 Adapter 读 `device_agent/devices.json`，轮询把 case 绑到设备，写入 `device_scheduling/device_case_bind.json`（及 `.full.json` 备份）。
- **EXECUTING（串行）**：`ExecutionSkill` 循环 `nextPendingCase` → 切片 bind → `await invoke` 执行 Agent → 合并 `case_result` → 逐条 proxy 上报。

多台设备已在绑定阶段分配，但 **任意时刻只有 1 条 case 在执行**，其余设备空闲。例如 2 台设备、3 条等长用例时，总耗时约为 **3T**，设备利用率约 **50%**。

### 1.2 目标

由 **主 Agent 担任编排器（Orchestrator）**，在 EXECUTING 阶段：

1. **按设备并行**：每台设备同时最多跑 1 条 case；不同设备上的 pending case 可同时 invoke。
2. **提升设备利用率**：在 case 数 ≥ 设备数 **且 COORDINATE 绑定较均衡** 时，总耗时趋近 **各设备队列长度最大值 × 单条耗时**（见 §4.4；绑定倾斜时 EXECUTING 无法补救）。
3. **保持现有上报契约**：每条 case 仍为 **执行中（RUNNING）→ 结果（SUCCESS/FAILED）+ 该条中间产物**；不在队列结束时合并上报全部 cases。
4. **execute Agent 仍为 Worker**：继续「单 case + 单 device bind → run_API.py」，不将调度职责下沉到 execute Agent 内部 `parallel_runner`（本方案首选路径）。

### 1.3 非目标（本设计不做）

- 单台设备上并行跑多条 case（ADB / execute Agent 按设备 `inflight` 模型不支持）。
- 修改 proxy / 后端 `UpdateTaskStatusRequest` 字段契约。
- 替换 COORDINATE 阶段设备发现逻辑（仍一次绑定，EXECUTING 只消费 bind 结果）。
- 第一期不做「failed-only 重试 API / 按 case 独立文件落盘」以外的报告阶段改造。

---

## 2. 架构原则

```text
StateMachine / StatefulRunner   → 阶段流转（EXECUTING 进/出）
ExecutionSkill + Scheduler      → 队列 + 设备占用 + 并行度决策（新增调度层）
caseExecutionReporter           → 逐 case proxy 上报（沿用）
SubAgentAdapter                 → 多路 test_executor 子进程（需扩展）
execute Agent (run_API.py)      → 单 device 单 case 执行（不变）
```

主 Agent **决定**：

- 哪些 `(case_id, device_id)` 现在可以启动；
- 并发上限；
- case 完成/失败后如何更新队列、释放设备、是否继续调度。

execute Agent **只执行** 主 Agent 下发的单次 invoke，不参与队列与上报策略。

---

## 3. 与现网行为对比

| 维度 | 现网（serial） | 目标（device-parallel） |
|------|----------------|-------------------------|
| 队列模式 | `mode: "serial"` | `mode: "device_parallel"`（**默认仍 serial**，见 §9 灰度开关） |
| 同时 invoke 数 | 1 | `min(空闲设备数, pending 可调度数, max_concurrency)` |
| 设备占用 | 隐式（串行即独占） | 显式 `device_id → case_id` 映射 |
| `case_result.json` | 全局单文件，每轮覆盖 | **每 case 独立路径**，避免并行写冲突 |
| SubAgent 进程 key | `taskId:test_executor` | `taskId:test_executor:caseId`（或 deviceId） |
| 队列结束上报 | 已跳过合并 telemetry | 仍跳过；仅 finishPartial PAUSED（可选） |
| 失败继续 | `INFTEST_CASE_QUEUE_FAIL_FAST` 默认 false | 沿用；单 case 失败不阻塞其他 **设备** 上的 case |

---

## 4. 调度模型

### 4.1 核心约束

1. **一设备一路**：同一 `device_id` 同时最多 1 条 case 为 `running`。
2. **绑定不可变**：case 的设备在 COORDINATE 后固定，EXECUTING **Scheduler 不得改绑**（与现 `device_case_bind.full.json` 一致）。并行度上界因此 **完全由 COORDINATE 的分配决定**（见 §4.4）。
3. **并发上限**：

```text
max_parallel = min(
  在线/已绑定设备数,
  plan_config.device_schedule_info.max_schedule_device_num,
  plan_config.case_execution_info.max_concurrency,
  plan_config.included_worker_nums,   // 可选，与文档对齐
  env 覆盖项
)
```

默认建议：**以设备数为硬上限**，`max_concurrency` 为软上限（防止过多 subprocess）。

### 4.2 调度算法（主 Agent 内）

**循环继续条件（必须同时满足才 finalize）：**

```text
shouldContinue =
  !TERMINATED
  && (existsPending(queue) || runningTasks.size > 0)
```

仅当 `shouldContinue === false` 时，在 finalize 之前 **必须** `await Promise.all([...runningTasks.values()])`（drain 所有 in-flight worker），确保最后一条 case 已完成 RUNNING/RESULT 上报与 merge 后再写最终产物。

**反例（错误写法）**：若循环条件仅为「存在 pending」，则在 SM01:[a,c]、SM02:[b]、maxParallel=2 场景下，pick 并 spawn c 后 pending 已空、但 c 仍在 running → 会提前 finalize，在 c 的 RESULT 上报前结束队列。

```mermaid
flowchart TD
  start[ExecutionSkill.runQueuedExecution] --> load[加载 queue + fullBind + plan_config]
  load --> loop{shouldContinue? pending 或 running 且未 TERMINATED}
  loop -->|否| drain["await Promise.all(runningTasks)"]
  drain --> finalize[写 case_result.json 快照 + summary，返回 SkillResult]
  loop -->|是| pick[Scheduler.pickRunnableCases]
  pick --> empty{可调度列表为空?}
  empty -->|是| wait[await Promise.race runningTasks]
  wait --> loop
  empty -->|否| spawn["pick+spawn 同步段：启动 N 个 runSingleCase"]
  spawn --> loop
  runSingleCase[runSingleCase worker] --> running[report RUNNING]
  running --> invoke[invoke execute Agent]
  invoke --> result[report SUCCESS/FAILED + 单条 output_json]
  result --> merge[mergeCaseResults + 更新 queue 状态]
  merge --> release["deviceInFlight.delete(deviceId); runningTasks.delete(caseId)"]
  release --> loop
```

**`pickRunnableCases` 伪代码：**

```typescript
function pickRunnableCases(
  queue: CaseExecutionQueue,
  fullBind: Record<string, unknown>,
  deviceInFlight: Map<string, string>, // device_id -> case_id
  maxParallel: number,
): CaseQueueItem[] {
  const runnable: CaseQueueItem[] = []
  for (const item of queue.items sorted by order) {
    if (item.status !== 'pending') continue
    const deviceId = resolveDeviceId(fullBind, item.case_id)
    if (!deviceId || deviceInFlight.has(deviceId)) continue
    runnable.push(item)
    deviceInFlight.set(deviceId, item.case_id) // 预占位，见 §4.2.1
    if (runnable.length >= maxParallel) break
  }
  return runnable
}
```

**完成一条 case 后**：`deviceInFlight.delete(deviceId)`，`runningTasks.delete(caseId)`，由 `Promise.race` 或 completion 回调驱动下一轮 pick。

#### 4.2.1 pick + spawn 原子性

`deviceInFlight.set` 是带副作用的预占位。**pick 与 spawn 必须在同一同步段内完成**，中间不得 `await`：

```typescript
const batch = pickRunnableCases(queue, fullBind, deviceInFlight, maxParallel)
for (const item of batch) {
  const promise = runSingleCase(item) // 内部第一个 await 之前已 mark running + 注册 runningTasks
  runningTasks.set(item.case_id, promise)
}
// 此处才允许 await Promise.race(runningTasks)
```

若 `runSingleCase` 在注册 `runningTasks` **之前**失败，须 `deviceInFlight.delete(deviceId)` 回滚占位，并将 queue item 标为 `failed` 或保持 `pending`（按错误类型）。

### 4.3 与 COORDINATE 的关系

| 阶段 | 职责 |
|------|------|
| COORDINATE | 生成 `device_case_bind.json`，case_i → device **轮询分配**；**绑定均衡性在此阶段决定** |
| EXECUTING | **Scheduler 只消费 bind**：按设备空闲度并行拉取 pending case，**不能**重新分配 case 到其他设备 |

不在 EXECUTING 重复调用 device_scheduler Adapter。

### 4.4 并行度上界由 COORDINATE 绑定决定（重要）

EXECUTING Scheduler 只能在「已绑定的 `(case, device)` 对」上调度 **时间并行**，不能改变 **空间分配**。

| COORDINATE 绑定结果 | EXECUTING 实际并行度 |
|---------------------|----------------------|
| 3 case 均匀分到 2 台（如 SM01:a,c；SM02:b） | 最高 2 路同时跑，总耗时约 **max(设备队列长度)×T** |
| 3 case 全绑同一台 | 最高 **1 路**，与串行等价，多设备闲置 |
| 2 case、2 台各 1 条 | 最高 2 路，总耗时约 **1×T** |

因此：

- §12 验收「总耗时接近 2 条量级」**前提是 COORDINATE 轮询绑定均衡**，不是 EXECUTING 单独保证。
- 若未来要做「按预估时长均衡负载」，改动点应在 **COORDINATE**（绑定策略）或 **放松不可变约束**（EXECUTING 改绑，复杂度高）；**不应**写在 EXECUTING P2 里当作 Scheduler 能力。

现网 `bind_devices_locally` 已用 `(index - 1) % len(devices)` 轮询，case 数 ≥ 设备数时通常较均衡。

---

## 5. 数据模型与磁盘产物

### 5.1 队列文件扩展（`case_queue.json`）

```json
{
  "exec_id": "exec-agent-test-001",
  "mode": "device_parallel",
  "items": [
    { "case_id": "case-a", "order": 0, "status": "done", "device_id": "SM01" },
    { "case_id": "case-b", "order": 1, "status": "running", "device_id": "SM02" },
    { "case_id": "case-c", "order": 2, "status": "pending", "device_id": "SM01" }
  ],
  "cursor": 2,
  "updated_at": "2026-06-01T08:00:00.000Z"
}
```

- 新增可选字段 **`device_id`**（冗余自 bind，便于续跑/排查）。
- `mode: "device_parallel"` 与旧 `"serial"` 区分；无 queue 时仍走 legacy 单条 invoke。

### 5.2 每 case 独立产物（避免并行写冲突）

| 路径 | 说明 | 读者 |
|------|------|------|
| `execution/cases/{case_id}/case_result.json` | 该次 invoke 的原始结果 | Scheduler / merge |
| `execution/cases/{case_id}/device_case_bind.json` | 该 case 的 bind 切片（可选） | execute adapter |
| `execution/results/case_result.merged.json` | **过程中**增量合并（worker 完成时更新） | 续跑、调试；**报告阶段不读此文件** |
| `execution/results/case_result.json` | **队列 drain 完成后**从 merged 一次性写入的最终快照 | **ReportSkill / 下游报告** |

约定：

- 并行执行期间仅更新 `case_result.merged.json`（mutex 保护）。
- `finalize`（§4.2 drain 之后）调用现有 `writeFinalCaseResultFromMerged`，生成 **`case_result.json` 权威终态**。
- 避免报告阶段读取「执行中」的 merged 半成品。

**现网全局路径** `execution/results/case_result.json` 在并行 invoke 期间 **不再作为 subprocess 直接写入目标**。

### 5.3 内存态（进程内）

```typescript
type DeviceSchedulerState = {
  deviceInFlight: Map<string, string>  // device_id -> case_id
  runningTasks: Map<string, Promise<void>>  // case_id -> worker promise
}
```

服务重启续跑：将 `status: "running"` 的 item **重置为 pending**（沿用 `resetRunningCasesToPending`），释放设备占用后重新调度。

---

## 6. 模块改动清单

### 6.1 新增

| 模块 | 路径（建议） | 职责 |
|------|--------------|------|
| `CaseExecutionScheduler` | `src/inftest/server/caseExecutionScheduler.ts` | pickRunnableCases、maxParallel 解析、device 占用表 |
| `caseExecutionPaths` | `src/inftest/server/caseExecutionPaths.ts` | 统一 per-case 产物路径常量 |

### 6.2 修改

| 模块 | 改动要点 |
|------|----------|
| `ExecutionSkill.ts` | `runQueuedExecution` 从 `while+await` 改为调度循环 + worker 池；调用 Scheduler |
| `caseExecutionQueue.ts` | 支持 `device_parallel` mode；init 时从 bind 写入 `device_id`；并发安全 save |
| `caseResultMerge.ts` | merge 入口串行化（mutex）或仅在 worker 完成回调中顺序 merge |
| `caseExecutionReporter.ts` | 无契约变更；仍 per-case RUNNING / RESULT |
| `SubAgentAdapter.ts` | 进程 key 含 `case_id`；terminate 需能按 case 或整 task 杀进程 |
| `inftest_real_execution_agent_adapter.py` | 支持 `--case-result-path` 或通过 env 写 per-case 结果路径 |
| `StatefulRunner.ts` | 队列模式下仍跳过 EXECUTING 阶段 RUNNING/终态 SUCCESS/FAILED（已实现） |
| `planContextArtifacts` / `ExecutionSkill` | 读取 `max_concurrency` 参与 `maxParallel` |

### 6.3 不改

| 模块 | 原因 |
|------|------|
| `inftest_real_device_scheduler_adapter.py` | P0 不改绑定算法（轮询已可用）；P2 均衡/时长策略在此扩展 |
| execute Agent `parallel_runner` | 本方案不依赖 bulk 并行 API |
| proxy 上报字段 | 仍 `agent_status` RUNNING / SUCCESS / FAILED + `output_json` |

---

## 7. 上报与平台语义

### 7.1 逐 case（不变）

每条 case 仍上报 **两条**（队列模式下无阶段级 RUNNING）：

1. **执行中**：`agent_status=RUNNING`，`output_json=""`，`step_log=Case {id} executing`
2. **结果**：`agent_status=SUCCESS|FAILED`，`output_json=` **仅该 case** 的 compact JSON

实现沿用 `caseExecutionReporter.ts` + `normalizeSingleCaseResultJson`。

### 7.2 队列全部完成

- **不**再发送合并 3 条 case 的 FAILED/SUCCESS telemetry（StatefulRunner 队列模式已跳过）。
- `stop_after_stage=EXECUTING` 时，可保留一条 **PAUSED**（无中间产物）：「用例执行完成，等待 task-report-generate」。

### 7.3 并行下的 event_id

保持 dedupe 友好：

```text
{task_id}:executing:case:{case_id}:running
{task_id}:executing:case:{case_id}:pass|fail
```

并行 case 使用不同 `case_id`，天然不冲突。

---

## 8. 失败、终止与续跑

### 8.1 失败继续（默认）

- 单 case 失败 → 该 case 上报 FAILED + 单条产物 → queue item `failed` → **释放 device** → 同设备上下一条 pending 可继续。
- 与 `INFTEST_CASE_QUEUE_FAIL_FAST=1` 互斥：设为 1 时，首条失败取消所有 running workers 并结束队列。

### 8.2 TERMINATED

- `TaskSessionManager` TERMINATED → 调度循环退出 → 取消所有 in-flight subprocess（SubAgentAdapter 扩展 kill by task）。

### 8.3 服务重启

- 条件：磁盘存在未完成 queue + `device_case_bind.full.json`。
- `running` → `pending`；并行调度从 COORDINATE 跳过，EXECUTING 续跑（与现 `taskExecutionService` 一致）。

---

## 9. 配置与环境变量

| 配置 | 来源 | 调度用途 |
|------|------|----------|
| `device_schedule_info.max_schedule_device_num` | `plan_config.json` | 参与设备数上限 |
| `case_execution_info.max_concurrency` | `plan_config.json` | 全局并发 invoke 上限 |
| `included_worker_nums` | `plan_config.json` | 可选与 concurrency 取 min |
| `INFTEST_CASE_QUEUE_FAIL_FAST` | env | 失败即停整队列 |
| `INFTEST_CASE_QUEUE_MODE` | env（新增） | `serial` \| `device_parallel`；**默认 `serial`**（灰度）；验证通过后可通过 env 或 plan 级开关切 `device_parallel` |

| 设备池来源 | env / 文件 | `device_agent/devices.json`；可选 `INFTEST_DEVICE_AGENT_SEARCH=1` 走 proxy `/api/proxy/devices/search` |
| `INFTEST_DEVICE_ID` | env | 仅当 `devices.json` 为空时作 fallback；**多设备联调时勿依赖单设备 env** |

**联调步骤（并行队列）：**

1. 维护 [`device_agent/devices.json`](../../inftest_execute_agent/device_agent/devices.json)（或设 `INFTEST_DEVICE_AGENT_SEARCH=1`）
2. `/etc/inftest-main-agent/env` 设 `INFTEST_CASE_QUEUE_MODE=device_parallel`，执行 `systemctl restart inftest-main-agent`
3. 在跑任务时先 `POST /api/tasks/terminate`，再 **仅** `POST /api/case-publish`（无需手删 bind）

**灰度策略**：P0 实现完成后，联调环境设 `INFTEST_CASE_QUEUE_MODE=device_parallel`；生产默认保持 `serial`，待 §12 验收通过再改默认值。

---

## 10. 实施分期

### P0 — 最小可用（建议 3–5 人日）

- [ ] `CaseExecutionScheduler` + `ExecutionSkill` worker 池
- [ ] SubAgent 多进程 key + per-case `case_result` 路径
- [ ] execution adapter 写 per-case 结果
- [ ] merge mutex + 队列 `device_parallel` mode
- [ ] 单测：2 设备 3 case 验证 invoke 重叠、上报 6 条、无合并终态、**最后 running case drain 后才 finalize**
- [ ] 文档 §2.5 更新

### P1 — 生产加固（2–3 人日）

- [ ] TERMINATE 杀多 subprocess
- [ ] 续跑 + 多 running 重置
- [ ] 指标：`scheduler.device_utilization`、`scheduler.parallelism` 日志
- [ ] `max_concurrency` / `included_worker_nums` 全量接通
- [ ] （可选）EXECUTING 前轻量设备在线复检；掉线 device 上 pending case 快速 fail 或触发 COORDINATE 重绑（需产品确认，见 §11）

### P2 — 可选优化

- [ ] **COORDINATE 层**绑定均衡/时长感知（非 EXECUTING Scheduler；受 §4.1 不可变约束）
- [ ] `execution/cases/{case_id}.json` 持久化 + failed-only 重试 API（与队列并行正交）

---

## 11. 风险与缓解

| 风险 | 缓解 |
|------|------|
| 并行写 `case_result.json` | per-case 目录；adapter 显式输出路径 |
| SubAgent 同 task 只能 1 进程 | 扩展 process key；terminate 按 task 扫描 |
| merge 竞态 | worker 完成回调串行 merge，或 async mutex |
| 同设备双 case 误调度 | Scheduler 严格 `deviceInFlight` |
| execute Agent 单 device 冲突 | 调度保证一 device 一路；不改 execute 并发模型 |
| 上报顺序乱序 | 并行后不同 case 的 RUNNING/RESULT 时间交错；`event_id` 含 `case_id` 便于 dedupe。**需与平台/proxy 确认**：后端是否按 `case_id`/时间戳独立展示，而非假设全局顺序。评审项，见 §11.1 |
| 设备执行期掉线 | EXECUTING 不重跑 COORDINATE；已绑定设备掉线 → invoke 失败 → case 标 `failed`（与 continue-on-fail 一致）。是否 P1 加在线复检，见 §11.1 |
| 资源占用（N 路 LLM） | `max_concurrency` + 设备数硬 cap |

### 11.1 评审待确认（外部依赖）

| 项 | 说明 | 建议动作 |
|----|------|----------|
| **上报乱序** | 并行下 case-2 的 RUNNING 可能早于 case-1 的 RESULT 到达平台 | 与 Roger / 后端确认 UI 与 dedupe 策略；联调时抓交错时间戳日志 |
| **设备掉线** | bind 仍指向离线 device，invoke 失败即 case failed | P0 可接受；P1 可选 adb 轻量复检或 failed 后跳过该 device 上其余 pending（需改绑则违反 §4.1） |

---

## 12. 验收标准

1. **2 台设备、3 条 case（COORDINATE 轮询绑定均衡）**：存在时间窗口 **两台同时 in-flight**。
2. **总耗时**：显著小于串行 3 条之和；**在绑定均衡前提下**接近 2 条 case 耗时量级（绑定全落一台则此项不成立，见 §4.4）。
3. **proxy 日志**：每条 case 恰好 **RUNNING + RESULT** 各 1 条，`output_json` **仅含该 case**。
4. **无**队列结束时的 **合并 cases[]** 大 JSON 上报。
5. 单 case fail + continue-on-fail：其余 device 上 case 仍完成；**finalize 后** `case_result.json` 与 `case_result.merged.json` 一致且含已执行条目。
6. `INFTEST_CASE_QUEUE_FAIL_FAST=1`：首 fail 后不再启动新 worker，并 drain/cancel 已有 running。
7. 无 queue 的 legacy 单条 exec **回归不受影响**。
8. **drain 正确性**：最后一条 running case 的 RESULT 上报完成后才写入 `case_result.json` 终态（§4.2）。

---

## 13. 备选方案（不首选）

**execute Agent 内部 `parallel_runner` 一次 bulk 执行**

- 优点：执行层并行现成。
- 缺点：Main Agent 需订阅 batch 进度；与已对齐的 per-case proxy 契约冲突；terminate/续跑跨边界复杂。

若后续 execute 团队提供 **标准化 per-case 进度回调**，可再评估将 Scheduler 下沉为「单次 bulk invoke + 进度转发」。当前阶段 **主 Agent 调度 + 多次单 case invoke** 与现网上报、状态机一致，联调成本最低。

---

## 14. 相关代码索引

| 领域 | 路径 |
|------|------|
| 串行队列（现网） | `src/inftest/server/caseExecutionQueue.ts` |
| 执行循环（现网） | `src/inftest/skills/ExecutionSkill.ts` |
| 逐条上报 | `src/inftest/server/caseExecutionReporter.ts` |
| 阶段 runner | `src/inftest/StatefulRunner.ts` |
| 子进程 | `src/inftest/adapters/SubAgentAdapter.ts` |
| 设备绑定 | `scripts/inftest_real_device_scheduler_adapter.py` |
| 执行 adapter | `scripts/inftest_real_execution_agent_adapter.py` |
| execute 并行（未接） | `inftest_execute_agent/front/multi_device/parallel_runner.py` |
| case-publish 入口 | `src/inftest/server/taskExecutionService.ts` |

---

## 15. 修订记录

| 日期 | 说明 |
|------|------|
| 2026-06-01 | 初稿：主 Agent device-parallel 调度、产物隔离、上报契约、分期与验收 |
| 2026-06-01 | 评审修订：循环 drain/shouldContinue；COORDINATE 绑定决定并行上界；pick+spawn 原子性；默认 serial 灰度；merged vs 终态 case_result 读者约定；§11.1 外部确认项 |
