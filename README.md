# InfTest Main Agent

[![Bun](https://img.shields.io/badge/runtime-Bun-black?style=flat-square&logo=bun)](https://bun.sh/)

**InfTest 主 Agent**：基于本仓库 CCB 运行时，通过 HTTP 对接智能体代理服务，编排「计划 → 用例生成 → 设备调度 → 执行 → 报告」测试闭环，并通过 CLI 调用执行 / 报告 / 设备调度子 Agent。

> 底层 REPL / CCB 特性说明见 [README_CCB.md](./README_CCB.md) 与 [docs/](docs/)（Mintlify 站点）。

---

## 架构概览

```text
代理服务 ──HTTP──► 主 Agent :8787
                      │
                      ├── StatefulRunner（阶段：DATA_GEN → COORDINATE → EXECUTING → REFLECTING）
                      ├── CLI 子进程（scripts/inftest_real_*_adapter.py）
                      └── 出站 ──► Proxy :5050（状态上报、计划/报告）
```

主逻辑代码目录：`src/inftest/`（入口 `scripts/inftest_task_api.ts` → `server/taskApi.ts`）。

---

## 前置条件

- [Bun](https://bun.sh/) >= 1.2（生产建议 `bun upgrade`）
- 生产环境：`INFTEST_RUNNER=stateful`
- 子 Agent 仓库路径通过 env 配置（见联调手册）

---

## Quick Start

### 安装

```bash
cd InfTest-Main-Agent
bun install
```

### 本地启动 HTTP 服务

```bash
bun run inftest:server
# 等价：bun run scripts/inftest_task_api.ts
```

默认监听 `http://0.0.0.0:8787`。

### 健康检查

```bash
curl http://127.0.0.1:8787/health
```

### 生产（systemd）

```bash
systemctl restart inftest-main-agent
curl http://127.0.0.1:8787/health
```

配置：`/etc/inftest-main-agent/config.json`、`/etc/inftest-main-agent/env`。

---

## 标准联调顺序

```text
POST /api/generate-plan
POST /api/plan-task-publish      → 用例生成（PAUSED，等 case-publish）
POST /api/case-publish           → 调度 + 执行
POST /api/task-report-generate   → 报告
```

`plan-task-publish` 不强制 `tasks` 数组，可只传 `exec_id` + `plan_detail`。

详见 [inftest_docs/InfTest_联调手册.md](./inftest_docs/InfTest_联调手册.md)。

---

## 常用脚本

| 命令 | 说明 |
|------|------|
| `bun run inftest:server` | 启动主 Agent HTTP API |
| `bun run inftest:fake-e2e` | 本地假 E2E |
| `bun test src/inftest/__tests__/` | InfTest 单测 |

---

## 开发

```bash
bun test src/inftest/__tests__/updateTaskStatusPayload.test.ts
bun test src/inftest/__tests__/plannerApiStub.test.ts
```

| 路径 | 职责 |
|------|------|
| `src/inftest/server/taskApi.ts` | HTTP 路由 |
| `src/inftest/server/plannerApiRealHandler.ts` | `/api/*` 业务 |
| `src/inftest/server/taskExecutionService.ts` | 异步调度 |
| `src/inftest/StatefulRunner.ts` | 阶段流水线 |
| `src/inftest/skills/` | 各阶段 Skill |
| `src/inftest/adapters/SubAgentAdapter.ts` | 子 Agent CLI |

---

## 文档

| 读者 | 文档 |
|------|------|
| **AI Agent 冷启动** | [inftest_docs/AGENT_CONTEXT.md](./inftest_docs/AGENT_CONTEXT.md) |
| **人类联调 / 运维** | [inftest_docs/InfTest_联调手册.md](./inftest_docs/InfTest_联调手册.md) |
| **接口差距摘要** | [inftest_docs/InfTest_接口实现对照.md](./inftest_docs/InfTest_接口实现对照.md) |
| **上游协议全文** | [inftest_docs/InfTest 接口文档智能体代理与主agent.md](./inftest_docs/InfTest%20接口文档智能体代理与主agent.md) |
| **文档索引** | [inftest_docs/README.md](./inftest_docs/README.md) |
| **英文 README** | [README_EN.md](./README_EN.md) |

---

## CCB 运行时（本仓库其余部分）

本仓库同时包含 **Claude Code Best (CCB)** 逆向实现：交互式 CLI、`bun run dev`、特性开关等。

- CCB 说明：[README_CCB.md](./README_CCB.md)
- 在线文档：[ccb.agent-aura.top](https://ccb.agent-aura.top/)（源码在 `docs/`）

做 **InfTest** 任务时以 `inftest_docs/AGENT_CONTEXT.md` 为准，不要按 CCB REPL 思路改 InfTest 业务代码。
