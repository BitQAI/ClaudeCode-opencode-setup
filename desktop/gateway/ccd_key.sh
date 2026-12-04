#!/bin/sh
# 一条命令换上游 key：写入 → 清路由缓存 → 重启网关 → 验证
# 用法: ccd_key.sh oc_sk_xxx
set -e
KEY="$1"
[ -n "$KEY" ] || { echo "用法: $0 <API_KEY>" >&2; exit 2; }

# 通过软链调用（~/bin/ccd-key）时 $0 指向软链目录，先把真实路径解出来
SELF=$0
while [ -L "$SELF" ]; do
  LINK=$(readlink "$SELF")
  case $LINK in
    /*) SELF=$LINK ;;
    *)  SELF=$(dirname "$SELF")/$LINK ;;
  esac
done
DIR=$(cd "$(dirname "$SELF")" && pwd)
STATE=$(cd "$DIR/.." && pwd)

python3 "$DIR/ccd_config.py" write --key "$KEY"

# 换 key 后上游模型目录会变，旧的 route-map 会保留不再存在的映射
rm -f "$STATE/route-map.json"

launchctl kickstart -k "gui/$(id -u)/com.bitqai.ccd-gateway"
sleep 5

echo "--- 网关 /v1/models ---"
curl -sS -m 60 http://127.0.0.1:8799/v1/models \
  -H "x-api-key: local-gateway-key" \
| python3 -c '
import json,sys
d=json.load(sys.stdin)
rows=d.get("data") or []
print("%d 条路由" % len(rows))
for r in rows:
    print("  %-26s %s" % (r["id"], r["display_name"]))
'
