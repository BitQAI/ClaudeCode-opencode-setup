# Claude Desktop / CLI 接 OpenCode Go —— 配置总览

这份文档是当前环境唯一的权威说明。所有结论都来自对 `app.asar`、CLI 二进制、以及真实请求的实测，
不是官方文档的转述。

---

## 1. 架构

```
Claude Desktop (3P 模式)
  └─ Claude Code CLI (子进程, ~/.claude 配置)
       └─ HTTP → 本地网关 http://127.0.0.1:8799   ← ccd_gateway.py
            └─ HTTPS → https://opencode.ai/zen/go  ← 真实上游
```

两条独立链路，密钥互不相干：

| 链路 | 密钥 | 位置 | 是否需改动 |
|---|---|---|---|
| Desktop → 网关 | `local-gateway-key` | 3P profile 的 `inferenceGatewayApiKey`（Desktop 启动后密封为 `__sealed__:v1:…`） | ❌ 网关不校验，永远不用改 |
| 网关 → 上游 | `oc_sk_…` | `~/.claude-desktop-opencode/config.json` 的 `upstream_api_key` | ✅ 换额度只用改这里 |

**常见误解**：换上游 key 后 Desktop 设置里看到的仍是 `local-gateway-key`，这是正常的。

---

## 2. 关键文件

| 路径 | 作用 |
|---|---|
| `~/.claude-desktop-opencode/config.json` | 网关配置（含上游 key，600 权限） |
| `~/.claude-desktop-opencode/gateway/ccd_*.py` | 网关源码 |
| `~/.claude-desktop-opencode/route-map.json` | 上游模型 → 路由名的持久映射 |
| `~/.claude-desktop-opencode/gateway.log` | 请求日志（含路由、状态码、耗时） |
| `~/.claude-desktop-opencode/usage-log*.csv` | 额度快照 |
| `~/Library/Application Support/Claude-3p/configLibrary/<id>.json` | Desktop 3P profile |
| `~/Library/Application Support/Claude-3p/claude_desktop_config.json` | MCP 服务器 + Desktop 偏好 |
| `~/.claude/settings.json` | CLI 用户设置（`autoCompactWindow` 等） |
| `~/.claude/CLAUDE.md` | 全局行为规范（含强制 Exa 策略） |
| LaunchAgent `com.bitqai.ccd-gateway` | 网关开机自启 |

---

## 3. 日常命令

```bash
ccd-key oc_sk_xxx      # 换上游 key：写配置 → 清路由缓存 → 重启网关 → 打印路由
ccd-usage              # 查额度（含与上次快照的差值换算成 $/小时）
ccd-usage --history    # 历史快照
python3 ~/.claude-desktop-opencode/gateway/ccd_routes.py refresh   # 只刷新路由表
launchctl kickstart -k gui/$(id -u)/com.bitqai.ccd-gateway         # 重启网关
```

---

## 4. 模型路由

### 4.1 为什么需要路由名

Desktop 3P 只接受 Anthropic 风格 id，上游是 `deepseek-v4.1-flash` 这类厂商 id，中间必须有映射。
路由名同时受三方约束：

1. **Desktop 的 `Mo()` 校验**：不得含厂商词（`deepseek|minimax|qwen|kimi|glm|gpt|…`），
   且必须含 `claude|sonnet|opus|haiku|fable|mythos|anthropic`。不满足会被选择器直接过滤。
2. **不得与发布目录的规范 id 撞名**，否则目录里的官方名会盖掉我们的 `display_name`。
3. **Claude Code CLI 最好认识**：陌生名字会打 `unrecognized_model` 并按 200k 上下文处理。

当前用 mythos/fable 系列绕开三者，并在池子用尽后回退到 `claude-mythos-N`。

### 4.2 列表来源：上游 `/v1/models`（不探通）

`free_scan.probe = false`，直接信任上游目录，一次请求拿全量。代价是目录里残留的下线模型
也会出现，点开才报错。要逐个验真时把 `probe` 设为 `true`。

> 探通方案不可靠：并发探针会触发账号限流，之后**所有**模型统一返回
> `api_error: Upstream request failed: Model is unavailable`，约 60–75 秒才恢复。

### 4.3 协议白名单（关键过滤）

目录里 37 个模型，只有部分真的支持 Anthropic `/v1/messages`。按厂商过滤：

```json
"protocol_families": ["claude", "deepseek", "kimi", "minimax", "qwen", "hy"]
```

| 支持 | 不支持（返回 400 `ModelProtocolUnsupported`） |
|---|---|
| `claude` `deepseek` `kimi` `minimax` `qwen` `hy` | `gpt` `gemini` `grok` `glm` `mimo` `longcat` `muse` `omen` `step` `beam` |

`hy` 家族（`hy3` / `hy4` / `hy4-flash` / `hy4-preview`）是后来才支持 Anthropic 协议的。
新增厂商支持时，把它加进这个数组即可。

**非对话模型排除**：

```json
"exclude_keywords": ["embedding"]
```

`qwen3-embedding-8b` 属于向量模型，虽能通过厂商过滤，但 `/v1/messages` 必定 400。

### 4.4 effort

| 路由名族 | effort 行为 |
|---|---|
| `claude-mythos-*` / `claude-fable-*` | Desktop 给完整五档（low…max），**按用户选择**透传（`effort_mode=client`） |
| 其它（如 `claude-sonnet-4-5`） | Desktop 只给 thinking 模式，**强制使用路由配置的固定值**，标签里标注（如 `· max`） |

上游 `deepseek` / `minimax` / `kimi` 等对五档都接受，差异体现在思考长度与耗时。

### 4.5 1M 变体

`supports1m: true` 时 Desktop 会为每个模型多生成一个 `[1m]` 条目。它**不是独立上游路由**，
只是同一模型带 `context-1m-2025-08-07` beta 头。选择器里条目数因此翻倍。

---

## 5. 上下文与自动压缩

配置项：`~/.claude/settings.json` → `"autoCompactWindow": 953000`

CLI 的实际算法（从二进制中提取，非文档）：

```js
effectiveWindow = min(模型窗口, autoCompactWindow) − min(maxOutputTokens, 20000)
compactAt       = effectiveWindow − 13000
warnAt          = compactAt − 20000
blockedAt       = effectiveWindow − 3000
```

`autoCompactWindow = 953000` 时：

| 档位 | token |
|---|---|
| 警告 | 900,000 |
| **自动压缩** | **920,000** |
| 硬阻塞 | 930,000 |

**重要**：这是上限，实际取 `min(模型窗口, 953000)`。若模型名是 CLI 不认识的、且没走
`[1m]` 变体，窗口只有 200k，压缩点会退回 167,000。

`950,000` 是另一个概念——catalog 里 Claude 模型的 `hard_limit`（模型硬上限），与压缩阈值无关。

**成本提示**：窗口开得越大，单次请求携带的上下文越大。实测 920K 窗口下平均每次调用
33 万 token；同样的调用频次下，窗口降到 200K 可把 token 消耗压到约 30%。

---

## 6. 搜索：强制 Exa

### 6.1 内置 web_search 的真实可用性（实测）

| 模型 | 内置 `web_search_20250305` |
|---|---|
| `claude-haiku-5-5` | ✅ 真实搜索（可验证到真实 URL） |
| `minimax-m3.1-flash` | ✅ |
| `kimi-k3` | ✅ |
| `deepseek-v4.1-flash` | ❌ 会回答"我无法联网" |
| `qwen3.8-max` | ❌ 不调用 |
| `hy4-flash` | ❌ 不调用 |

内置搜索是 Anthropic 的 **server tool**，由上游代为执行。部分模型会**伪造**
`server_tool_use` + `web_search_tool_result` 块，看起来像搜索结果，实际是编的。

### 6.2 Exa MCP（当前统一的搜索入口）

注册在 Desktop 的 `claude_desktop_config.json`：

```json
"mcpServers": {
  "exa": {
    "command": "/Users/huajun/.claude-desktop-opencode/mcp/exa/exa-mcp",
    "args": [],
    "env": { "EXA_API_KEY": "…" }
  }
}
```

注意这个文件的 schema **只接受 stdio**（`command` / `args` / `env` / `extensionId`），
写 `type:"http"` 或 `url` 会被判定 invalid 并整条丢弃（启动时会弹 "Some MCP servers couldn't be loaded"）。

可用工具：

| 工具 | 用途 |
|---|---|
| `mcp__exa__web_search_exa` | 网页搜索，返回清洗正文 |
| `mcp__exa__web_fetch_exa` | 抓取指定 URL 的完整 markdown |
| `agent_run` | 多步研究 Agent（默认关闭，需在 env 加 `ENABLED_TOOLS` 才启用） |

### 6.3 一键安装（推荐）

```bash
bash setup-exa-mcp.sh --key <EXA_API_KEY>   # 安装 exa-mcp-server + 注册 stdio MCP + 写入策略
bash setup-exa-mcp.sh --status              # 检查注册形态是否合法
bash setup-exa-mcp.sh --remove              # 只移除 mcpServers.exa，保留已装文件
```

或通过主安装脚本：`bash setup-desktop-opencode.sh --exa <EXA_API_KEY>`。
脚本会先备份 `claude_desktop_config.json` 和 `CLAUDE.md`，再写入。

### 6.4 强制策略

1. `~/.claude/CLAUDE.md` 已写入"联网检索强制使用 Exa"的规范，覆盖 CLI 与 Desktop 会话。
2. 如需彻底断掉内置搜索这条退路，可在 Desktop 偏好里设
   `"coworkWebSearchEnabled": false`（改完需重启 Desktop；要恢复就改回 `true`）。

---

## 7. 额度监控

### 7.1 两个接口（都只认 `Authorization: Bearer <key>`，用 `x-api-key` 会 401）

| 接口 | 返回 |
|---|---|
| `/zen/go/v1/usage` | 只有百分比（rolling / weekly / monthly） |
| `/console/api/go/status` | **绝对值** `usedMicroCents` / `limitMicroCents`，含五小时窗口 |

`MicroCents ÷ 1e8 = 美元`。当前额度：5 小时 $12、每周 $30、每月 $60。

无逐条请求日志（`/v1/logs`、`/v1/requests` 均 404），所以"某小时花了多少"要用
`ccd-usage` 快照算差值，配合 transcript 的 token 数换算。

### 7.2 多个 key = 多个独立账号

不同 key 可能属于不同账号，额度互不相通。切换后旧基线会失真，因此 `usage-log.csv`
按账号归档：

```bash
usage-log.csv                      # 当前账号
usage-log.account-<id>.csv         # 历史账号
```

### 7.3 消耗换算（实测）

`$24.41/小时` 对应约 1.365 亿 token/小时（绝大部分是 `cache_read`），
折合约 **$0.18 / 百万 token**。

---

## 8. CLI 与 Desktop 的差异

| 项目 | Desktop（3P） | 独立 CLI |
|---|---|---|
| 上游地址 | 经网关 `127.0.0.1:8799` | 直接读 `settings.json` 的 `ANTHROPIC_BASE_URL` |
| 密钥 | profile 里的 `local-gateway-key`（不校验） | `settings.json` 的 `env.ANTHROPIC_API_KEY` |
| 模型名 | 网关路由名（`claude-mythos-*`） | 任意 Anthropic 风格名 |
| 压缩 | `autoCompactWindow`（共用） | 同左 |
| 搜索 | Exa MCP（Desktop 注入） | 需自行配置 MCP 或用内置 |
| 配置目录 | `Claude-3p/` | `~/.claude/`（或 `CLAUDE_CONFIG_DIR`） |
| Windows 版 | 同一套规则，Node 实现（`desktop/windows/`）：动态发现/协议白名单/额度查询已对齐，`probe` 与一键换 key 未实现 | — |

`~/.claude/settings.json` 的 `env` 块曾指向"绕过网关直连上游 + 废弃模型"，
已清空；现在只保留 `autoCompactWindow` 和常规偏好，避免与网关路由打架。

---

## 9. 故障排查

| 现象 | 原因 | 处理 |
|---|---|---|
| 启动弹 "Some MCP servers couldn't be loaded" | `mcpServers` 用了 `type:"http"` / `url` | 改成 `command` + `args` + `env` |
| 请求 400 `unknown model 'xxx-20251101'` | dated id 未命中路由 | 路由表按 `canonical()` 归一化匹配；确认该模型仍在列表 |
| 全部模型同时 400 `Model is unavailable` | 并发探针触发账号限流 | 停 60–75 秒自动恢复；不要开 `probe: true` 高并发 |
| 400 `ModelProtocolUnsupported` | 该厂商不支持 Anthropic 协议 | 从 `protocol_families` 移除 |
| 400 `isn't included in OpenCode Go` | 模型不在套餐内（如 `hy4-flash-free`） | 换等价付费模型，或换有额度的 key |
| 选择器名字显示成 `Sonnet 4.5` 等官方名 | 路由名与发布目录撞名 | 换名字（避免目录内规范 id） |
| 上下文在 167K 就压缩 | 模型名 CLI 不认识且未用 `[1m]` 变体 | 用 `[1m]` 变体 |
| 额度突然暴涨 | 大窗口 + 高频工具调用 | 降 `autoCompactWindow`、`/clear` 大会话 |

---

## 10. 变更历史要点

- 路由名从 `claude-opus-4-5` 改成 `claude-sonnet-4-5` 固定默认（Desktop 会记住用户选择）
- 列表从静态 `inferenceModels` 改成网关 discovery（profile 省略该字段）
- 未知路由不再回退到第一条，改为明确 400
- 扫描从"探通"改为"信任目录"（并发探针会限流）
- 增加协议厂商白名单与非对话模型排除
- MCP 从 http 改成 stdio（schema 只认 stdio）
- 强制 Exa 策略写入 `CLAUDE.md`
