#!/usr/bin/env bash
# 给 Claude Desktop（3P 模式）接入 Exa 搜索的 MCP 服务器。
#
# 为什么需要它：内置 web_search 是 Anthropic 的 server tool，由上游代执行，
# 实测可用性因模型而异（Claude/MiniMax/Kimi 可用，DeepSeek/Qwen/HY 不调用），
# 部分模型还会伪造 web_search_tool_result。统一接 Exa 才有一致的真实检索。
#
# 用法：
#   bash setup-exa-mcp.sh --key <EXA_API_KEY>   # 安装 / 更新
#   bash setup-exa-mcp.sh --remove             # 移除 MCP 注册（保留已装文件）
#   bash setup-exa-mcp.sh --status             # 查看当前注册状态
#
# 注意：claude_desktop_config.json 的 mcpServers 只接受 stdio 形态
# （command / args / env / extensionId）。写 type:"http" 或 url 会被 Desktop
# 判为 invalid 并整条丢弃，启动时弹 "Some MCP servers couldn't be loaded"。
set -euo pipefail

C_GREEN=$'\033[32m'; C_YELLOW=$'\033[33m'; C_RED=$'\033[31m'; C_OFF=$'\033[0m'
ok()   { printf '%s✓%s %s\n' "$C_GREEN" "$C_OFF" "$*"; }
warn() { printf '%s!%s %s\n' "$C_YELLOW" "$C_OFF" "$*"; }
die()  { printf '%s✗%s %s\n' "$C_RED" "$C_OFF" "$*" >&2; exit 1; }

HOME_DIR="${HOME:?}"
INSTALL_DIR="${EXA_INSTALL_DIR:-$HOME_DIR/.claude-desktop-opencode/mcp/exa}"
DESKTOP_CFG="$HOME_DIR/Library/Application Support/Claude-3p/claude_desktop_config.json"
CLAUDE_MD="$HOME_DIR/.claude/CLAUDE.md"
MARKER="<!-- exa-mcp-policy -->"

usage() {
  sed -n '2,20p' "$0" | sed 's/^# \{0,1\}//'
  exit 0
}

need_node() {
  command -v node >/dev/null 2>&1 || die "未找到 node。Exa 的 stdio MCP 需要 Node 18+。"
  command -v npm  >/dev/null 2>&1 || die "未找到 npm。"
}

install_pkg() {
  need_node
  mkdir -p "$INSTALL_DIR"
  if [ ! -d "$INSTALL_DIR/node_modules/exa-mcp-server" ]; then
    [ -f "$INSTALL_DIR/package.json" ] || cat > "$INSTALL_DIR/package.json" <<'JSON'
{ "name": "ccd-exa-mcp", "private": true, "version": "1.0.0" }
JSON
    printf '安装 exa-mcp-server 到 %s ...\n' "$INSTALL_DIR"
    ( cd "$INSTALL_DIR" && npm install exa-mcp-server --no-audit --no-fund --loglevel=error )
  else
    ok "exa-mcp-server 已安装"
  fi
  [ -f "$INSTALL_DIR/node_modules/exa-mcp-server/dist/stdio.cjs" ] \
    || die "安装后找不到 dist/stdio.cjs，exa-mcp-server 版本可能变了。"

  # 启动器：Desktop 拉起子进程时未必继承 nvm 的 PATH，这里优先 PATH 的 node，
  # 找不到再退回安装时的绝对路径。
  local node_bin
  node_bin="$(command -v node)"
  cat > "$INSTALL_DIR/exa-mcp" <<SH
#!/bin/sh
DIR=\$(cd "\$(dirname "\$0")" && pwd)
NODE=\$(command -v node 2>/dev/null)
[ -x "\$NODE" ] || NODE="$node_bin"
exec "\$NODE" "\$DIR/node_modules/exa-mcp-server/dist/stdio.cjs" "\$@"
SH
  chmod +x "$INSTALL_DIR/exa-mcp"
  ok "启动器：$INSTALL_DIR/exa-mcp"
}

register_mcp() {
  local key="$1"
  [ -d "$(dirname "$DESKTOP_CFG")" ] || die "找不到 Claude-3p 配置目录：$(dirname "$DESKTOP_CFG")"
  [ -f "$DESKTOP_CFG" ] || echo '{}' > "$DESKTOP_CFG"
  cp "$DESKTOP_CFG" "$DESKTOP_CFG.bak.$(date +%Y%m%d%H%M%S)"

  KEY="$key" SHIM="$INSTALL_DIR/exa-mcp" CFG="$DESKTOP_CFG" python3 - <<'PY'
import json, os
cfg_path = os.environ["CFG"]
data = json.load(open(cfg_path))
servers = data.setdefault("mcpServers", {})
servers["exa"] = {
    # 只放 schema 允许的键，多余字段会导致整条被丢弃
    "command": os.environ["SHIM"],
    "args": [],
    "env": {"EXA_API_KEY": os.environ["KEY"]},
}
with open(cfg_path, "w") as fh:
    json.dump(data, fh, ensure_ascii=False, indent=2)
    fh.write("\n")
os.chmod(cfg_path, 0o600)
PY
  ok "已注册 MCP：$DESKTOP_CFG（mcpServers.exa）"
}

write_policy() {
  mkdir -p "$(dirname "$CLAUDE_MD")"
  touch "$CLAUDE_MD"
  if grep -qF "$MARKER" "$CLAUDE_MD"; then
    ok "CLAUDE.md 已有 Exa 策略，跳过"
    return
  fi
  cp "$CLAUDE_MD" "$CLAUDE_MD.bak.$(date +%Y%m%d%H%M%S)"
  cat >> "$CLAUDE_MD" <<'MD'

## 联网检索：强制使用 Exa
<!-- exa-mcp-policy -->
任何需要联网信息、实时数据、"最新/今天"事实、或要给出处链接的任务，**一律用 Exa MCP**，
不要依赖内置 web_search：

- 搜索：`mcp__exa__web_search_exa`
- 读全文：`mcp__exa__web_fetch_exa`（传 URL，返回 markdown）

规则：
1. 没有实际调用 Exa，就不能说"根据搜索结果"。
2. 内置 `web_search` 的可用性随模型而异（Claude/MiniMax/Kimi 可用，DeepSeek/Qwen/HY 不调用），
   部分模型还会伪造搜索结果，因此统一走 Exa。
3. 引用必须带可点击的真实 URL；查不到就明说"未检索到"。
MD
  ok "已写入 Exa 策略：$CLAUDE_MD"
}

remove_mcp() {
  [ -f "$DESKTOP_CFG" ] || { warn "没有 $DESKTOP_CFG"; return; }
  cp "$DESKTOP_CFG" "$DESKTOP_CFG.bak.$(date +%Y%m%d%H%M%S)"
  CFG="$DESKTOP_CFG" python3 - <<'PY'
import json, os
path = os.environ["CFG"]
data = json.load(open(path))
servers = data.get("mcpServers") or {}
if servers.pop("exa", None) is not None:
    if not servers:
        data.pop("mcpServers", None)
    with open(path, "w") as fh:
        json.dump(data, fh, ensure_ascii=False, indent=2)
        fh.write("\n")
    print("已移除 mcpServers.exa")
else:
    print("mcpServers 里没有 exa")
PY
  ok "已移除 Exa MCP 注册"
}

show_status() {
  echo "安装目录: $INSTALL_DIR"
  [ -x "$INSTALL_DIR/exa-mcp" ] && ok "启动器存在" || warn "启动器缺失"
  if [ -f "$DESKTOP_CFG" ]; then
    CFG="$DESKTOP_CFG" python3 - <<'PY'
import json, os
data = json.load(open(os.environ["CFG"]))
entry = (data.get("mcpServers") or {}).get("exa")
if not entry:
    print("MCP 注册: 无")
else:
    print("MCP 注册: 有")
    print("  command:", entry.get("command"))
    print("  键:", sorted(entry))
    extra = set(entry) - {"command", "args", "env", "extensionId"}
    print("  非法键:", sorted(extra) if extra else "无")
    print("  env:", {k: (v[:8] + "…" if len(v) > 12 else v) for k, v in (entry.get("env") or {}).items()})
PY
  else
    warn "Desktop 配置不存在：$DESKTOP_CFG"
  fi
}

main() {
  case "${1:-}" in
    --key)    [ -n "${2:-}" ] || die "--key 需要参数"; install_pkg; register_mcp "$2"; write_policy
              echo; warn "改动需重启 Claude Desktop 生效；重启后日志应出现 Connected to exa" ;;
    --remove) remove_mcp ;;
    --status) show_status ;;
    -h|--help|"") usage ;;
    *) die "未知参数：$1（用 --help 查看用法）" ;;
  esac
}

main "$@"
