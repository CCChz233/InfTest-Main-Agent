# Agent 上下文恢复手册

> **用途：** 给 AI Agent 冷启动用。丢失对话记忆后，**先读这一份**，再按需点开链接。  
> **最后更新：** 2026-06-04  
> **维护规则：** 架构/约定/已知坑变更时，**只改本文件 + 联调手册**，不要散落多份。

---

## 0. 30 秒恢复

**这是什么：** CCB 仓库里的 **InfTest 主 Agent**（Bun/TS），编排测试任务：计划 → 用例 → 设备调度 → 执行 → 报告，通过 HTTP 接代理服务，通过 CLI 调子 Agent。

**你只能改：** `/root/InfTest-Main-Agent`（除非用户明确允许改别的仓库）。

**不要改：** `inftest_execute_agent`、`inftest_proxy` 等外部仓库（用户明确要求除外）。

**人类联调文档：** [InfTest_联调手册.md](./InfTest_联调手册.md)  
**接口差距：** [InfTest_接口实现对照.md](./InfTest_接口实现对照.md)  
**协议原文：** [InfTest 接口文档智能体代理与主agent.md](./InfTest%20接口文档智能体代理与主agent.md)

**Langfuse（InfTest）：** 已实现；一任务一 trace（含 PAUSE 续跑）、平铺 span、四元组 + 用例级 `log_scope=case` → **§12**（与 CCB `query.ts` 埋点不同）。

---

## 1. 运行时架构

```text
代理服务 ──HTTP──► 主 Agent :8787
                      │
                      ├── stateful runner（生产）
                      ├── stages: DATA_GEN → COORDINATE → EXECUTING → REFLECTING
                      │
                      ├── CLI 子进程（scripts/inftest_real_*_adapter.py）
                      │     ├── COORDINATE → device_agent search（DeviceCoordinateSkill）
                      │     ├── test_executor    → run_API.py + api_server :5000
                      │     └── result_analyzer  → run_report.py
                      │
                      └── 出站 HTTP ──► Proxy :5050
                            ├── proxy-update-task-status
                            ├── proxy-plan-task-submit
                            ├── proxy-files/agent/upload
                            ├── proxy/devices/occupy（EXECUTING 前）
                            └── proxy/devices/releases（EXECUTING 后）
```

- 任务 ID：**`exec_id`**（与 `task_id` 同值）
- 工作区：`/data/inftest-workspace/<exec_id>/`（或 config 指定）
- systemd：`inftest-main-agent` → `bun run scripts/inftest_task_api.ts`

---

## 2. 代码地图（改代码从这里找）

| 路径 | 职责 |
|------|------|
| `scripts/inftest_task_api.ts` | HTTP 服务入口 |
| `src/inftest/server/` | `/api/*`、`/tasks/*` 路由与 handler |
| `src/inftest/StatefulRunner.ts` | 阶段推进、partial stop、proxy 上报；**Langfuse** 任务 trace 起止 |
| `src/inftest/TaskSessionManager.ts` | session 生命周期 |
| `src/inftest/HookManager.ts` | hooks 日志；**`runSkillWithTracing`** 阶段平铺 span |
| `src/inftest/skills/` | 各阶段 Skill（Plan / DATA_GEN / COORDINATE / EXECUTING / REFLECTING） |
| `src/inftest/adapters/SubAgentAdapter.ts` | 子 Agent CLI 调用、terminate（可传 `trace_handle`，无单独 CLI span） |
| `src/inftest/langfuse/` | **InfTest Langfuse**（`acquire`/`pause`/`end`、平铺 span、四元组 + case metadata） |
| `src/inftest/langfuse/taskTracePersistence.ts` | `execution/langfuse_task_trace.json`（PAUSE 续跑同一 traceId） |
| `src/inftest/adapters/ProxyClient.ts` | 出站 proxy HTTP（含 devices occupy/releases） |
| `src/inftest/server/deviceOccupancy.ts` | EXECUTING 前占用 / 后释放；解析 plan_id、device_ids |
| `src/inftest/adapters/updateTaskStatusPayload.ts` | **状态上报 JSON 构建（string enum）** |
| `src/inftest/server/caseExecutionQueue.ts` | 队列、**`ensureCaseExecutionQueueFromWorkspace`**、**`runCaseWithTracing`** |
| `src/inftest/server/plannerApiRealHandler.ts` | case-publish 等 real handler |
| `src/inftest/server/planDetailContent.ts` | generate-plan 中文 plan_detail 兜底 |
| `src/inftest/server/deviceAgentSearch.ts` | COORDINATE：`device_agent search` CLI |
| `src/inftest/server/deviceCaseBinding.ts` | COORDINATE：case↔device 轮询绑定 |
| `scripts/inftest_real_*_adapter.py` | 执行/报告适配器 |

**测试：** `bun test src/inftest/__tests__/`（改逻辑必跑相关单测）

---

## 3. 阶段与 Skill

| Stage | Skill / 行为 | 出站 agent_name |
|-------|----------------|-----------------|
| `DATA_GEN` | 静态/LLM 用例生成 | `CASE_GENERATION_AGENT` |
| `COORDINATE` | 设备绑定（一次） | `DEVICE_SCHEDULING_AGENT` |
| `EXECUTING` | 队列执行（serial / device_parallel）；**先 occupy 再跑 case，结束 release** | `CASE_EXECUTION_AGENT` |
| `REFLECTING` | 报告生成 + 上传 | `RESULT_ANALYSIS_AGENT` |

**设备占用 / 释放（2026-06-04，孔明台账）：**

- **时机：** `COORDINATE` 产出 bind 之后、`ExecutionSkill` 跑第一条 case **之前** 调 `POST {proxy}/api/proxy/devices/occupy`；`EXECUTING` 整段结束（成功/失败/终止）后在 `finally` 调 `releases`。
- **粒度：** 按 **exec 任务** 一次传齐本任务绑定的全部 `device_ids`（默认串行亦然，不按单条 case 占释）。
- **请求体：** `{ "exec_id", "plan_id", "device_ids": [...] }`（占用与释放相同）；proxy 转发上游 `/upload/occupy_device`、`/upload/device_releases`。
- **策略：** `occupy` 失败 → `DEVICE_OCCUPY_FAILED`，不启动 test_executor；`releases` 失败 → 最多重试 3 次，只打日志，不改写用例执行结果。
- **数据来源：** `plan_id` ← `input/task_detail.json` / `plan.json`；`device_ids` ← `device_scheduling/schedule_info.json` → `device_bindings.json` → `device_case_bind.json`。
- **代码：** `deviceOccupancy.ts` + `ExecutionSkill.run()` 外包 `withDeviceOccupancy`。

**Partial stop（等用户下一步）：**

- DATA_GEN 完成 → 内部 `PAUSED`，proxy 报 **`CHECK`**
- EXECUTING 完成 → 内部 `PAUSED`，proxy 报 **`PAUSED`**

---

## 4. 联调主路径（背下来）

```bash
systemctl restart inftest-main-agent   # env 变更后必做

curl -X POST http://127.0.0.1:8787/api/case-publish \
  -H 'Content-Type: application/json' \
  -d @/data/inftest-workspace/<exec_id>/input/case_publish_request.json

curl -s http://127.0.0.1:8787/tasks/<exec_id> | python3 -m json.tool
journalctl -u inftest-main-agent -f | grep -E 'case-publish|subagent|report_task_update'
```

**case-publish 自动化（已实现）：** 发布前 `clearDeviceSchedulingArtifacts` → 重建队列 → 重跑 COORDINATE。  
**不要**让用户手删 `device_scheduling/*` 再 publish。

**多设备并行：** `INFTEST_CASE_QUEUE_MODE=device_parallel` + `devices.json` ≥2 台 + restart。

**设备占用联调：** `case-publish` 后查 proxy 日志 `log/proxy/devices/occupy/`、`releases/`，或 `journalctl -u inftest-main-agent -f | grep -E 'device\.(occupy|release)'`。

---

## 5. 状态上报约定（2026-06-01）

出站 `POST /api/proxy-update-task-status` **默认字符串 enum**：

```json
{
  "agent_name": "CASE_EXECUTION_AGENT",
  "agent_status": "RUNNING"
}
```

- 代码：`updateTaskStatusPayload.ts`，默认 `getProxyEnumFormat() → 'string'`
- Legacy 数字：`INFTEST_PROXY_STATUS_ENUM_FORMAT=int`
- **Proxy 必须同步支持字符串**，否则 400/502

---

## 6. 关键环境变量

```bash
INFTEST_RUNNER=stateful
INFTEST_PROXY_BASE_URL=http://127.0.0.1:5050
# 可选覆盖默认路径：api/proxy/devices/occupy | api/proxy/devices/releases
# INFTEST_PROXY_DEVICES_OCCUPY_PATH=api/proxy/devices/occupy
# INFTEST_PROXY_DEVICES_RELEASES_PATH=api/proxy/devices/releases
INFTEST_EXECUTION_AGENT_CWD=/path/to/inftest_execute_agent
INFTEST_REPORT_AGENT_CWD=/path/to/report-agent
INFTEST_DEVICE_AGENT_CWD=/path/to/device_agent
INFTEST_DEVICE_AGENT_PYTHON=/path/to/python
INFTEST_REAL_DEVICE_SCHEDULER=1
INFTEST_CASE_QUEUE_MODE=serial|device_parallel
INFTEST_EXECUTION_LEGACY=1   # 可选；强制单次 Legacy 执行，跳过自动队列
INFTEST_EXECUTION_MODEL=gemini-3.1-pro-preview
```

生产 **禁止** `INFTEST_EXECUTION_AGENT_MODE=mock`。

**Langfuse（InfTest 任务可观测性，已实现，2026-06-04）：**

生产环境写在 **`/etc/inftest-main-agent/env`**（改后须 `systemctl restart inftest-main-agent`）：

```bash
LANGFUSE_PUBLIC_KEY=lf-public          # 与平台约定；占位时可不配鉴权
LANGFUSE_SECRET_KEY=lf-secret
LANGFUSE_BASE_URL=http://172.31.1.79:5050   # OTLP 根地址（本机联调示例）
```

- **初始化：** `headlessBootstrap.ts` → `initLangfuse()`；`:8787` 退出时 `shutdownLangfuse()`（`scripts/inftest_task_api.ts`）。
- **业务 span：** `StatefulRunner` + `HookManager.runSkillWithTracing` + 队列执行 `runCaseWithTracing`（见 **§12**）。
- **不在** `.inftest/config.json` 里配置 Langfuse，仅环境变量 / systemd env 文件。

详见 **§12 Langfuse 埋点规范**（与 CCB `query.ts` 那套不同）。

---

## 7. 已知坑（改代码 / 排障必看）

| 问题 | 原因 | 处理 |
|------|------|------|
| publish 后仍旧 bind | 主 Agent 未 restart | restart systemd |
| `no heartbeat` ~90s | 设备 cmd_executor 未连 WS | 查 `:5000/api/cmd-bridge/executors`（**外部仓库**） |
| 401 令牌不可用 | execute Agent API Key 失效 | 改 `inftest_execute_agent/.env`（**别在主 Agent 修**） |
| proxy 502/400 | Proxy 配置 / string enum 未对齐 | 协调 proxy 同事 |
| **并行 case 绑错设备** | 多 worker 共写 `device_case_bind.json` | **Main Agent bug**；修复方向：per-case bind 文件 |
| **HTTP START 500 / PlanSkill 失败** | proxy 上无该 `task_id`（`getTaskDetail` 404） | 先在 proxy/backend 建任务，或仅做 §12.6 烟雾/脚本验收 Langfuse |
| **Langfuse 平台无 trace** | env 未进进程、或 `BASE_URL` 非 ingest | Layer 0 查 `/proc/$PID/environ`；OTLP `POST .../otel/v1/traces` 应非 `000` |

---

## 8. 修改边界（用户硬性要求）

1. **默认只改 `InfTest-Main-Agent`**
2. 不改 `inftest_execute_agent`、`inftest_proxy` 除非用户明确授权
3. 文档：日常只维护 `AGENT_CONTEXT.md`、`InfTest_联调手册.md`、`InfTest_接口实现对照.md`；细节放 `archive/`
4. 不要主动 git commit，除非用户要求

---

## 9. 常用命令

```bash
cd /root/InfTest-Main-Agent
bun test src/inftest/__tests__/updateTaskStatusPayload.test.ts
bun test src/inftest/server/__tests__/caseExecutionQueue.test.ts
bun test src/inftest/langfuse/__tests__/inftestLangfuse.test.ts
bun test src/inftest/__tests__/StatefulRunner.test.ts
bun test src/inftest/__tests__/QueuedExecutionSkill.test.ts

curl http://127.0.0.1:8787/health
curl http://127.0.0.1:5000/api/cmd-bridge/executors

# Langfuse 预检（Layer 0）
grep LANGFUSE /etc/inftest-main-agent/env
PID=$(systemctl show -p MainPID --value inftest-main-agent)
tr '\0' '\n' < /proc/$PID/environ | grep LANGFUSE
```

---

## 10. 文档索引（人类 vs Agent）

| 读者 | 读什么 |
|------|--------|
| **Agent 冷启动** | **本文件** |
| 人类联调/运维 | [InfTest_联调手册.md](./InfTest_联调手册.md) |
| 接口字段/差距 | [InfTest_接口实现对照.md](./InfTest_接口实现对照.md) |
| 协议全文 | [接口文档智能体代理与主agent.md](./InfTest%20接口文档智能体代理与主agent.md) |
| 子 Agent CLI | [subagent/子Agent对接.md](./subagent/子Agent对接.md) |
| 历史设计/长表 | [archive/](./archive/README.md) |

---

## 11. 与根目录 AGENTS.md 的关系

仓库根 `AGENTS.md` / `CLAUDE.md` 描述 **CCB 本体**，不是 InfTest。  
**做 InfTest 任务时以本文件为准**，不要按 CCB queryLoop/REPL 那套改 InfTest 业务。

InfTest 编码约束历史版见：`archive/CCB_InfTest_CLAUDE.md`（部分已过时，以本文件 §8 为准）。

---

## 12. Langfuse 埋点规范（硬性约定，2026-06-04）

> **来源：** 团队约定（柴洪政）。**实现 InfTest 主 Agent 可观测性时必须遵守。**  
> **现状（2026-06-04）：** CCB 层 `src/services/langfuse/` 与 InfTest **`src/inftest/langfuse/`** 并存。生产路径：`StatefulRunner`（`acquire` / `pause` / `end` 任务 trace）、`HookManager.runSkillWithTracing`（阶段 span）、`ExecutionSkill` + `runCaseWithTracing`（队列每 case 一条 `Executor`）。`SubAgentAdapter` **不**再包 CLI 级 span。

### 12.1 三条铁律（不可改）

| # | 规则 | 含义 |
|---|------|------|
| 1 | **平铺打 span** | 同一任务下用多个**同级** `span` 表示步骤；子 span 的 `parentSpanContext` **固定指向任务根**，不要 `DATA_GEN → Executor` 等业务嵌套。 |
| 2 | **一任务一 traceId** | 全生命周期（含 `stop_after_stage` PAUSE → case-publish 续跑）共用 **一条 trace**；`sessionId` = `exec_id` / `task_id`。续跑用 `acquireInfTestTaskTrace`，勿每次 `begin` 新建。 |
| 3 | **业务四元组进 metadata** | **每个** span 的 `metadata` **必须**含：`task_id`、`task_name`、`plan_id`、`plan_name`（空值 ingest 可能丢弃，实现有 `applyQuadFallback`）。用例执行可再加 `case_id`、`case_code`、`case_name`、`log_scope`。 |

### 12.2 实现 API（仓库内）

生产代码 **`src/inftest/langfuse/taskTrace.ts`** + **`taskTracePersistence.ts`**，勿与 CCB `query.ts` 混用：

| 函数 | 用途 |
|------|------|
| `acquireInfTestTaskTrace({ execId, workspace })` | **生产入口**：复用内存/磁盘上未结束的 trace，否则新建 |
| `beginInfTestTaskTrace(...)` | 仅新建 trace（`acquire` 内部兜底） |
| `pauseInfTestTaskTrace(handle, message?)` | `finishPartial`（DATA_GEN / EXECUTING 后 PAUSE）：**不** `root.end()`，写 `langfuse_task_trace.json` |
| `endInfTestTaskTrace(handle, { status, message })` | 任务真正结束：结束根 span，标记 `active: false` |
| `runInfTestSpan(handle, params, fn)` | **平铺**子 span |
| `refreshInfTestTraceLabels(handle)` | PLANNING / case-publish 写入 workspace 后刷新四元组 |
| `runCaseWithTracing`（`caseExecutionQueue.ts`） | 队列每 case 一条 `Executor`，metadata `log_scope=case` |

**磁盘续接：** `execution/langfuse_task_trace.json` — `{ exec_id, trace_id, root_span_id, active, updated_at }`。

### 12.3 metadata 字段说明

#### 12.3.1 四元组（所有 span 必有）

| 字段 | 含义 |
|------|------|
| `task_id` | = `exec_id` |
| `task_name` | 来自 `input/task_detail.json` 等；缺省兜底 `task_id` |
| `plan_id` | 计划 ID；缺省兜底 `task_id` |
| `plan_name` | 计划名；缺省兜底 `task_name` |

来源：`resolveInfTestTraceLabels` + `applyQuadFallback`（`resolveLabels.ts`）。

#### 12.3.2 阶段 span（`log_scope: "task"`）

由 `HookManager.runSkillWithTracing` 创建（**有队列时跳过整个 EXECUTING 阶段 span**）。

| 字段 | 值 |
|------|-----|
| `log_scope` | `"task"` |
| `module` | Skill 名，如 `DATA_GEN`、`DeviceCoordinateSkill` |
| span 名 | `Plan` / `DATA_GEN` / `DEVICE_SCHEDULING` / `RESULT_ANALYSIS`（见 `spanNames.ts`） |

**记录内容：** `input` 为 `{ stage, skill }`；`output` 为 `{ status, artifacts }`（产物**路径**，非文件全文）。**不是**把 case-publish 或执行结果整包 JSON 写入 metadata。

#### 12.3.3 用例级 Executor（`log_scope: "case"`）

**默认（2026-06-04 大一统）：** stateful + `case_generation/test_cases.json` 有 ≥1 条用例时，`ExecutionSkill` 通过 **`ensureCaseExecutionQueueFromWorkspace`** 自动写入 `case_queue.json` 并走队列；**不必**先发 case-publish 才有 case 级 Langfuse。

每条用例一条同级 `Executor` span（有队列时 HookManager **不**再打 EXECUTING 阶段 span）。

| 字段 | 含义 |
|------|------|
| `log_scope` | **`"case"`**（覆盖默认 `task`） |
| `module` | **`"Executor"`** |
| `case_id` | 用例主键 |
| `case_code` | 平台 `cases[].case_code`；**未传时 = `case_id`** |
| `case_name` | `case_name` 或 `title`；**未传时 = `case_id`** |
| `device_id` | 可选，设备绑定后有 |

队列来源：

- **case-publish**：`plannerApiRealHandler` → `initCaseExecutionQueue`（可带平台 `case_code`）
- **仅 plan 生成 / 直接执行**：`ensureCaseExecutionQueueFromWorkspace` 从 `test_cases.json` 自动建队

执行前 `enrichQueueWithCaseLabels`（`test_cases.json` / `case_publish_request.json`）。

**Mongo 查询示例：**

```js
// 任务下所有 span
db.observations.find({ "metadata.task_id": "<exec_id>" })

// 仅队列用例执行
db.observations.find({
  "metadata.task_id": "<exec_id>",
  "metadata.log_scope": "case",
  "metadata.module": "Executor"
})
```

#### 12.3.4 Legacy 单次执行（例外）

仅在以下情况走 **Legacy**（一次 Agent、一条 `Executor`、`log_scope=task`、**无** case 三元组）：

- workspace **无**可解析用例（无 `test_cases.json` 或 cases 为空）
- 调试：环境变量 **`INFTEST_EXECUTION_LEGACY=1`**（生产勿设）

正常 stateful 有用例时 **不应**再依赖 Legacy。

### 12.4 目标层级与两段式任务

```text
Trace  (traceId 固定；sessionId = exec_id)
  ├── [根] 任务名 (module=InfTestTask)
  ├── Plan
  ├── DATA_GEN                    ← 生成用例（产物: case_generation/test_cases.json）
  │     … PAUSE（pauseInfTestTaskTrace，同一 traceId）…
  ├── DEVICE_SCHEDULING           ← case-publish 续跑后
  ├── Executor (case-A)           ← log_scope=case
  ├── Executor (case-B)
  └── RESULT_ANALYSIS
```

`plan-task-publish`（`stop_after_stage=DATA_GEN`）与 `case-publish`（续跑）**不得**各建一条 trace；`StatefulRunner` 已用 `acquire` + `pause`。

### 12.5 规范示例（队列 Executor metadata）

```typescript
await runInfTestSpan(handle, {
  name: 'Executor',
  module: 'Executor',
  input: {
    case_id: 'case-A',
    case_code: 'TC-LOGIN-01',
    case_name: '登录成功',
    device_id: 'device-12',
  },
  extraMetadata: {
    task_id: TASK_ID,      // 与四元组合并，由 buildSpanMetadata 注入
    task_name: TASK_NAME,
    plan_id: PLAN_ID,
    plan_name: PLAN_NAME,
    log_scope: 'case',
    module: 'Executor',
    case_id: 'case-A',
    case_code: 'TC-LOGIN-01',
    case_name: '登录成功',
    device_id: 'device-12',
  },
}, async span => {
  span.update({ statusMessage: '执行用例 TC-LOGIN-01' })
})
```

- **trace / session：** `exec_id`；**初始化：** `bootstrapInfTestHeadless()` → `initLangfuse()`。
- **脱敏：** `src/services/langfuse/sanitize.ts`；勿把子 Agent 完整 stdout 写入 span。

### 12.6 与 CCB Langfuse 的关系

| | CCB（已有） | InfTest（已实现） |
|--|-------------|-------------------|
| 触发点 | `query()` 每 turn | `StatefulRunner` / `HookManager` / `runCaseWithTracing` |
| 结构 | agent + generation + tool | **平铺 span** |
| 聚合键 | CCB session | **`exec_id`（一任务一 traceId）** |
| metadata | provider、model | 四元组 + `log_scope`（task/case）+ case 字段 |
| 文档 | `docs/features/langfuse-monitoring.md` §十 | **本文件 §12** |

两套可共存；**不要**用 CCB `createTrace` 代替 InfTest 任务 trace。

### 12.7 实现检查清单（PR / 部署前）

- [x] `initLangfuse()` 在 headless / `:8787` 入口执行
- [x] `acquireInfTestTaskTrace` + `pauseInfTestTaskTrace`（一任务一 trace，含 PAUSE 续跑）
- [x] 平铺 span（`parentSpanContext` → 根）
- [x] 四元组 + `applyQuadFallback`；PLANNING 后 `refreshInfTestTraceLabels`
- [x] 队列：`runCaseWithTracing`，metadata 含 `log_scope=case` + `case_id/code/name`
- [x] `ensureCaseExecutionQueueFromWorkspace`（有 test_cases 自动建队）
- [x] `case_queue.json` 持久化 `case_code` / `case_name`
- [ ] 平台 Mongo 人工验收（§12.8）

### 12.8 测试与验收（运维 / 联调）

**顺序：** 环境预检 → 单测 → 烟雾（OTLP 真上报）→ 全链路（需 proxy 有任务）。

**Layer 0 — 预检**

```bash
grep LANGFUSE /etc/inftest-main-agent/env
systemctl status inftest-main-agent --no-pager -l | head -12
curl -s http://127.0.0.1:8787/health | python3 -m json.tool
PID=$(systemctl show -p MainPID --value inftest-main-agent)
tr '\0' '\n' < /proc/$PID/environ | grep LANGFUSE
curl -sS -o /dev/null -w "%{http_code}\n" \
  -X POST "${LANGFUSE_BASE_URL%/}/api/public/otel/v1/traces" \
  -H "Content-Type: application/json" -d '{"resourceSpans":[]}'
```

通过：`/health` 为 `code: 0`；进程 environ 含三个 `LANGFUSE_*`；OTLP 非 `000`/`7`（本环境曾测得 `200`）。

**Layer 1 — 单测**

```bash
cd /root/InfTest-Main-Agent
/root/.bun/bin/bun test src/inftest/langfuse/__tests__/inftestLangfuse.test.ts
/root/.bun/bin/bun test src/inftest/server/__tests__/caseExecutionQueue.test.ts
```

**Layer 2 — 烟雾（不跑 StatefulRunner，验证上报）**

```bash
cd /root/InfTest-Main-Agent
set -a && source /etc/inftest-main-agent/env && set +a
mkdir -p /tmp/lf-smoke-001/input
cat > /tmp/lf-smoke-001/input/task_detail.json << 'EOF'
{"task_id":"lf-smoke-001","task_name":"Langfuse烟雾测试","plan_id":"plan-smoke-001","plan_name":"烟雾计划"}
EOF

/root/.bun/bin/bun -e "
import { bootstrapInfTestHeadless } from './src/inftest/headlessBootstrap.ts'
import { beginInfTestTaskTrace, runInfTestSpan, endInfTestTaskTrace } from './src/inftest/langfuse/index.ts'
bootstrapInfTestHeadless()
const execId = 'lf-smoke-001', workspace = '/tmp/lf-smoke-001'
const handle = beginInfTestTaskTrace({ execId, workspace })
if (!handle) { console.error('FAIL: check LANGFUSE_*'); process.exit(1) }
await runInfTestSpan(handle, { name: 'Plan', module: 'PlanSkill' }, async s => s.update({ output: { ok: true } }))
await runInfTestSpan(handle, { name: 'Executor', module: 'Executor', extraMetadata: { case_id: 'case-001', case_code: 'TC-001', case_name: '登录烟雾用例', log_scope: 'case' } }, async s => s.update({ statusMessage: '执行用例 TC-001' }))
endInfTestTaskTrace(handle, { status: 'SUCCESS', message: 'smoke done' })
console.log('OK trace started, sessionId=', execId)
await new Promise(r => setTimeout(r, 5000))
"
```

成功：退出码 `0`，打印 `OK trace started, sessionId= lf-smoke-001`。

平台侧用 **`sessionId` / `task_id` = `lf-smoke-001`** 查 trace，期望：

- **一条 trace**（平铺 `Plan` + `Executor`）
- `Plan`：`metadata.log_scope=task`，四元组齐全
- `Executor`：`metadata.log_scope=case`，含 `case_id`、`case_code`、`case_name`

**Layer 3 — 全链路（case-publish + 队列）**

1. `systemctl restart inftest-main-agent`（改代码或 env 后必做）。
2. 走 **plan 生成 → COORDINATE → EXECUTING**（或 **case-publish → 执行**）；有 `test_cases.json` 即会自动建 `case_queue.json`。
3. 平台验收：
   - **一条 trace**（PAUSE 续跑 **同一 traceId**）
   - 阶段 span：`log_scope=task`
   - 用例 span：多条 `Executor`，**固定** `log_scope=case` + `case_id` / `case_code` / `case_name`

若 `POST /tasks/alter` 返回 500 且日志为 proxy 404，属 **proxy 无任务**；可先用 Layer 2 烟雾验 ingest。

**发给平台同事的模板**

```text
烟雾: task_id=lf-smoke-001, sessionId=lf-smoke-001
  span: Plan (log_scope=task) + Executor (log_scope=case, case_code=TC-001, case_name=登录烟雾用例)
  上报: LANGFUSE_BASE_URL（如 http://172.31.1.79:5050）

全链路: task_id=<exec_id>
  一条 trace；阶段 span log_scope=task；队列执行时多条 Executor log_scope=case
  metadata 必含: task_id, task_name, plan_id, plan_name
  用例 span 另含: case_id, case_code, case_name

Mongo 筛用例: metadata.log_scope="case" AND metadata.task_id="<exec_id>"
```
