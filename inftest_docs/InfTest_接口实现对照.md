# InfTest 接口实现对照

> **最后更新：** 2026-06-04  
> 协议权威来源：[InfTest 接口文档智能体代理与主agent.md](./InfTest%20接口文档智能体代理与主agent.md)  
> 联调步骤见 [InfTest_联调手册.md](./InfTest_联调手册.md)

---

## 1. plan_detail 七字段语义（孔明 UI 对齐）

上报 `POST /api/proxy-plan-task-submit` 的 `plan_detail` **仅含以下 7 个字段**（不增删）：

| 字段 | 含义 | 示例 |
|------|------|------|
| `test_objectives` | 测试目标（计划级） | 验证 v2.3 核心链路、风险可控 |
| `test_scope` | 测试范围 | 含：出险申报、赔付计算；不含：第三方内部逻辑 |
| `test_target` | **测试对象**（模块/版本/功能范围） | 权益核销前台（所属系统：理赔系统） |
| `test_environment` | 测试环境 | 预发环境 · 设备 · Mock |
| `resources` | 资源与分工 | 负责人、执行人、执行 Agent |
| `schedule` | 进度安排 | 需求确认 · 用例设计 · 执行 · 回归 |
| `deliverables` | 测试交付物 | 测试计划、用例、缺陷列表、报告 |

注意：

- **`test_target` 不要用 `project_name` 单独填充**（如「理赔系统」应写在括号里作所属系统）。
- 孔明 UI「04 测试策略」由平台用请求里的 `test_strategies[]` 渲染，**不在** `plan_detail` 内。
- 主 Agent 生成逻辑：`src/inftest/server/planDetailContent.ts`（中文兜底 + 后处理）。

---

## 2. 端到端流程（已实现）

```text
generate-plan → proxy-plan-task-submit
plan-task-publish → DATA_GEN → PAUSED (proxy: CHECK)
case-publish → COORDINATE → devices/occupy → EXECUTING → devices/releases → PAUSED (proxy: PAUSED)
task-report-generate → REFLECTING → SUCCESS + 报告上传
```

**设备台账（主 Agent → Proxy，2026-06-04）：**

| Proxy 路径 | 时机 | 主 Agent 代码 |
|------------|------|----------------|
| `POST /api/proxy/devices/occupy` | EXECUTING 开始前（已有 COORDINATE bind） | `deviceOccupancy.ts` / `ProxyClient.reportDevicesOccupy` |
| `POST /api/proxy/devices/releases` | EXECUTING 结束（成功/失败/终止，`finally`） | `ProxyClient.reportDevicesReleases` |

- 与 COORDINATE 子 Agent 调度分工：调度写 `device_scheduling/*`；occupy/releases 只同步孔明后台占用状态。
- 默认串行：任务级一次 occupy/release，传齐全部 `device_ids`。

---

## 3. 出站枚举（当前默认：字符串）

| agent_name | 阶段 |
|------------|------|
| `CASE_GENERATION_AGENT` | DATA_GEN |
| `DEVICE_SCHEDULING_AGENT` | COORDINATE |
| `CASE_EXECUTION_AGENT` | EXECUTING（含逐 case 上报） |
| `RESULT_ANALYSIS_AGENT` | REFLECTING |

| agent_status | 含义 |
|--------------|------|
| `CHECK` | 用例生成完成，等 case-publish |
| `RUNNING` | 阶段/用例执行中 |
| `SUCCESS` / `FAILED` | 阶段或用例结束 |
| `PAUSED` | 执行完成，等 task-report-generate |
| `TERMINATED` | 用户终止 |

代码：`src/inftest/adapters/updateTaskStatusPayload.ts`  
Legacy 数字：`INFTEST_PROXY_STATUS_ENUM_FORMAT=int`

---

## 4. 主要缺口（仍待对齐）

### 环境与 Proxy

- Proxy → 后端 502 / 400（配置、string enum、plan 数据是否存在）
- Proxy 进程需加载 `PROXY_DOWNSTREAM_AGENT_HTTP_BASE_URL`

### 字段 / 行为

| 项 | 状态 | 说明 |
|----|------|------|
| `generate-plan` 响应 `TestPlan` 结构 | ⚠️ | 实际返回 async ACK |
| `TEST_DATA_AGENT` | ❌ | 流水线无独立阶段 |
| `plan_images` / 多模态 | ❌ | 未接 |
| `plan_config_info` 去重/worker | ⚠️ | 部分落盘，逻辑未全接 |
| 并行 bind 文件竞态 | ⚠️ | 多 case 共写 `device_case_bind.json` |
| `plan-task-publish` 的 `tasks` | ✅ | 已取消必填；支持 `exec_id` 单任务 |

### 已解决（无需再跟）

- `/api/*` real 化（非 stub）
- EXECUTING 完成上报 `PAUSED`
- DATA_GEN 完成上报 `CHECK`
- case-publish 自动清 bind + 重 COORDINATE
- `device_parallel` 队列（env 开关）
- 状态上报 string enum（主 Agent 侧）
- EXECUTING 设备 occupy / releases（`deviceOccupancy.ts` + `ProxyClient`）

---

## 5. 完整差距表

逐字段 ✅/⚠️/❌ 详见 archive：[InfTest_主Agent接口未实现项清单.md](./archive/InfTest_主Agent接口未实现项清单.md)

API 速查原文详见 archive：[API_CONTRACT.md](./archive/API_CONTRACT.md)
