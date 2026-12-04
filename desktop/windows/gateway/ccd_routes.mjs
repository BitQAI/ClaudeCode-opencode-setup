// 动态路由表（Windows 适配版，对应 gateway/ccd_routes.py）
//
// 与 Python 版保持同一套规则：
//   1. /v1/models 只受 `supports_1m` 影响，1M 档位由桌面端自己生成，服务端不再派生别名；
//   2. 只收录真正支持 Anthropic /v1/messages 的厂商（protocol_families）；
//   3. 排除 embedding 这类非对话模型（exclude_keywords）；
//   4. 路由名要过桌面端的厂商词/家族词校验，且不与发布目录撞名；
//   5. 上游模型 -> 路由名 的映射持久化，保证重启后稳定。
import fs from "node:fs";
import path from "node:path";

import * as cfg from "./ccd_config.mjs";

export const STATE_NAME = "route-map.json";
export const CATALOG_URL = "https://downloads.claude.ai/model-catalog/v1/catalog.json";
export const USER_AGENT = "claude-cli/2.1.197 (external, cli)";

// 实测支持 Anthropic /v1/messages 的厂商；其余返回 400 ModelProtocolUnsupported
export const ANTHROPIC_FAMILIES = ["claude", "deepseek", "kimi", "minimax", "qwen", "hy"];

// 桌面端 Mo() 用的厂商词黑名单：路由名命中任意一个会被选择器过滤掉
const VENDOR_WORDS =
  /ark-code|astron|command-r|deepseek|doubao|gemini|gemma|glm|gpt|grok|hermes|hy3|kimi|lfm|\bling\b|llama|longcat|mimo|minimax|mistral|mixtral|moonshot|nemotron|openai|phi-|qianfan|qwen|tc-code|\bunic\b|yi-|stepfun|step-3|seed-|bytedance|hunyuan|granite|amazon\.nova|nova-|devstral|ministral|ernie|codex|arcee|trinity|abab|phi\d|\bk2\.|\bm2\.|jamba|arctic|solar|mercury|zamba|kat-coder|\bds-|dpsk/i;
const FAMILY_WORDS = ["claude", "sonnet", "opus", "haiku", "fable", "mythos", "anthropic"];

const VENDOR_NAMES = {
  claude: "Claude", minimax: "MiniMax", deepseek: "DeepSeek", glm: "GLM", kimi: "Kimi",
  qwen: "Qwen", gemini: "Gemini", gpt: "GPT", grok: "Grok", mimo: "MiMo", longcat: "LongCat",
  nemotron: "Nemotron", muse: "Muse", omen: "Omen", jev: "Jev", beam: "Beam", exo: "Exo",
  flint: "Flint", step: "Step", hy: "HY", "big-pickle": "Big Pickle", "space-bunny": "Space Bunny",
};

const EFFORT_CAPABLE_RE = /^(?:claude-)?(?:fable|mythos)(?:-|$)/;
const FUSED_VENDOR_RE = /^([a-z]+)(\d.*)$/;

/** 桌面端 FC() 的等价实现：去掉 [..]、@YYYYMMDD、-YYYYMMDD，以及非 claude 名的 -vN。 */
export function canonical(name) {
  let text = String(name).trim().toLowerCase();
  const stripped = text
    .replace(/^arn:aws[a-z-]*:bedrock:[^/]+\//, "")
    .replace(/^(?:[a-z][a-z0-9-]*\.)?anthropic\./, "");
  const claudeLike = stripped !== text || /^claude-(?:[a-z]+-)?\d/.test(stripped);
  text = stripped.replace(/\[[^\]]+\]$/, "");
  if (claudeLike) text = text.replace(/-v\d+(?::\d+)?$/, "");
  return text.replace(/@\d{8}$/, "").replace(/-\d{8}$/, "");
}

/** 是否满足桌面端 Mo()：不含厂商词，且含家族词。 */
export function routeNameOk(name) {
  const text = String(name).trim().toLowerCase();
  if (!text || VENDOR_WORDS.test(text)) return false;
  return FAMILY_WORDS.some((w) => text.includes(w));
}

/** 该路由名在桌面端能否拿到完整 effort 档位（low…max）。 */
export function effortCapable(name) {
  return EFFORT_CAPABLE_RE.test(String(name).trim().toLowerCase());
}

/** 上游模型 id 的厂商前缀；qwen3.8-max -> qwen。 */
export function modelFamily(model) {
  const first = String(model).trim().toLowerCase().split(/[-_]/)[0];
  if (VENDOR_NAMES[first]) return first;
  const fused = FUSED_VENDOR_RE.exec(first);
  if (fused && VENDOR_NAMES[fused[1]]) return fused[1];
  return first;
}

/** minimax-m3.1-flash -> MiniMax M3.1 Flash */
export function prettyName(model) {
  const parts = String(model).split(/[-_]/).filter(Boolean);
  const out = [];
  for (const part of parts) {
    const low = part.toLowerCase();
    if (VENDOR_NAMES[low]) { out.push(VENDOR_NAMES[low]); continue; }
    const fused = FUSED_VENDOR_RE.exec(low);
    if (fused && VENDOR_NAMES[fused[1]]) {
      out.push(`${VENDOR_NAMES[fused[1]]} ${part.slice(fused[1].length)}`);
      continue;
    }
    out.push(part.charAt(0).toUpperCase() + part.slice(1));
  }
  const merged = [];
  for (const token of out) {
    if (merged.length && /^\d+$/.test(token) && /^\d+$/.test(merged[merged.length - 1])) {
      merged[merged.length - 1] += `.${token}`;
    } else merged.push(token);
  }
  return merged.join(" ");
}

function statePath() {
  return path.join(cfg.stateDir(), STATE_NAME);
}

export function loadState() {
  try {
    const raw = fs.readFileSync(statePath(), "utf8");
    const data = JSON.parse(raw);
    return data && typeof data === "object" ? data : {};
  } catch {
    return {};
  }
}

export function saveState(state) {
  const file = statePath();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, "utf8");
  fs.renameSync(tmp, file);
}

function log(message) {
  const file = cfg.logPath();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const stamp = new Date().toISOString().replace("T", " ").slice(0, 19);
  fs.appendFileSync(file, `${stamp} ${message}\n`, "utf8");
}

async function fetchJson(url, headers, timeoutMs = 20000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { headers, signal: controller.signal });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** 上游目录里的模型 id 列表。 */
export async function listModelIds(baseUrl, apiKey, timeoutMs = 20000) {
  const data = await fetchJson(
    `${baseUrl.replace(/\/+$/, "")}/v1/models`,
    { "x-api-key": apiKey, accept: "application/json", "user-agent": USER_AGENT },
    timeoutMs,
  );
  const rows = (data && data.data) || [];
  return rows.map((r) => String(r && r.id)).filter(Boolean);
}

export class RouteTable {
  constructor(config) {
    this.config = config;
    this.routes = [];
    this.scannedAt = 0;
    this.catalogNames = new Set();
    this.catalogFetchedAt = 0;
    this.refreshing = null;
    const state = loadState();
    if (Array.isArray(state.routes) && state.routes.length) {
      this.routes = state.routes.filter((r) => r && r.name);
      this.scannedAt = Number(state.updated_at) || 0;
    }
  }

  async catalog() {
    const fresh = Date.now() / 1000 - this.catalogFetchedAt < 3600;
    if (fresh && this.catalogNames.size) return this.catalogNames;
    const doc = await fetchJson(CATALOG_URL, { accept: "application/json", "user-agent": USER_AGENT }, 15000);
    if (!doc) return this.catalogNames;
    const names = new Set();
    for (const surface of Object.values(doc.surfaces || {})) {
      for (const block of surface.model_selector_config || []) {
        for (const model of block.models || []) {
          if (model && model.id) names.add(canonical(model.id));
        }
      }
    }
    if (names.size) {
      this.catalogNames = names;
      this.catalogFetchedAt = Date.now() / 1000;
    }
    return names;
  }

  /** 取上游可用模型：默认信任 /v1/models，不做逐个探通。 */
  async scan() {
    const scan = this.config.free_scan || {};
    const { upstream_base_url: base, upstream_api_key: key } = this.config;
    // list_timeout_seconds 是秒，fetch 的超时要毫秒
    let ids = await listModelIds(base, key, Number(scan.list_timeout_seconds || 20) * 1000);

    const families = (scan.protocol_families || []).map((f) => String(f).toLowerCase());
    if (families.length) {
      const allowed = new Set(families);
      const kept = ids.filter((id) => allowed.has(modelFamily(id)));
      if (kept.length !== ids.length) {
        log(`route list: 上游 ${ids.length} 个模型，跳过 ${ids.length - kept.length} 个不支持 Anthropic 协议的厂商`);
      }
      ids = kept;
    }

    const exclude = (scan.exclude_keywords || []).map((s) => String(s).toLowerCase());
    if (exclude.length) {
      const dropped = ids.filter((id) => exclude.some((x) => id.toLowerCase().includes(x)));
      if (dropped.length) log(`route list: 排除非对话模型 ${JSON.stringify(dropped)}`);
      ids = ids.filter((id) => !dropped.includes(id));
    }

    // 目录抽风时，默认模型和钉住的模型不能消失
    const pinned = new Set(this.config.pinned_models || []);
    for (const route of this.config.routes || []) pinned.add(route.model);
    for (const model of pinned) {
      if (!ids.includes(model)) ids.push(model);
    }
    return ids.map((model) => ({ model, ok: true }));
  }

  async build(items) {
    const available = new Set(items.map((i) => i.model));
    const pinned = new Set(this.config.pinned_models || []);
    const previous = loadState().names || {};
    const catalog = await this.catalog();
    const defaultEffort = this.config.default_effort || "max";
    const pool = this.config.route_pool || cfg.DEFAULT_ROUTE_POOL;

    const routes = [];
    const usedModels = new Set();
    const usedNames = new Set();

    const pick = (preferred, model) => {
      const candidates = [];
      if (preferred) candidates.push(preferred);
      if (previous[model]) candidates.push(previous[model]);
      candidates.push(...pool);
      for (const name of candidates) {
        if (!routeNameOk(name) || usedNames.has(name)) continue;
        if (catalog.has(canonical(name))) {
          log(`route name ${JSON.stringify(name)} collides with the published catalog; picking another`);
          continue;
        }
        return name;
      }
      let index = 1;
      while (usedNames.has(`claude-mythos-${index}`)) index += 1;
      return `claude-mythos-${index}`;
    };

    for (const configured of this.config.routes || []) {
      const model = configured.model;
      if (!available.has(model) && !pinned.has(model)) continue;
      const name = pick(configured.name, model);
      usedModels.add(model);
      usedNames.add(name);
      routes.push(this.makeRoute({
        name, model,
        label: configured.label || this.label(model, configured.effort || defaultEffort, name),
        effort: configured.effort || defaultEffort,
        supports1m: configured.supports1m !== false,
      }));
    }

    for (const model of [...available].filter((m) => !usedModels.has(m)).sort()) {
      const name = pick(null, model);
      usedModels.add(model);
      usedNames.add(name);
      routes.push(this.makeRoute({
        name, model, label: this.label(model, defaultEffort, name),
        effort: defaultEffort, supports1m: true,
      }));
    }
    return routes;
  }

  label(model, effort, name) {
    const base = prettyName(model);
    // 客户端选不了 effort 时，把固定值写进标签才准确
    return effortCapable(name) ? base : `${base} · ${effort}`;
  }

  makeRoute({ name, model, label, effort, supports1m }) {
    return {
      name, model, label, effort, supports1m,
      effort_mode: effortCapable(name) ? "client" : "fixed",
    };
  }

  async refresh() {
    const items = await this.scan();
    const routes = await this.build(items);
    this.routes = routes;
    this.scannedAt = Date.now() / 1000;
    saveState({
      updated_at: this.scannedAt,
      names: Object.fromEntries(routes.map((r) => [r.model, r.name])),
      routes,
    });
    return routes;
  }

  async ensureFresh() {
    const scan = this.config.free_scan || {};
    const maxAge = Number(scan.max_age_seconds || 300);
    const age = Date.now() / 1000 - this.scannedAt;
    if (this.routes.length && age < maxAge) return this.routes;
    if (this.refreshing) return this.routes;
    this.refreshing = this.refresh()
      .catch((err) => {
        log(`route scan failed: ${err && err.name}: ${err && err.message}`);
        return this.routes;
      })
      .finally(() => { this.refreshing = null; });
    return this.refreshing;
  }

  /** 先精确匹配，再按规范化名字匹配；找不到返回 null（不再回退到第一条）。 */
  lookup(requested) {
    for (const route of this.routes) if (route.name === requested) return route;
    const target = canonical(requested);
    for (const route of this.routes) if (canonical(route.name) === target) return route;
    return null;
  }

  modelsPayload(contextWindow = 1000000) {
    return this.routes.map((route) => {
      const entry = {
        type: "model",
        id: route.name,
        display_name: route.label || route.name,
        description: `${route.model} · OpenCode Go`,
        created_at: "2026-01-01T00:00:00Z",
      };
      if (route.supports1m) {
        entry.supports_1m = true;
        entry.max_input_tokens = Number(contextWindow) || 1000000;
      }
      return entry;
    });
  }
}
