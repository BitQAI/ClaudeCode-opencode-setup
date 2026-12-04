// 配置与路径处理（Windows 适配版，对应仓库中的 gateway/ccd_config.py）
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const STATE_DIRNAME = ".claude-desktop-opencode";
export const CONFIG_NAME = "config.json";
export const PID_NAME = "gateway.pid";
export const LOG_NAME = "gateway.log";

// 只固定默认模型：Desktop 会记住用户选中的 id，改名会让旧选择失效。
// 其余模型由上游 /v1/models 动态发现（见 ccd_routes.mjs）。
export const DEFAULT_ROUTES = [
  { name: "claude-sonnet-4-5", model: "deepseek-v4.1-flash", effort: "max", supports1m: true },
];

// 名单顺序即优先级：先用 mythos/fable（桌面端给完整 effort 档位、且不与发布目录撞名）
export const DEFAULT_ROUTE_POOL = [
  "claude-mythos-5",
  "claude-mythos-5-1",
  "claude-mythos-preview",
  "claude-fable-5-mythos-5",
];

export const DEFAULT_FREE_SCAN = {
  enabled: true,
  max_age_seconds: 60,
  // 默认信任上游目录，不逐个探通：并发探针会触发账号限流，
  // 之后所有模型统一回 "Model is unavailable"，反而误判。
  probe: false,
  list_timeout_seconds: 20,
  protocol_families: ["claude", "deepseek", "kimi", "minimax", "qwen", "hy"],
  exclude_keywords: ["embedding"],
};

export const DEFAULT_CONFIG = {
  listen: "127.0.0.1",
  port: 8799,
  upstream_base_url: "https://opencode.ai/zen/go",
  upstream_api_key: "",
  default_effort: "max",
  local_title_synthesis: false,
  upstream_connect_timeout: 30,
  upstream_read_timeout: 300,
  upstream_retries: 2,
  upstream_retry_backoff: 0.6,
  force_effort: true,
  thinking_budget_cap: 32000,
  // 上游模型真实上下文上限（token）：用于把上游空壳 400 翻译成 prompt_too_long
  upstream_context_limit: 1000000,
  // 桌面端 1M 变体的 max_input_tokens（/v1/models 里下发）
  context_window_tokens: 1000000,
  routes: DEFAULT_ROUTES,
  free_scan: DEFAULT_FREE_SCAN,
  // 无论扫描结果如何都必须出现在列表里的模型
  pinned_models: [],
  route_pool: DEFAULT_ROUTE_POOL,
};

export function homeDir() {
  return process.env.USERPROFILE || os.homedir();
}

export function stateDir() {
  return path.join(homeDir(), STATE_DIRNAME);
}

export function configPath() {
  return path.join(stateDir(), CONFIG_NAME);
}

export function pidPath() {
  return path.join(stateDir(), PID_NAME);
}

export function logPath() {
  return path.join(stateDir(), LOG_NAME);
}

const EFFORT_CAPABLE_RE = /^(?:claude-)?(?:fable|mythos)(?:-|$)/;

export function effortCapable(name) {
  return EFFORT_CAPABLE_RE.test(String(name).trim().toLowerCase());
}

export function normalizeRoute(route) {
  const name = String(route.name).trim();
  const normalized = {
    name,
    model: String(route.model || route.name),
    effort: String(route.effort || DEFAULT_CONFIG.default_effort),
    supports1m: route.supports1m !== false,
    // 客户端能选 effort 就听客户端的，选不了就用固定值
    effort_mode: effortCapable(name) ? "client" : "fixed",
  };
  // 只有显式写了 label 才保留，否则由路由表按上游模型名生成
  if (route.label) normalized.label = String(route.label);
  return normalized;
}

export function normalize(data) {
  const config = { ...DEFAULT_CONFIG };
  for (const [k, v] of Object.entries(data || {})) {
    if (k in DEFAULT_CONFIG) config[k] = v;
  }
  const routes = (config.routes || DEFAULT_ROUTES).map(normalizeRoute).filter((r) => r.name);
  if (!routes.length) throw new Error("config.routes 不能为空");
  config.routes = routes;
  return config;
}

export function loadConfig(file) {
  const p = file ? path.resolve(file) : configPath();
  let raw = "{}";
  if (fs.existsSync(p)) raw = fs.readFileSync(p, "utf8").trim() || "{}";
  return normalize(JSON.parse(raw));
}

export function writeConfig(config, file) {
  const p = file ? path.resolve(file) : configPath();
  fs.mkdirSync(path.dirname(p), { recursive: true });
  const payload = normalize(config);
  fs.writeFileSync(p, JSON.stringify(payload, null, 2) + "\n", "utf8");
  try {
    fs.chmodSync(p, 0o600);
  } catch { /* Windows 上 chmod 只能设只读位，忽略 */ }
  return p;
}

export function routesByName(config) {
  const out = {};
  for (const r of expandedRoutes(config)) out[r.name] = r;
  return out;
}

// Claude Code 认的 1M 上下文别名后缀：请求发出前 CLI 会去掉它并附加 context-1m beta，
// 但模型窗口会从 200K 抬到 1e6，自动压缩才允许设到接近 1M。
export const LONG_CONTEXT_SUFFIX = "[1m]";
export const LONG_CONTEXT_LABEL = " · 1M";

// 为每条路由派生 `[1m]` 别名（桌面端选择器里的 1M 档），幂等：已存在的别名不重复追加
export function withLongContextVariants(routes) {
  const names = new Set(routes.map((r) => r.name));
  const expanded = [...routes];
  for (const route of routes) {
    if (route.name.endsWith(LONG_CONTEXT_SUFFIX)) continue;
    const alias = `${route.name}${LONG_CONTEXT_SUFFIX}`;
    if (names.has(alias)) continue;
    expanded.push({ ...route, name: alias, label: `${route.label}${LONG_CONTEXT_LABEL}` });
  }
  return expanded;
}

export function expandedRoutes(config) {
  return withLongContextVariants(config.routes);
}

export function mask(secret) {
  if (!secret) return "(未设置)";
  if (secret.length <= 12) return "***";
  return `${secret.slice(0, 7)}...${secret.slice(-4)}`;
}
