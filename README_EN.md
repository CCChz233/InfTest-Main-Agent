# InfTest Main Agent

[![Bun](https://img.shields.io/badge/runtime-Bun-black?style=flat-square&logo=bun)](https://bun.sh/)

**InfTest Main Agent** orchestrates the test lifecycle (plan → case generation → device scheduling → execution → reporting) over HTTP for a proxy/platform service, and invokes child agents (execution, report, device scheduler) via CLI adapters.

> For the underlying CCB REPL runtime, see [README_CCB.md](./README_CCB.md) and [docs/](docs/).

---

## Architecture

```text
Proxy ──HTTP──► Main Agent :8787
                    │
                    ├── StatefulRunner (DATA_GEN → COORDINATE → EXECUTING → REFLECTING)
                    ├── CLI adapters (scripts/inftest_real_*_adapter.py)
                    └── Outbound ──► Proxy :5050 (status / plan / report upload)
```

Core code: `src/inftest/` · Entry: `scripts/inftest_task_api.ts` → `server/taskApi.ts`.

---

## Prerequisites

- [Bun](https://bun.sh/) >= 1.2
- Production: `INFTEST_RUNNER=stateful`
- Child agent paths via env (see ops guide)

---

## Quick Start

```bash
bun install
bun run inftest:server
curl http://127.0.0.1:8787/health
```

Production (systemd): `inftest-main-agent` on port `8787`, config under `/etc/inftest-main-agent/`.

---

## Integration flow

```text
POST /api/generate-plan
POST /api/plan-task-publish
POST /api/case-publish
POST /api/task-report-generate
```

`plan-task-publish` does **not** require a `tasks` array; `exec_id` + `plan_detail` is accepted.

Details: [inftest_docs/InfTest_联调手册.md](./inftest_docs/InfTest_联调手册.md) (Chinese ops guide).

---

## Scripts

| Command | Description |
|---------|-------------|
| `bun run inftest:server` | Start HTTP API |
| `bun run inftest:fake-e2e` | Local fake E2E |
| `bun test src/inftest/__tests__/` | InfTest unit tests |

---

## Documentation

| Audience | Doc |
|----------|-----|
| **AI agent cold start** | [inftest_docs/AGENT_CONTEXT.md](./inftest_docs/AGENT_CONTEXT.md) |
| **Ops / integration** | [inftest_docs/InfTest_联调手册.md](./inftest_docs/InfTest_联调手册.md) |
| **API gap summary** | [inftest_docs/InfTest_接口实现对照.md](./inftest_docs/InfTest_接口实现对照.md) |
| **Protocol (authoritative)** | [inftest_docs/InfTest 接口文档智能体代理与主agent.md](./inftest_docs/InfTest%20接口文档智能体代理与主agent.md) |
| **Index** | [inftest_docs/README.md](./inftest_docs/README.md) |
| **Chinese README** | [README.md](./README.md) |

---

## CCB runtime

This repo also ships **Claude Code Best (CCB)** (`bun run dev`, feature flags, Mintlify docs at [ccb.agent-aura.top](https://ccb.agent-aura.top/)).

- CCB readme: [README_CCB.md](./README_CCB.md)

For InfTest work, read `inftest_docs/AGENT_CONTEXT.md` first; do not apply CCB REPL patterns to InfTest business logic.
