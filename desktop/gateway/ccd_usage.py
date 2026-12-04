#!/usr/bin/env python3
"""查询 OpenCode Go 额度用量。

两个接口的差别（都只认 `Authorization: Bearer <key>`，x-api-key 会 401）：

  1. /v1/usage              —— 只有百分比（rolling/weekly/monthly），粒度 1%
  2. /console/api/go/status —— 有绝对值 usedMicroCents / limitMicroCents，
                               还会给出五小时窗口，能算出真实消耗速率

这里用第 2 个，并把快照写进 usage-log.csv，便于事后算「近 N 小时消耗」。

单位换算：MicroCents = 1e-6 分 = 1e-8 美元，所以 ÷1e8 得美元。
"""

from __future__ import annotations

import datetime
import json
import pathlib
import sys
import urllib.error
import urllib.parse
import urllib.request

import ccd_config

STATUS_PATH = "/console/api/go/status"
LOG_NAME = "usage-log.csv"
MICRO_CENTS_PER_USD = 100_000_000
METERS = (("fiveHour", "5 小时"), ("week", "本周"), ("month", "本月"))


def endpoint(config: dict) -> str:
    """/console/api/go/status 挂在站点根，不在 /zen/go 下面。"""
    base = urllib.parse.urlparse(config["upstream_base_url"])
    return f"{base.scheme}://{base.netloc}{STATUS_PATH}"


def fetch(config: dict) -> dict:
    request = urllib.request.Request(endpoint(config), headers={
        "Authorization": f"Bearer {config['upstream_api_key']}",
        "accept": "application/json",
        "user-agent": "OpenCodeGoBar/1.0",
    })
    with urllib.request.urlopen(request, timeout=30) as response:
        return json.loads(response.read().decode("utf-8", "replace"))


def micro(value) -> int:
    try:
        return int(value)
    except (TypeError, ValueError):
        return 0


def usd(value: int) -> float:
    return value / MICRO_CENTS_PER_USD


def local_time(iso) -> str:
    if not isinstance(iso, str):
        return "-"
    try:
        return (datetime.datetime.fromisoformat(iso.replace("Z", "+00:00"))
                .astimezone().strftime("%m-%d %H:%M"))
    except ValueError:
        return iso


def log_path() -> pathlib.Path:
    return ccd_config.state_dir() / LOG_NAME


def append_snapshot(meters: dict) -> None:
    path = log_path()
    new = not path.exists()
    with open(path, "a", encoding="utf-8") as handle:
        if new:
            handle.write("timestamp,five_hour_used,week_used,month_used\n")
        handle.write(",".join([
            datetime.datetime.now().astimezone().isoformat(timespec="seconds"),
            str(micro(meters.get("fiveHour", {}).get("usedMicroCents"))),
            str(micro(meters.get("week", {}).get("usedMicroCents"))),
            str(micro(meters.get("month", {}).get("usedMicroCents"))),
        ]) + "\n")


def latest_snapshot() -> tuple[str, dict] | None:
    path = log_path()
    if not path.exists():
        return None
    rows = [r for r in path.read_text(encoding="utf-8").splitlines() if r and not r.startswith("timestamp")]
    if not rows:
        return None
    ts, fh, wk, mo = rows[-1].split(",")
    return ts, {"fiveHour": int(fh), "week": int(wk), "month": int(mo)}


def show_history(limit: int = 20) -> None:
    path = log_path()
    if not path.exists():
        print("还没有历史快照")
        return
    rows = [r for r in path.read_text(encoding="utf-8").splitlines() if r and not r.startswith("timestamp")]
    print(f"{'时间':<26}{'5小时($)':>11}{'本周($)':>11}{'本月($)':>11}")
    for line in rows[-limit:]:
        ts, fh, wk, mo = line.split(",")
        print(f"{ts:<26}{usd(int(fh)):>11.4f}{usd(int(wk)):>11.4f}{usd(int(mo)):>11.4f}")


def main(argv: list[str]) -> int:
    import argparse

    parser = argparse.ArgumentParser(prog="ccd_usage", description="查询 OpenCode Go 额度")
    parser.add_argument("--config", default=None)
    parser.add_argument("--no-log", action="store_true", help="不写快照")
    parser.add_argument("--history", action="store_true", help="只看本地历史快照")
    args = parser.parse_args(argv)

    if args.history:
        show_history()
        return 0

    config = ccd_config.load_config(args.config)
    try:
        payload = fetch(config)
    except urllib.error.HTTPError as exc:
        print(f"查询失败 HTTP {exc.code}: {exc.read().decode('utf-8', 'replace')[:200]}", file=sys.stderr)
        return 1
    except (urllib.error.URLError, OSError) as exc:
        print(f"查询失败: {type(exc).__name__}: {exc}", file=sys.stderr)
        return 1

    access = payload.get("access") or {}
    meters = access.get("meters") or {}
    print(f"周期: {local_time(access.get('startsAt'))} → {local_time(access.get('endsAt'))}\n")
    print(f"{'窗口':<10}{'已用($)':>10}{'上限($)':>10}{'占比':>8}   重置")
    for key, label in METERS:
        item = meters.get(key) or {}
        used = micro(item.get("usedMicroCents"))
        limit = micro(item.get("limitMicroCents"))
        pct = (used / limit * 100) if limit else 0
        print(f"{label:<10}{usd(used):>10.4f}{usd(limit):>10.2f}{pct:>7.2f}%   {local_time(item.get('resetsAt'))}")

    prev = latest_snapshot()
    append_snapshot(meters)

    if prev:
        prev_ts, prev_vals = prev
        try:
            delta = (datetime.datetime.now().astimezone()
                     - datetime.datetime.fromisoformat(prev_ts)).total_seconds()
        except ValueError:
            delta = 0
        if 0 < delta < 86400:
            print(f"\n对比上次快照（{prev_ts[11:19]}，间隔 {int(delta)} 秒）：")
            for key, label in METERS:
                now_used = micro((meters.get(key) or {}).get("usedMicroCents"))
                diff = now_used - prev_vals.get(key, 0)
                if diff:
                    per_hour = usd(int(diff / delta * 3600))
                    print(f"  {label:<8} +${usd(diff):.4f}  ≈ ${per_hour:.2f}/小时")
    print(f"\n快照: {log_path()}")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
