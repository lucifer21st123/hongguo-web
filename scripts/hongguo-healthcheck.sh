#!/bin/sh
# 红果健康检查：真实播放链路探测，状态变化时推送 MeoW（状态文件防止重复告警）
DIR=/volume1/docker/hongguo-web
PROBE="$DIR/scripts/probe.mjs"
LOCK="$DIR/scripts/.updating"
STATE="$DIR/scripts/.health-state"
LOG="$DIR/scripts/healthcheck.log"
DOWNCHECK="$DIR/scripts/.last-downcheck"
MEOW_ID="2750b6e0"
D=/usr/local/bin/docker

log() { echo "$(date '+%F %T') $*" >> "$LOG"; }

meow() {
  curl -s -m 15 -X POST "https://api.chuckfang.com/$MEOW_ID" \
    -H 'Content-Type: application/json' \
    -d "{\"title\": \"$1\", \"msg\": $(printf '%s' "$2" | jq -Rs .)}" >/dev/null 2>&1
}

# 自动更新进行中，跳过本次探测
[ -f "$LOCK" ] && exit 0

probe() {
  # 拷到 /app 才能解析 /app/node_modules 里的 openhongguo（ESM 按脚本位置向上查找）
  $D cp "$PROBE" hongguo-web:/app/hongguo-probe.mjs >/dev/null 2>&1
  $D exec -w /app hongguo-web node hongguo-probe.mjs 2>/dev/null
}

OUT=$(probe)
if [ "$?" != "0" ]; then
  sleep 30
  OUT=$(probe)
fi

PREV=$(cat "$STATE" 2>/dev/null)

if echo "$OUT" | grep -q '"status":"OK"'; then
  log "OK $OUT"
  if [ "$PREV" = "DOWN" ]; then
    meow "红果已恢复" "播放链路探测恢复正常：$OUT"
  fi
  echo "OK" > "$STATE"
else
  log "DOWN $OUT"
  if [ "$PREV" != "DOWN" ]; then
    meow "红果健康检查异常" "播放链路探测失败，可能被风控封禁，已触发双通道更新检查（npm SDK + signer 镜像）。详情：$OUT"
  fi
  echo "DOWN" > "$STATE"
  # 封控时立即触发双通道更新检查（节流 60 分钟）：npm SDK autoupdate + signer 镜像 autoupdate
  NOW=$(date +%s)
  LAST=$(cat "$DOWNCHECK" 2>/dev/null || echo 0)
  if [ $((NOW - LAST)) -ge 3600 ]; then
    echo "$NOW" > "$DOWNCHECK"
    nohup sh "$DIR/scripts/hongguo-autoupdate.sh" >/dev/null 2>&1 &
    nohup sh "$DIR/scripts/hongguo-signer-autoupdate.sh" >/dev/null 2>&1 &
  fi
fi
