# Claude Desktop × OpenCode Go (3P local gateway)

> This directory is the **Desktop** part of
> [ClaudeCode-opencode-setup](https://github.com/BitQAI/ClaudeCode-opencode-setup).
> For the terminal `claude` CLI and IDE extensions use `setup-claude-opencode.sh` in the repo root.

**Each platform has its own implementation with identical semantics (same routes, profile layout, log fields):**

| Platform | Entry point | Runtime | Autostart | Docs |
|---|---|---|---|---|
| **macOS** | [`setup-desktop-opencode.sh`](./setup-desktop-opencode.sh) | `python3` (stdlib) | LaunchAgent (`KeepAlive`) | this file |
| **Windows 10/11** | [`windows/setup.mjs`](./windows/setup.mjs) | Node 18+ | scheduled task + `HKCU\...\Run` (`supervise`) | [`windows/README.en.md`](./windows/README.en.md) |

The rest of this file describes the macOS edition (commands, paths, log locations); the Windows equivalents
(`%USERPROFILE%\.claude-desktop-opencode\`, `%LOCALAPPDATA%\Claude-3p\`, …) are listed side by side in
[`windows/README.en.md`](./windows/README.en.md).

Run the official **Claude Desktop** app on **OpenCode Go**'s DeepSeek models.
The Sonnet slot maps to `deepseek-v4.1-flash` with reasoning effort fixed to `max`.

```
Claude Desktop (third-party inference / Gateway mode)
        │  http://127.0.0.1:8799
        ▼
local gateway (Python 3 stdlib on macOS, Node on Windows; loopback only)
        │  rewrite model + force effort=max + inject session header
        ▼
https://opencode.ai/zen/go/v1/messages
```

One command to install, one command to roll back. The upstream API key stays on this machine
(`~/.claude-desktop-opencode/config.json`, mode `600`) and is never written into Claude's profile.

---

## 1. Why a local forwarding layer is required

Measured on Claude Desktop `1.52386.6` (`/Applications/Claude.app`), macOS.

| Naive approach | Actual result | Verdict |
|---|---|---|
| Point Desktop straight at OpenCode Go with model `deepseek-v4.1-flash` | profile loads, but the entry is **stripped by model-name validation**; only Claude-style names remain | ✗ |
| Send `claude-sonnet-4-5` and hope the upstream accepts it | upstream returns `401 ModelError: Model ... is not supported` | ✗ |
| Let Desktop probe the third-party upstream for credentials | log shows `[custom-3p] Gateway /v1/models non-OK status 404`; UI says `The provider rejected your credentials` | ✗ |

Three constraints hold at once: **Desktop only accepts Anthropic-style model ids**, **the upstream only serves its
own ids**, and **Desktop blocks direct calls to third-party providers**. A translation layer in between is unavoidable.

### 1.1 No self-signed certificate needed

The commonly shared workaround claims you must wrap local HTTP in HTTPS and install a trusted root.
In practice the gateway URL check is **https, or http on loopback** (`cs({allowLoopbackHttp:true})` inside the app
bundle), so `http://127.0.0.1:8799` works as-is — **no certificate, no root trust, no system changes**.

### 1.2 Renaming a model is not enough

Desktop validates model ids before handing the profile to the inference layer, and the upstream rejects `claude-*`
ids outright. There is no config-only path that satisfies both, so this project takes the smallest possible step:
a loopback process that only translates.

---

## 2. Model mapping

The list is not hard-coded: the 3P profile carries no `inferenceModels`, so Desktop asks the gateway for
`/v1/models` on every launch, and the gateway answers from the upstream `GET /v1/models` catalog. Rotating a key
or a newly published model shows up after a restart, with no config edits.

### 2.1 Only models that can actually chat

The upstream catalog has 30+ entries and not all of them speak Anthropic `/v1/messages`. The gateway filters by
vendor:

```json
"protocol_families": ["claude", "deepseek", "kimi", "minimax", "qwen", "hy"]
```

| Supported | Not supported (400 `ModelProtocolUnsupported`) |
|---|---|
| `claude` `deepseek` `kimi` `minimax` `qwen` `hy` | `gpt` `gemini` `grok` `glm` `mimo` `longcat` `muse` `omen` `step` `beam` |

When upstream adds protocol support, add the vendor name to this array. `exclude_keywords` (default
`["embedding"]`) drops non-chat models such as embeddings.

### 2.2 Three hard constraints on route names

A route name must ① pass Desktop's vendor/family check (no `deepseek|minimax|…`, must contain
`claude|sonnet|opus|haiku|fable|mythos|anthropic`); ② not collide with a canonical id from the published
catalog, or the official name overrides the display name; ③ preferably be known to the Claude Code CLI,
otherwise it assumes a 200K window and warns.

New models therefore get `claude-mythos-*` / `claude-fable-*` names first, falling back to `claude-mythos-N`.

### 2.3 Default model and effort

`claude-sonnet-4-5` pins the Sonnet slot (Desktop remembers the selected id, so renaming breaks saved
selections) and points at `deepseek-v4.1-flash` with `effort=max`.

| Route family | Effort behaviour |
|---|---|
| `claude-mythos-*` / `claude-fable-*` | Desktop offers all five levels (low…max); the client's choice is forwarded |
| Everything else (e.g. `claude-sonnet-4-5`) | Desktop only offers thinking mode; the configured level is forced and shown in the label (`· max`) |

### 2.4 1M context

Routes declare `supports1m: true`; **Desktop** then generates the `[1m]` entry itself (same upstream model plus
the `context-1m-2025-08-07` beta header). The gateway does not need alias routes, so no duplicate entries appear.

For long sessions pick a 1M entry, otherwise auto-compaction clamps to a 200K window and fires every ~167K
tokens (the threshold math is in §10).

---

## 3. Install

Requirements: macOS, Claude Desktop installed, Python 3.8+.

```bash
git clone https://github.com/BitQAI/ClaudeCode-opencode-setup.git
cd ClaudeCode-opencode-setup/desktop
bash setup-desktop-opencode.sh
```

On first run you are prompted for an OpenCode Go API key (get one at <https://opencode.ai/zen>, `sk-…`).
The installer will:

1. back up the existing 3P config items (only `configLibrary/`, `claude_desktop_config.json`, `config.json` —
   VM/Cache data is never touched);
2. install the gateway into `~/.claude-desktop-opencode/gateway/` and write `config.json` (mode `600`);
3. write a 3P profile (`Claude-3p/configLibrary/<uuid>.json` + `_meta.json`) and set `deploymentMode = "3p"`;
4. install the LaunchAgent `com.bitqai.ccd-gateway` (`RunAtLoad` + `KeepAlive`);
5. restart Claude Desktop.

After install the app should show `Gateway` at the bottom and `DeepSeek V4.1 Flash · max` in the model picker.

### 3.1 Verify

```bash
bash setup-desktop-opencode.sh --status          # config + gateway self-check + profile + LaunchAgent
curl -s http://127.0.0.1:8799/v1/models          # expects 3 routes
python3 ~/.claude-desktop-opencode/gateway/ccd_gateway.py logs -n 40
```

Send any message from the app; the log shows:

```
POST /v1/messages claude-sonnet-4-5 -> deepseek-v4.1-flash effort=max status=200 2181ms
```

---

## 4. Commands

| Command | Purpose |
|---|---|
| `bash setup-desktop-opencode.sh` | install / redeploy |
| `bash setup-desktop-opencode.sh --status` | gateway, profile and LaunchAgent status (includes `GET /v1/models` self-check) |
| `bash setup-desktop-opencode.sh --key sk-xxxx` | update the OpenCode Go key (omit the value to be prompted) |
| `bash setup-desktop-opencode.sh --port 8899` | change the gateway port |
| `bash setup-desktop-opencode.sh --effort high` | change effort: `low\|medium\|high\|xhigh\|max` |
| `bash setup-desktop-opencode.sh --local-title on` | answer session-title requests locally (default `off`) |
| `bash setup-desktop-opencode.sh --restore` | roll back to the pre-install state and remove the LaunchAgent |
| `bash setup-desktop-opencode.sh --update` | pull the latest script from GitHub and redeploy |
| `bash setup-desktop-opencode.sh --exa <EXA_API_KEY>` | register Exa search MCP (replaces unreliable built-in `web_search`) |
| `bash setup-desktop-opencode.sh --exa-remove` | remove the Exa MCP registration |
| `ccd-key sk-xxxx` | rotate the upstream key: write config → clear route cache → restart gateway → print routes |
| `ccd-usage` | query OpenCode quota (5h / week / month) and derive $/hour from the previous snapshot |
| `ccd-usage --history` | show quota snapshots |

The gateway can be driven directly too (`--config` accepts a custom path):

```bash
python3 ~/.claude-desktop-opencode/gateway/ccd_gateway.py status
python3 ~/.claude-desktop-opencode/gateway/ccd_gateway.py start|stop|logs
```

---

## 5. The second call per new session, and `--local-title`

Measured: for every **new session** Desktop sends one extra **title-generation** request besides the main answer.
Its fingerprint is `tools = []`, exactly one message, `output_config.format = json_schema{properties:{title}}`,
and a body shaped like `<session>…</session>` plus "Write the title in the predominant language…".
It goes through the Haiku slot (→ `deepseek-v4-flash`) and happens **once per session**; follow-up turns do not repeat it.

That is why the usage panel shows a pair of calls:

| Time | Model | Input | Output | What it is |
|---|---|---|---|---|
| 17:45 | `deepseek-v4.1-flash` | 35367 | 79 | main answer (Sonnet slot) |
| 17:45 | `deepseek-v4-flash` | 2745 | 57 | session title (Haiku slot) |

This is Desktop's own behaviour, not a duplicated gateway call. To drop it:

```bash
bash setup-desktop-opencode.sh --local-title on
```

The gateway recognises that fingerprint, answers locally with `{"title": "…"}` (first line, 24 chars max) and never
contacts the upstream — new sessions drop from 2 upstream calls to 1, with answers and titles intact.
It is **off by default** to stay identical to stock behaviour.

---

## 6. Files

| Path | Contents |
|---|---|
| `~/.claude-desktop-opencode/config.json` | listen address/port, upstream URL, key (`600`), routes, `local_title_synthesis` |
| `~/.claude-desktop-opencode/gateway/` | gateway code |
| `~/.claude-desktop-opencode/gateway.log` | redacted access log |
| `~/.claude-desktop-opencode/backup/` | pre-install 3P config backup + `manifest.txt` |
| `~/Library/LaunchAgents/com.bitqai.ccd-gateway.plist` | LaunchAgent definition |
| `~/Library/Application Support/Claude-3p/configLibrary/` | Desktop 3P profiles (only this script's own entry is managed) |

### 6.1 Where Desktop's "instructions" actually live

**Settings → General → Instructions for Claude** and a repo-level `CLAUDE.md` are **two different mechanisms**:

| Mechanism | Who reads it | Where it lives |
|---|---|---|
| `CLAUDE.md` | Claude Code: CLI, IDE extensions, Desktop's `Code` tab | filesystem (project root, or `~/.claude/CLAUDE.md`) |
| Instructions for Claude | the Desktop app itself (Chat / Cowork / Code) | `~/Library/Application Support/Claude-3p/local-agent-mode-sessions/<accountUUID>/00000000/cowork_account_settings.json`, field `__account_profile.conversation_preferences` |

Measured on 2026-09-14 (Desktop `1.52386.6`, 3P mode):

- it is a **plain Markdown string inside a JSON field** (not a standalone `.md` file), file mode `600`;
- the text is **reformatted** on save (tables become `| --- |` aligned, trailing spaces dropped), so a byte-wise
  comparison with the original differs while the meaning stays the same;
- it takes effect by being injected into the session **systemPrompt** (visible as `attachment.systemPrompt[0]`
  in local agent session records);
- directories are keyed by **account UUID** (here `4a7da5a9-…`), i.e. this is account-level; the `Claude/` (1P)
  directory has no such file;
- there is no UI to view the raw file, but the JSON field can be edited directly — fully quit and relaunch Desktop
  afterwards; signing in again or switching accounts may overwrite it.

> Being account-level (`__` prefix, most likely a local cache of a server-side profile), do not put anything in it
> that must not leave this machine. To make the **terminal Claude Code** follow the same rules, put them in
> `~/.claude/CLAUDE.md` — the two are not connected.

---

## 7. Troubleshooting

| Symptom | Check |
|---|---|
| `Gateway` badge missing | `--status` for the profile; fully quit (⌘Q) and reopen; otherwise `--restore` and reinstall |
| `The provider rejected your credentials` | invalid/expired key: `--key sk-…` (the gateway restarts automatically) |
| UI spins forever | `tail -f ~/.claude-desktop-opencode/gateway.log`; `upstream unreachable` means network/URL trouble |
| Desktop shows `Gateway returned an error` (HTTP 502) | if the log shows `SSLEOFError` / `upstream unreachable`, the upstream TLS connection was cut (proxy/TUN node flapping). The gateway retries automatically (`upstream_retries`, default 2); if it keeps happening, pick a steadier proxy node or route `opencode.ai` as DIRECT |
| A single request takes tens of seconds | make sure the gateway is current: non-stream replies must carry an explicit `content-length` (older builds omitted it and clients waited for the connection to close) |
| Port already in use | switch with `--port 8899`; the profile is updated to match |
| Config change not applied | the LaunchAgent is reloaded on change; if not, rerun the installer without arguments |
| `Invalid request / The request couldn't be completed.` with `{"model":"deepseek-v4.1-flash"}` | the session prompt exceeded the **1,000,000 token** upstream limit. OpenCode Go answers with a bare `400` that carries no `error.message` (small requests with the same model work, and `/v1/models` / `count_tokens` are fine, so it is not the model id or the gateway). `/compact` or start a new session; see the next row for the permanent fix |
| Long sessions compact every ~168K tokens | the auto-compact window is **clamped to the model window** (`min(setting, model window)`); `claude-sonnet-4-5` is 200K, so the threshold is 200000 − 32000 = 168K (measured `preTokens ≈ 167000~169000`). Switch to a `· 1M` entry (`claude-*-[1m]`, window 1e6); the terminal script already writes `CLAUDE_CODE_AUTO_COMPACT_WINDOW=950000` + `CLAUDE_CODE_MAX_CONTEXT_TOKENS=1000000` → threshold ≈ 918K |
| Which error is it really? | `grep upstream_body ~/.claude-desktop-opencode/gateway.log`: the gateway now logs the upstream body of every 4xx/5xx (truncated to 600 chars). A `rewrite upstream 400 -> prompt_too_long` line means it was translated into `prompt is too long: N tokens > 1000000 maximum`, which Claude Code can act on by compacting and retrying |
| After `--restore` Desktop still points at the old gateway | the backup is a snapshot taken **at install time**; if another tool had already rewritten the `Default` entry, that is what gets restored. Check `~/.claude-desktop-opencode/backup/Claude-3p/configLibrary/`: the stock `Default` profile is `{}` and `claude_desktop_config.json` has no `deploymentMode` |

Logs are always redacted: route id, rewritten model, status code and latency only — never keys, tokens or bodies.

Concurrency note: the upstream queues requests per key (measured: three concurrent requests pushed a single call from ~2.7s to ~8s). Desktop's first probe can fire several at once — that is expected.

---

## 8. Security and scope

- Binds `127.0.0.1` only; no system proxy; the app bundle/signature is never modified.
- The real upstream key lives only in `~/.claude-desktop-opencode/config.json` (`600`); the Desktop profile holds a
  placeholder key.
- Fully reversible: `--restore` puts the profile back and only touches the config items this script manages
  (`vm_bundles`, caches and other data are untouched).
- Out of scope: faking Anthropic credentials, switching upstream providers automatically.

Known boundary: if a Desktop upgrade changes the 3P schema or model-id validation, regenerate the profile by
rerunning the installer. The Desktop version is recorded in the backup manifest for traceability.

---

## 9. Relation to the terminal edition (Claude Code)

In the same repo the **terminal edition** is `setup-claude-opencode.sh` in the root (it writes
`~/.claude/settings.json`), while the **Desktop edition** is `setup-desktop-opencode.sh` in this directory
(it writes the Claude-3p profile plus a local gateway). They touch different files and never interfere:
install and roll back independently.

Desktop's built-in Chat / Projects use Anthropic server-side inference, are unaffected by this setup, and require
no re-login.

## 10. Context window and auto-compaction

The window comes from `autoCompactWindow` in `~/.claude/settings.json` (the installer writes 953000). The CLI
computes:

```js
effectiveWindow = min(modelWindow, autoCompactWindow) − min(maxOutputTokens, 20000)
compactAt       = effectiveWindow − 13000     // compaction fires here
warnAt          = compactAt − 20000           // warning starts
blockedAt       = effectiveWindow − 3000      // hard block
```

`953000` maps to a compaction point of **920,000**. Note this is a ceiling: if the selected model name is unknown
to the CLI and is not a 1M entry, the window is 200K and compaction fires at 167,000.

A larger window means more context per request. At a 920K window the average call carried ~330K tokens; dropping
the window to 200K cuts token consumption to roughly 30% — the single most effective knob when quota is tight.

## 11. Quota monitoring

OpenCode exposes two endpoints, and **both require `Authorization: Bearer <key>`** (`x-api-key` returns 401):

| Endpoint | Returns |
|---|---|
| `/zen/go/v1/usage` | percentages (rolling / weekly / monthly) |
| `/console/api/go/status` | absolute `usedMicroCents` / `limitMicroCents`, including the five-hour window |

`MicroCents ÷ 1e8 = USD`. There is no per-request log (`/v1/logs` is 404), so "how much did the last hour cost"
is answered by diffing `ccd-usage` snapshots. Measured reference: about **$0.18 per million tokens**, almost all
of it `cache_read`.

**Different keys may belong to different accounts** with separate quotas. Snapshots are therefore archived per
account: `usage-log.csv` (current) and `usage-log.account-*.csv` (historical).

## 12. Search: route everything through Exa

The built-in `web_search` is an Anthropic **server tool** executed by the upstream, and availability varies by
model:

| Model | Built-in `web_search` |
|---|---|
| `claude-haiku-5-5` / `minimax-*` / `kimi-k3` | ✅ real search |
| `deepseek-v4.1-flash` / `qwen*` / `hy*` | ❌ never called |

Some models even **fabricate** `server_tool_use` + `web_search_tool_result` blocks that look like results but are
invented. Registering Exa MCP and pinning a policy in `~/.claude/CLAUDE.md` is the reliable option:

```bash
bash setup-exa-mcp.sh --key <EXA_API_KEY>   # install + register + write policy
bash setup-exa-mcp.sh --status              # inspect the registration
bash setup-exa-mcp.sh --remove              # unregister
```

Exa is registered in `claude_desktop_config.json`, which **only accepts stdio**:

```json
"mcpServers": {
  "exa": {
    "command": "<install>/mcp/exa/exa-mcp",
    "args": [],
    "env": { "EXA_API_KEY": "<your-key>" }
  }
}
```

Writing `type:"http"` or `url` makes Desktop treat the entry as invalid and drop it (you get
"Some MCP servers couldn't be loaded" on launch).

The full mechanism, capability matrix and troubleshooting table live in [`docs/CONFIG.md`](docs/CONFIG.md).

## License

MIT
