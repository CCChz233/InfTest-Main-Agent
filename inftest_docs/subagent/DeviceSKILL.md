# Device Agent 调用技能

本技能用于**查询设备并筛选出可用设备**。主 Agent 通过 CLI 触发，从约定路径读取结果。所有路径均相对于仓库根目录。

---

## 1. 调用方式（CLI）

```bash
python -m device_agent search \
  --proxy-url 172.31.1.79:5050 \
  --payload '{"user_id":"u001","project_id":"xh"}'
```

### 参数

| 参数 | 必填 | 说明 |
|------|------|------|
| `--proxy-url` | 是 | 代理 HTTP 根地址，例 `172.31.1.79:5050` |
| `--payload` | 否 | 请求体 JSON 字符串或 `@<file>`，默认 `{}` |
| `--fail-if-empty` | 否 | 无可用设备时返回退出码 `5`（默认 `0`） |

---

## 2. 结果在哪里取

### 主产物

**路径**：`device_agent/available_devices.json`（CLI 默认）；主 Agent COORDINATE 写入 `{workspace}/device_scheduling/available_devices.json`。

**格式**：

```json
{
    "devices": [
        "SM02G4061977180",
        "SM02G40619140446"
    ]
}
```

`devices` 是可用设备的 `device_id` 字符串数组（已去重）。

**可用判定**：设备同时满足 `status == "online"` 且 `plan_id` 为空。

每次运行都会**覆盖**此文件。

---

## 3. 退出码

| 码 | 含义 | 主 Agent 应对 |
|----|------|--------------|
| `0` | 成功（可能有设备，也可能为空） | 读取 `available_devices.json` |
| `2` | 参数错误 | 检查 `--proxy-url` / `--payload` |
| `3` | 代理返回非 2xx | 代理或上游故障 |
| `4` | 网络失败（连接 / 超时） | 重试或检查网络 |
| `5` | 无可用设备（仅 `--fail-if-empty`） | 等待或回退策略 |
