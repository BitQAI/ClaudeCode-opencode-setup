// 额度查询（Windows 适配版，对应 gateway/ccd_usage.py）
//
// 两个接口都只认 `Authorization: Bearer <key>`，用 x-api-key 会 401：
//   /zen/go/v1/usage          —— 只有百分比
//   /console/api/go/status    —— 有绝对值 usedMicroCents / limitMicroCents，含五小时窗口
// MicroCents ÷ 1e8 = 美元。
import fs from "node:fs";
import path from "node:path";

import * as cfg from "./ccd_config.mjs";

const MICRO_CENTS_PER_USD = 100000000;
const METERS = [["fiveHour", "5小时"], ["week", "本周"], ["month", "本月"]];

function endpoint(config) {
  const base = new URL(config.upstream_base_url);
  return `${base.origin}/console/api/go/status`;
}

const micro = (v) => {
  const n = Number(v);
  return Number.isFinite(n) ? Math.trunc(n) : 0;
};
const usd = (v) => v / MICRO_CENTS_PER_USD;

function localTime(iso) {
  if (typeof iso !== "string") return "-";
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleString();
}

function logPath() {
  return path.join(cfg.stateDir(), "usage-log.csv");
}

function readLastSnapshot() {
  try {
    const rows = fs.readFileSync(logPath(), "utf8").split(/\r?\n/).filter(Boolean);
    const data = rows.filter((r) => !r.startsWith("timestamp")).pop();
    if (!data) return null;
    const [ts, fh, wk, mo] = data.split(",");
    return { ts: new Date(ts), fiveHour: Number(fh), week: Number(wk), month: Number(mo) };
  } catch {
    return null;
  }
}

function appendSnapshot(meters) {
  const file = logPath();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const head = fs.existsSync(file) ? "" : "timestamp,five_hour_used,week_used,month_used\n";
  const now = new Date().toISOString();
  const line = [now,
    micro(meters.fiveHour && meters.fiveHour.usedMicroCents),
    micro(meters.week && meters.week.usedMicroCents),
    micro(meters.month && meters.month.usedMicroCents)].join(",");
  fs.appendFileSync(file, head + line + "\n", "utf8");
  return file;
}

export async function fetchStatus(config) {
  const res = await fetch(endpoint(config), {
    headers: {
      Authorization: `Bearer ${config.upstream_api_key}`,
      accept: "application/json",
      "user-agent": "OpenCodeGoBar/1.0",
    },
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
  return res.json();
}

export async function showUsage(config, { log = true } = {}) {
  const payload = await fetchStatus(config);
  const access = payload.access || {};
  const meters = access.meters || {};

  console.log(`周期: ${localTime(access.startsAt)} → ${localTime(access.endsAt)}\n`);
  console.log("窗口      已用($)     上限($)     占比   重置");
  for (const [key, label] of METERS) {
    const item = meters[key] || {};
    const used = micro(item.usedMicroCents);
    const limit = micro(item.limitMicroCents);
    const pct = limit ? (used / limit) * 100 : 0;
    console.log(
      `${label.padEnd(8)}${usd(used).toFixed(4).padStart(10)}${usd(limit).toFixed(2).padStart(11)}` +
      `${pct.toFixed(2).padStart(8)}%   ${localTime(item.resetsAt)}`,
    );
  }

  const prev = readLastSnapshot();
  if (log) appendSnapshot(meters);
  if (prev) {
    const deltaSec = (Date.now() - prev.ts.getTime()) / 1000;
    if (deltaSec > 0 && deltaSec < 86400) {
      console.log(`\n对比上次快照（${prev.ts.toISOString().slice(11, 19)}，间隔 ${Math.round(deltaSec)} 秒）：`);
      for (const [key, label] of METERS) {
        const diff = micro(meters[key] && meters[key].usedMicroCents) - (prev[key] || 0);
        if (diff) console.log(`  ${label.padEnd(6)} +$${usd(diff).toFixed(4)}  ≈ $${(usd(diff) / deltaSec * 3600).toFixed(2)}/小时`);
      }
    }
  }
  if (log) console.log(`\n快照: ${logPath()}`);
}

export async function showHistory(limit = 20) {
  try {
    const rows = fs.readFileSync(logPath(), "utf8").split(/\r?\n/).filter(Boolean);
    const data = rows.filter((r) => !r.startsWith("timestamp")).slice(-limit);
    if (!data.length) { console.log("还没有历史快照"); return; }
    console.log("时间                          5小时($)    本周($)    本月($)");
    for (const row of data) {
      const [ts, fh, wk, mo] = row.split(",");
      console.log(`${ts.padEnd(26)}${usd(Number(fh)).toFixed(4).padStart(11)}` +
        `${usd(Number(wk)).toFixed(4).padStart(11)}${usd(Number(mo)).toFixed(4).padStart(11)}`);
    }
  } catch {
    console.log("还没有历史快照");
  }
}

// 直接运行：node gateway/ccd_usage.mjs [--history]
if (process.argv[1] && process.argv[1].endsWith("ccd_usage.mjs")) {
  const config = cfg.loadConfig();
  const args = process.argv.slice(2);
  (args.includes("--history")
    ? showHistory()
    : showUsage(config, { log: !args.includes("--no-log") })
  ).catch((err) => {
    console.error(`查询失败: ${err.message}`);
    process.exitCode = 1;
  });
}
