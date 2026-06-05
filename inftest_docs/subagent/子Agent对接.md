# 子 Agent 对接（主 Agent 视角）

> 主 Agent 通过 **CLI 子进程**调用，不对平台暴露 HTTP。适配脚本在 `InfTest-Main-Agent/scripts/`。

---

## 执行 Agent

**适配器：** `scripts/inftest_real_execution_agent_adapter.py`  
**工作目录：** `INFTEST_EXECUTION_AGENT_CWD`（含 `run_API.py`）  
**依赖服务：** `front/api_server.py`（默认 `:5000`）

```bash
python run_API.py execute \
  --user-id u001 --project-id xh \
  --task-id <exec_id> \
  --device-case-bind @<workspace>/device_scheduling/device_case_bind.json \
  --used-model <model>
```

**产物：** `execution/cases/<case_id>/case_result.json`  
**bind 格式：** 见 workspace `device_scheduling/device_case_bind.full.json`

详细说明（历史）：[archive/subagent/用例执行agent.md](../archive/subagent/用例执行agent.md)

---

## 报告 Agent

**适配器：** `scripts/inftest_real_report_agent_adapter.py`  
**工作目录：** `INFTEST_REPORT_AGENT_CWD`（含 `run_report.py`）

```bash
python run_report.py \
  --customer 新华 --project-id xh \
  --log-file <case_result.json> \
  --doc <requirements.docx> \
  --output <output_dir>
```

**依赖：** OpenAI-compatible 模型（`BASE_URL` / `MODEL` / `API_KEY` in `.env`）

详细说明（历史）：[archive/subagent/报告生成agent.md](../archive/subagent/报告生成agent.md)

---

## 设备调度

**实现：** `DeviceCoordinateSkill` 内直接调用 `device_agent search`（见 [DeviceSKILL.md](./DeviceSKILL.md)），再在主 Agent 内完成 case↔device 绑定。  
**工作目录：** `INFTEST_DEVICE_AGENT_CWD` 指向 `device_agent` 仓库根目录。  
**设备列表：** Proxy 实时查询 → `device_scheduling/available_devices.json`（online 且 plan_id 为空）。

**孔明设备台账（主 Agent，非子 Agent）：** `EXECUTING` 开始前/结束后由主 Agent 调 proxy `devices/occupy`、`devices/releases`（见 [联调手册 §4](../InfTest_联调手册.md)）。与 COORDINATE 的 device_agent search 无关。

```bash
export INFTEST_REAL_DEVICE_SCHEDULER=1
export INFTEST_DEVICE_AGENT_CWD=/path/to/device_agent
export INFTEST_DEVICE_AGENT_PYTHON=/path/to/python
export INFTEST_PROXY_BASE_URL=http://172.31.1.79:5050
# 可选：INFTEST_DEVICE_SEARCH_PAYLOAD='{"user_id":"u001","project_id":"xh"}'
```
