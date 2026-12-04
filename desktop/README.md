# Claude Desktop × OpenCode Go（3P 本地网关）

> 本目录是 [ClaudeCode-opencode-setup](https://github.com/BitQAI/ClaudeCode-opencode-setup) 的**桌面端**部分。
> 终端 `claude` CLI 与 IDE 扩展请用仓库根目录的 `setup-claude-opencode.sh`。

**两个平台各有一套实现，语义一致（同一套路由、profile 结构、日志字段）：**

| 平台 | 入口 | 运行时 | 自启 | 文档 |
|---|---|---|---|---|
| **macOS** | [`setup-desktop-opencode.sh`](./setup-desktop-opencode.sh) | `python3`（标准库） | LaunchAgent（`KeepAlive`） | 本文（下方内容均指 macOS） |
| **Windows 10/11** | [`windows/setup.mjs`](./windows/setup.mjs) | Node 18+ | 计划任务 + `HKCU\...\Run`（`supervise` 守护） | [`windows/README.md`](./windows/README.md) |

下文以 macOS 为例（命令、路径、日志位置）；Windows 的对应差异（`%USERPROFILE%\.claude-desktop-opencode\`、
`%LOCALAPPDATA%\Claude-3p\` 等）在 [`windows/README.md`](./windows/README.md) 里逐项对照。

让 **Claude Desktop**（官方 App）跑在 **OpenCode Go** 的 DeepSeek 模型上：
默认的 Sonnet 槽位对应 `deepseek-v4.1-flash`，推理强度固定 `max`。

```
Claude Desktop（第三方推理 / Gateway 模式）
        │  http://127.0.0.1:8799
        ▼
本地网关（Python 3 标准库，仅监听 127.0.0.1；Windows 版为 Node）
        │  改写 model + 强制 effort=max + 注入会话头
        ▼
https://opencode.ai/zen/go/v1/messages
```

一条命令安装，一条命令还原；上游 API Key 只存在本机配置里（权限 `600`），不写进 Claude 的 profile。

---

## 1. 为什么必须有一层本地转发

实测环境：Claude Desktop `1.52386.6`（`/Applications/Claude.app`），macOS。

| 想当然的做法 | 实测结果 | 结论 |
|---|---|---|
| 让桌面端直连 OpenCode Go，模型名写 `deepseek-v4.1-flash` | profile 能加载，但该条目被**模型名校验剔除**，选择器里只剩 Claude 风格的名字 | ✗ |
| 桌面端发 `claude-sonnet-4-5`，指望上游认这个名字 | 上游返回 `401 ModelError: Model ... is not supported` | ✗ |
| 桌面端直连第三方上游做凭据探测 | 日志 `[custom-3p] Gateway /v1/models non-OK status 404`，界面报 `The provider rejected your credentials` | ✗ |

三个约束同时成立：**桌面端只接受 Anthropic 风格模型名**、**上游只认自己的模型名**、**桌面端直连第三方会被凭据探测拦住**。
所以中间必须有一层转发，把"桌面端看到的 Claude 名"翻译成"上游认识的 deepseek 名"。

### 1.1 不需要自签证书

网上流传的绕过方案要求"本地 HTTP 必须套一层 HTTPS + 信任根证书"。
实测桌面端的网关地址校验是 **https，或 loopback 上的 http**（应用包内 `cs({allowLoopbackHttp:true})`），
因此 `http://127.0.0.1:8799` 直接可用，**不需要自签证书、不需要安装根证书**，对系统的侵入更小。

### 1.2 也不能靠"把某个模型名直接映射成 deepseek"

桌面端在把 profile 交给推理层之前会先做模型名校验，非 Anthropic 风格的条目会被剔除；
反过来上游也不认 `claude-*`。两侧的校验都在本地进程之外/之内各做一次，
没有配置文件层面的"改个名字"的余地，因此本方案选择最小改动：**在 loopback 上放一个只做翻译的进程**。

---

## 2. 模型映射

列表不是写死的，而是**每次启动向网关要一次**：3P profile 里不写 `inferenceModels`，
网关的 `/v1/models` 直接反映上游 `GET /v1/models` 的当前目录。换 key、上游上新模型，
重启 Desktop 后自动出现，不用改配置。

### 2.1 只收录"真能对话"的模型

上游目录里 30+ 个模型，并非都支持 Anthropic `/v1/messages`。网关按厂商过滤：

```json
"protocol_families": ["claude", "deepseek", "kimi", "minimax", "qwen", "hy"]
```

| 支持 | 不支持（400 `ModelProtocolUnsupported`） |
|---|---|
| `claude` `deepseek` `kimi` `minimax` `qwen` `hy` | `gpt` `gemini` `grok` `glm` `mimo` `longcat` `muse` `omen` `step` `beam` |

上游补充协议支持后，把厂商名加进这个数组即可。另有 `exclude_keywords`（默认 `["embedding"]`）
排除向量/重排等非对话模型。

### 2.2 路由名的三条硬约束

路由名同时要满足：① 通过 Desktop 的厂商词/家族词校验（不得含 `deepseek|minimax|…`，
必须含 `claude|sonnet|opus|haiku|fable|mythos|anthropic`）；② 不与发布目录的规范 id 撞名，
否则官方名会盖掉显示名；③ 最好是 Claude Code CLI 认识的，否则会按 200k 上下文处理并告警。

因此新模型优先分配 `claude-mythos-*` / `claude-fable-*` 系列，池子用尽后回退 `claude-mythos-N`。

### 2.3 默认模型与 effort

`claude-sonnet-4-5` 固定占用 Sonnet 槽位（Desktop 会记住用户选择，改名会让旧选择失效），
指向 `deepseek-v4.1-flash` + `effort=max`。

| 路由名族 | effort 行为 |
|---|---|
| `claude-mythos-*` / `claude-fable-*` | Desktop 给完整五档（low…max），按用户选择透传 |
| 其它（如 `claude-sonnet-4-5`） | Desktop 只给 thinking 模式，强制用配置值，标签里标注 `· max` |

### 2.4 1M 上下文

路由声明 `supports1m: true` 后，由 **Desktop 自己**生成 `[1m]` 条目（同一上游模型加
`context-1m-2025-08-07` beta 头），网关不需要为它单开路由。选择器里条目数因此翻倍。

长会话请选带 1M 的档位，否则自动压缩会按 200K 窗口在每 ~16.7 万 tokens 触发一次
（压缩点算法见 §9）。

---

## 3. 安装

前置：macOS、已安装 Claude Desktop、Python 3.8+。

```bash
git clone https://github.com/BitQAI/ClaudeCode-opencode-setup.git
cd ClaudeCode-opencode-setup/desktop
bash setup-desktop-opencode.sh
```

首次运行会提示输入 OpenCode Go API Key（在 <https://opencode.ai/zen> 获取，`sk-` 开头）。
安装脚本会：

1. 备份桌面端现有 3P 配置项（只备份 `configLibrary/` 与 `claude_desktop_config.json`、`config.json`，**不动** VM/Cache 数据）；
2. 把网关代码装到 `~/.claude-desktop-opencode/gateway/`，写入 `config.json`（权限 `600`）；
3. 写入 3P profile（`~/Library/Application Support/Claude-3p/configLibrary/<uuid>.json` + `_meta.json`），置 `deploymentMode = "3p"`；
4. 安装 LaunchAgent `com.bitqai.ccd-gateway`（`RunAtLoad` + `KeepAlive`，开机常驻）；
5. 重启 Claude Desktop。

装完在桌面端界面上应能看到底部为 `Gateway`、模型选择器显示 `DeepSeek V4.1 Flash · max`。

### 3.1 验证

```bash
bash setup-desktop-opencode.sh --status          # 配置 + 网关自检 + profile + LaunchAgent
curl -s http://127.0.0.1:8799/v1/models          # 应返回 3 条 route
python3 ~/.claude-desktop-opencode/gateway/ccd_gateway.py logs -n 40
```

在桌面端随便发一条消息，日志里会出现：

```
POST /v1/messages claude-sonnet-4-5 -> deepseek-v4.1-flash effort=max status=200 2181ms
```

---

## 4. 命令一览

| 命令 | 作用 |
|---|---|
| `bash setup-desktop-opencode.sh` | 安装 / 重新部署 |
| `bash setup-desktop-opencode.sh --status` | 查看网关、profile、LaunchAgent 状态（含 `GET /v1/models` 自检） |
| `bash setup-desktop-opencode.sh --key sk-xxxx` | 更新 OpenCode Go Key（不带参数则交互输入） |
| `bash setup-desktop-opencode.sh --port 8899` | 修改网关监听端口 |
| `bash setup-desktop-opencode.sh --effort high` | 修改推理强度：`low\|medium\|high\|xhigh\|max` |
| `bash setup-desktop-opencode.sh --local-title on` | 标题请求改为网关本地应答（默认 `off`） |
| `bash setup-desktop-opencode.sh --restore` | 还原到安装前状态并移除 LaunchAgent |
| `bash setup-desktop-opencode.sh --update` | 从 GitHub 拉取最新脚本并重新部署 |
| `ccd-key sk-xxxx` | 换上游 Key：写配置 → 清路由缓存 → 重启网关 → 打印路由表 |
| `ccd-usage` | 查 OpenCode 额度（5 小时 / 本周 / 本月），并与上次快照换算 $/小时 |
| `ccd-usage --history` | 历史额度快照 |

网关也可单独驱动（`--config` 可指向自定义配置文件）：

```bash
python3 ~/.claude-desktop-opencode/gateway/ccd_gateway.py status
python3 ~/.claude-desktop-opencode/gateway/ccd_gateway.py start|stop|logs
```

---

## 5. 每个新会话的"第二笔调用"，以及 `--local-title`

实测发现：桌面端每**新建一个会话**，除了主回答还会多发一笔**会话标题生成**请求，特征是
`tools = []`、`messages` 只有 1 条、`output_config.format` 是 `json_schema{properties:{title}}`、
正文形如 `<session>…</session>` + "Write the title in the predominant language…"。
这笔请求走 Haiku 槽（→ `deepseek-v4-flash`），**同一会话只发生一次**，同一会话里追问不再触发。

因此你会在用量面板里看到成对的两次调用：

| 时间 | 模型 | 输入 | 输出 | 说明 |
|---|---|---|---|---|
| 17:45 | `deepseek-v4.1-flash` | 35367 | 79 | 主回答（Sonnet 槽） |
| 17:45 | `deepseek-v4-flash` | 2745 | 57 | 会话标题（Haiku 槽） |

这不是"网关重复调用"，而是桌面端自身的行为。若想省掉这一笔，打开本地应答：

```bash
bash setup-desktop-opencode.sh --local-title on
```

网关会识别上述特征并**不转发上游**，直接返回 `{"title": "…"}`（首行、截断 24 字符），
新建会话的上游调用数从 2 降到 1，回答与标题都正常。
**默认关闭**——保持与官方行为一致，避免任何本地猜测影响标题。

---

## 6. 配置与文件位置

| 路径 | 内容 |
|---|---|
| `~/.claude-desktop-opencode/config.json` | 监听地址/端口、上游地址、Key（`600`）、路由、`local_title_synthesis` |
| `~/.claude-desktop-opencode/gateway/` | 网关代码 |
| `~/.claude-desktop-opencode/gateway.log` | 脱敏访问日志 |
| `~/.claude-desktop-opencode/backup/` | 安装前的 3P 配置项备份 + `manifest.txt` |
| `~/Library/LaunchAgents/com.bitqai.ccd-gateway.plist` | 常驻服务定义 |
| `~/Library/Application Support/Claude-3p/configLibrary/` | 桌面端 3P profile（本脚本只维护自己那一条） |

### 6.1 桌面端的"准则"存在哪（实测）

桌面端设置里的 **Settings → General → Instructions for Claude** 与仓库里的 `CLAUDE.md` **不是一回事**：

| 机制 | 谁读它 | 存在哪 |
|---|---|---|
| `CLAUDE.md` | Claude Code：CLI、IDE 扩展、桌面端 `Code` 标签 | 文件系统（项目根目录，或 `~/.claude/CLAUDE.md`） |
| Instructions for Claude | 桌面端应用本身（Chat / Cowork / Code 全部会话） | `~/Library/Application Support/Claude-3p/local-agent-mode-sessions/<账号UUID>/00000000/cowork_account_settings.json` 里的 `__account_profile.conversation_preferences` |

实测（2026-09-14，Desktop `1.52386.6`，3P 模式）：

- 它是**一段 Markdown 纯文本**，存在 JSON 字段里（不是独立的 `.md` 文件），文件权限 `600`；
- 保存时内容会被**格式化**（表格变成 `| --- |` 对齐风格、去掉行尾空格），因此和原文逐字节比对会有差异，语义不变；
- 生效方式是注入会话的 **systemPrompt**（在本地 agent 会话记录中可见 `attachment.systemPrompt[0]`）；
- 目录按**账号 UUID** 分（本机为 `4a7da5a9-…`），即账号级偏好；`Claude/`（1P 目录）下没有该文件；
- 界面没有"查看原始文件"入口，但可以直接编辑该 JSON 字段——改完需完全退出并重启桌面端；重新登录/切换账号可能被覆盖。

> 因为它是账号级偏好（`__` 前缀，倾向"服务端 profile 的本地缓存"），不要把不该离开本机的密钥写进去。
> 想让**终端 Claude Code** 也遵守同一套准则，请把内容放到 `~/.claude/CLAUDE.md`；两者互不相通。

---

## 7. 排错

| 现象 | 排查 |
|---|---|
| 桌面端底部没有出现 `Gateway` | `--status` 看 profile 是否为 `gateway`；确认完全退出（⌘Q）后重开；必要时 `--restore` 再重装 |
| 报 `The provider rejected your credentials` | Key 无效/过期：`--key sk-...` 更新后会自动重启网关 |
| 界面长时间转圈 | `tail -f ~/.claude-desktop-opencode/gateway.log`；若出现 `upstream unreachable`，检查网络与 `upstream_base_url` |
| 桌面端报 `Gateway returned an error`（HTTP 502） | 日志里若是 `SSLEOFError` / `upstream unreachable`，说明上游连接在 TLS 阶段被中断（代理/TUN 节点抖动）。网关会按 `upstream_retries`（默认 2）自动重试；仍频繁出现请换更稳的代理节点，或把 `opencode.ai` 设为直连 |
| 单个请求耗时数十秒 | 确认网关是最新代码：非流式响应必须显式带 `content-length`（旧版会漏掉长度，客户端只能干等连接关闭） |
| 端口被占用 | `--port 8899` 换端口，脚本会同步更新 profile |
| 改完配置没生效 | 配置改动会触发 LaunchAgent 重载；若仍不生效，`bash setup-desktop-opencode.sh` 重跑一次 |
| 报 `Invalid request / The request couldn't be completed.` 且附带 `{"model":"deepseek-v4.1-flash"}` | **会话 prompt 超过上游 1,000,000 tokens 上限**：OpenCode Go 只回空壳 400，没有 `error.message`（同名小请求一切正常，`/v1/models`、`count_tokens` 也都正常，所以不是模型名或网关的问题）。压缩不了就 `/compact` 或开新会话；根治看下一条 |
| 长会话每 ~16.8 万 tokens 就 compact 一次 | 自动压缩窗口被**模型窗口钳制**（`min(设置窗口, 模型窗口)`），`claude-sonnet-4-5` 是 200K，阀值 = 200000 − 32000 = 168K（实测 `preTokens ≈ 167000~169000`）。改用带 `· 1M` 的档位（`claude-*-[1m]`，窗口 1e6）；终端侧脚本已写入 `CLAUDE_CODE_AUTO_COMPACT_WINDOW=950000` + `CLAUDE_CODE_MAX_CONTEXT_TOKENS=1000000`，阀值 ≈ 918K |
| 想确认到底是哪种错 | `grep upstream_body ~/.claude-desktop-opencode/gateway.log`：网关现在会把 4xx/5xx 的上游响应体（截断 600 字）一并记下来；若日志出现 `rewrite upstream 400 -> prompt_too_long`，说明网关已把它翻译成 Claude Code 能识别的 `prompt is too long: N tokens > 1000000 maximum`，从而能自动压缩重试 |
| 还原后想再回来 | 备份在 `~/.claude-desktop-opencode/backup/`，重跑无参安装即可 |
| `--restore` 后桌面端仍指向旧网关 | 备份是**安装那一刻**的快照。若安装前已被别的工具改过（例如把 `Default` 条目也写成了 gateway 配置），还原得到的就是那个状态。检查 `~/.claude-desktop-opencode/backup/Claude-3p/configLibrary/` 里 `Default` 的 profile：官方默认应为 `{}`，`claude_desktop_config.json` 不含 `deploymentMode` |

日志一律脱敏：只记录路由名、改写后的模型、状态码与耗时，**不记录 Key、Token 与正文**。

并发提示：上游对同一 Key 的并发请求会排队（实测 3 并发时单个请求由 ~2.7s 升到 ~8s），桌面端首次探测可能同时发多个请求，属正常现象。

---

## 8. 安全与边界

- 只监听 `127.0.0.1`，不暴露到局域网；不使用系统代理；不改写 Claude Desktop 应用包或签名。
- 真实上游 Key 只出现在 `~/.claude-desktop-opencode/config.json`（`600`）；桌面端 profile 里放的是本地占位 key。
- 完全可逆：`--restore` 会把 profile 还原到安装前（只动本脚本维护的配置项，不触碰 `vm_bundles`、Cache 等数据）。
- 不做：伪造 Anthropic 登录/凭据、自动切换上游 provider。

已知边界：桌面端**升级后**若调整 3P schema 或模型名校验，profile 可能需要重新生成（重跑安装脚本即可）。
安装时会记录 Claude Desktop 版本，便于回溯。

---

## 9. 与终端版（Claude Code）的关系

同一个仓库里，"终端版"是根目录的 `setup-claude-opencode.sh`（写 `~/.claude/settings.json`），
"桌面端"是本目录的 `setup-desktop-opencode.sh`（写 Claude-3p profile + 本地网关）。
两者写不同的文件、互不影响，可以分别安装、分别还原。

桌面端内置的 Chat / Projects 由 Anthropic 服务端推理，不受本方案影响，也不需要重新登录。

## 10. 上下文与自动压缩

窗口由 `~/.claude/settings.json` 的 `autoCompactWindow` 控制（安装脚本会写入 953000）。
CLI 的实际算法：

```js
effectiveWindow = min(模型窗口, autoCompactWindow) − min(maxOutputTokens, 20000)
compactAt       = effectiveWindow − 13000     // 触发压缩
warnAt          = compactAt − 20000           // 开始提示
blockedAt       = effectiveWindow − 3000      // 硬阻塞
```

`953000` 对应压缩点 **920,000**。注意这是**上限**：若所选中模型名 CLI 不认识、且未走
1M 档位，窗口只有 200K，压缩点会退回 167,000。

窗口开得越大，单次请求携带的上下文越大。实测 920K 窗口下平均每次调用约 33 万 token，
把窗口降到 200K 可把 token 消耗压到约 30%——这是额度紧张时最有效的一个旋钮。

## 11. 额度监控

OpenCode 有两个接口，**都只认 `Authorization: Bearer <key>`**（用 `x-api-key` 会 401）：

| 接口 | 返回 |
|---|---|
| `/zen/go/v1/usage` | 百分比（rolling / weekly / monthly） |
| `/console/api/go/status` | **绝对值** `usedMicroCents` / `limitMicroCents`，含五小时窗口 |

`MicroCents ÷ 1e8 = 美元`。没有逐条请求日志（`/v1/logs` 为 404），所以"某小时花了多少"
要用 `ccd-usage` 快照算差值。实测参考：约 **$0.18 / 百万 token**（绝大部分是 cache_read）。

**不同 key 可能是不同账号**，额度互不相通。切换后旧基线会失真，因此快照按账号归档：
`usage-log.csv`（当前）与 `usage-log.account-*.csv`（历史）。

## 12. 搜索：建议统一走 Exa

内置 `web_search` 是 Anthropic 的 **server tool**，由上游代执行，实测可用性因模型而异：

| 模型 | 内置 web_search |
|---|---|
| `claude-haiku-5-5` / `minimax-*` / `kimi-k3` | ✅ 真实搜索 |
| `deepseek-v4.1-flash` / `qwen*` / `hy*` | ❌ 不调用 |

部分模型还会**伪造** `server_tool_use` + `web_search_tool_result` 块，看起来像结果实际是编的。
因此建议统一接 Exa MCP，并在 `~/.claude/CLAUDE.md` 里写死"联网检索一律用 Exa"。

Exa MCP 注册在 `claude_desktop_config.json`，注意该文件**只接受 stdio**：

```json
"mcpServers": {
  "exa": {
    "command": "<install>/mcp/exa/exa-mcp",
    "args": [],
    "env": { "EXA_API_KEY": "<your-key>" }
  }
}
```

写 `type:"http"` 或 `url` 会被判定为 invalid 并整条丢弃（启动时报
"Some MCP servers couldn't be loaded"）。

更完整的机制说明、能力矩阵与排错表见 [`docs/CONFIG.md`](docs/CONFIG.md)。

## License

MIT
