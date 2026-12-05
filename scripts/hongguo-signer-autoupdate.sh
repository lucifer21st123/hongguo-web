#!/bin/sh
# signer 镜像自动更新：查 Docker Hub 新 tag，有新版则构建导入 + 更新 compose + 健康验证 + 失败回滚
# 触发：crontab 定期（每 6 小时）+ healthcheck 检测到封控 DOWN 时（节流 60 分钟）
# 版本策略与 npm autoupdate 一致：只认 vX.Y.Z 语义化 tag，高于当前才升级，失败自动回滚
DIR=/volume1/docker/hongguo-web
LOG="$DIR/scripts/signer-autoupdate.log"
LOCK="$DIR/scripts/.signer-updating"
STATE="$DIR/scripts/.health-state"
MEOW_ID="2750b6e0"
REPO=beilunyang/openhongguo-signer
MIRROR=https://docker.1ms.run
D=/usr/local/bin/docker

log() { echo "$(date '+%F %T') $*" >> "$LOG"; }

meow() {
  curl -s -m 15 -X POST "https://api.chuckfang.com/$MEOW_ID" \
    -H 'Content-Type: application/json' \
    -d "{\"title\": \"$1\", \"msg\": $(printf '%s' "$2" | jq -Rs .)}" >/dev/null 2>&1
}

# 修复 Container Manager 幽灵容器名（compose 重建时出生名与最终名不一致，见 autoupdate.sh 注释）
fix_cm_config() {
  CM_DIR=/volume1/@appconf/ContainerManager
  sleep 2
  for name in hongguo-web hongguo-signer; do
    for f in "$CM_DIR"/*_${name}.config; do
      [ -f "$f" ] || continue
      if jq -c --arg n "$name" '.name = $n' "$f" > "$CM_DIR/${name}.config.tmp" 2>/dev/null; then
        mv "$CM_DIR/${name}.config.tmp" "$CM_DIR/${name}.config"
        rm -f "$f"
        log "CM config fixed: $(basename "$f") -> ${name}.config"
      fi
    done
  done
}

# 防并发
[ -f "$LOCK" ] && exit 0

IMG=$($D inspect hongguo-signer --format '{{.Config.Image}}' 2>/dev/null) || { log "ERROR hongguo-signer container missing"; exit 1; }
CURRENT=${IMG##*:}

TOKEN=$(curl -s -m 20 "$MIRROR/openapi/v1/auth/token?service=docker.1ms.run&scope=repository:$REPO:pull" | jq -r .token)
if [ -z "$TOKEN" ] || [ "$TOKEN" = "null" ]; then
  log "WARN token fetch failed, skip this round"
  exit 0
fi
TAGS=$(curl -s -m 20 -H "Authorization: Bearer $TOKEN" "$MIRROR/v2/$REPO/tags/list" | jq -r '.tags[]?' 2>/dev/null)
if [ -z "$TAGS" ]; then
  log "WARN tags fetch failed, skip this round"
  exit 0
fi
NEWEST=$(echo "$TAGS" | grep -E '^v[0-9]+\.[0-9]+\.[0-9]+$' | sort -V | tail -1)

if [ "$NEWEST" = "$CURRENT" ]; then
  exit 0
fi
HIGHER=$(printf '%s\n%s\n' "$CURRENT" "$NEWEST" | sort -V | tail -1)
if [ "$HIGHER" != "$NEWEST" ]; then
  log "up-to-date $CURRENT (registry newest $NEWEST not newer)"
  exit 0
fi

log "update $CURRENT -> $NEWEST starting"
touch "$LOCK"
trap 'rm -f "$LOCK"' EXIT

rollback() {
  log "ROLLBACK to $CURRENT"
  sed -i "s|$REPO:v[0-9][0-9.]*|$REPO:$CURRENT|" "$DIR/docker-compose.yml"
  cd "$DIR" && $D compose up -d >> "$LOG" 2>&1
  fix_cm_config
  meow "红果 signer 升级失败" "signer $NEWEST 健康验证未通过，已回滚到 $CURRENT，详情见 signer-autoupdate.log"
  exit 1
}

if ! sh "$DIR/scripts/build-signer-image.sh" "$NEWEST" >> "$LOG" 2>&1; then
  log "ERROR build $NEWEST failed"
  rollback
fi

sed -i "s|$REPO:v[0-9][0-9.]*|$REPO:$NEWEST|" "$DIR/docker-compose.yml"
cd "$DIR" || exit 1
$D compose up -d >> "$LOG" 2>&1 || rollback
fix_cm_config

# 等 signer 就绪（最多 120 秒，冷启动实测约 15 秒）
i=0
READY=""
while [ $i -lt 24 ]; do
  sleep 5
  READY=$($D exec hongguo-signer wget -qO- http://127.0.0.1:19830/ready 2>/dev/null || true)
  echo "$READY" | grep -q '"ready":true' && break
  i=$((i+1))
done
echo "$READY" | grep -q '"ready":true' || { log "signer not ready after update"; rollback; }

# 健康验证：探活走 hongguo-web 容器内 SDK（含 SIGNER_URL 真机签名链路）
$D cp "$DIR/scripts/probe.mjs" hongguo-web:/app/hongguo-probe.mjs >/dev/null 2>&1
OUT=$($D exec -w /app hongguo-web node hongguo-probe.mjs 2>/dev/null)
if echo "$OUT" | grep -q '"status":"OK"'; then
  log "updated to $NEWEST, health OK: $OUT"
  echo "OK" > "$STATE"
  rm -rf /volume1/signer-build
  meow "红果 signer 升级完成" "signer $CURRENT -> $NEWEST，播放链路验证通过"
else
  log "health check after signer update FAILED: $OUT"
  rollback
fi
