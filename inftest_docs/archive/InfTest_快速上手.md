# InfTest 快速上手（联调 / 运维一页纸）

> **最后更新：** 2026-06-01  
> 详细步骤见 [服务器部署流程](./InfTest_服务器部署流程与注意事项.md)、[服务启停](./InfTest_MainAgent_服务启动重启说明.md)。

---

## 1. 服务信息

| 项 | 值 |
|----|-----|
| 服务名 | `inftest-main-agent` |
| 监听 | `0.0.0.0:8787` |
| 健康检查 | `curl http://127.0.0.1:8787/health` |
| 配置 | `/etc/inftest-main-agent/config.json`、`/etc/inftest-main-agent/env` |
| 工作区 | `/data/inftest-workspace/<exec_id>/` |

---

## 2. 常用命令

```bash
# 启停
systemctl restart inftest-main-agent
systemctl status inftest-main-agent

# 日志
journalctl -u inftest-main-agent -f
journalctl -u inftest-main-agent --since '1 hour ago' | grep -E 'report_task_update|case-publish|subagent'

# 任务状态
curl -s http://127.0.0.1:8787/tasks/<exec_id> | python3 -m json.tool
```

---

## 3. 标准联调流程（stateful + real Agent）

```text
POST /api/generate-plan          → 生成计划
POST /api/plan-task-publish      → 用例生成 → PAUSED（等用户确认）
POST /api/case-publish           → 设备调度 + 执行 → PAUSED（等报告）
POST /api/task-report-generate   → 报告生成 → SUCCESS
```

### 3.1 case-publish（最常用）

```bash
systemctl restart inftest-main-agent   # env 变更后必须重启

curl -s -X POST http://127.0.0.1:8787/api/case-publish \
  -H 'Content-Type: application/json' \
  -d @/data/inftest-workspace/<exec_id>/input/case_publish_request.json
```

**说明：**

- 响应里 `task_status: PAUSED` 是**异步受理快照**，不是最终状态；用 `GET /tasks/<exec_id>` 查真实进度
- publish 会**自动清除** `device_scheduling/*` 绑定产物并重跑 COORDINATE（无需手删 bind 文件）
- 服务 **restart 恢复** 时：若 bind 已存在则跳过 COORDINATE（与 publish 行为不同）

### 3.2 多设备并行（可选）

```bash
# /etc/inftest-main-agent/env
INFTEST_CASE_QUEUE_MODE=device_parallel
```

维护 `inftest_execute_agent/device_agent/devices.json`（≥2 台设备）后 restart + case-publish。

设计细节：[多设备并行队列调度设计](./InfTest_主Agent多设备并行队列调度设计.md)

---

## 4. 关键环境变量

| 变量 | 用途 |
|------|------|
| `INFTEST_RUNNER` | `stateful`（生产） |
| `INFTEST_PROXY_BASE_URL` | Proxy 地址，如 `http://127.0.0.1:5050` |
| `INFTEST_EXECUTION_AGENT_CWD` | 执行 Agent 目录（含 `run_API.py`） |
| `INFTEST_REPORT_AGENT_CWD` | 报告 Agent 目录 |
| `INFTEST_DEVICE_AGENT_CWD` | 设备调度 Agent 目录 |
| `INFTEST_REAL_DEVICE_SCHEDULER` | `1` 启用真实 COORDINATE |
| `INFTEST_CASE_QUEUE_MODE` | `serial`（默认）或 `device_parallel` |
| `INFTEST_EXECUTION_MODEL` | 执行 Agent 使用的模型名 |
| `INFTEST_PROXY_STATUS_ENUM_FORMAT` | 默认 **string**；legacy 数字设 `int` |

---

## 5. 任务状态上报（Proxy）

主 Agent 出站 `POST {PROXY}/api/proxy-update-task-status`：

```json
{
  "task_id": "exec-agent-test-001",
  "agent_name": "CASE_EXECUTION_AGENT",
  "agent_status": "RUNNING",
  "total_tokens": 0,
  "output_json": "",
  "step_log": "Case case-001 executing",
  "start_time": "2026-06-01T09:07:50Z",
  "end_time": "2026-06-01T09:07:50Z"
}
```

`agent_name` / `agent_status` 默认传 **Proto 枚举名字符串**（非数字）。  
Proxy / 后端需同步支持字符串解析，否则可能 400。

枚举对照见 [未实现项清单 §2.3](./InfTest_主Agent接口未实现项清单.md#23-任务状态上报proxy-api)。

---

## 6.  workspace 产物速查

```text
/data/inftest-workspace/<exec_id>/
├── input/case_publish_request.json
├── case_generation/test_cases.json
├── device_scheduling/
│   ├── device_case_bind.json      # 当前 case 切片（并行时会被覆写，已知限制）
│   ├── device_case_bind.full.json # COORDINATE 全量备份
│   └── schedule_info.json
├── execution/
│   ├── case_queue.json            # serial | device_parallel
│   ├── cases/<case_id>/case_result.json
│   └── results/summary.json
└── analysis/report_agent_output/
```

---

## 7. 常见问题

| 现象 | 可能原因 | 处理 |
|------|----------|------|
| case-publish 后仍跑旧 bind | 主 Agent 未 restart | `systemctl restart inftest-main-agent` |
| `executor unresponsive: no heartbeat` | 设备 cmd_executor 未连 WS | 查 `curl :5000/api/cmd-bridge/executors` |
| `401 该令牌状态不可用` | 执行 Agent API Key 失效 | 更新 `inftest_execute_agent/.env` |
| proxy 502 / 400 | Proxy 未加载配置或字段不兼容 | 查 proxy env；确认 string enum 已支持 |
| 并行时 case 绑错设备 | 共享 `device_case_bind.json` 竞态 | 暂用 `serial`；或等 Main Agent per-case bind 修复 |

---

## 8. 延伸阅读

- [接口清单](./InfTest_当前需要对接的接口清单.md)
- [未实现项清单](./InfTest_主Agent接口未实现项清单.md)
- [当前可用 Agent 联调测试计划](./InfTest_当前可用Agent联调测试计划.md)
- [文档索引](./README.md)
