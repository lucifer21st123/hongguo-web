#!/bin/sh
# 红果自动更新：查 npm openhongguo 最新版，更新则替换 vendor 并重建容器，健康验证失败自动回滚
DIR=/volume1/docker/hongguo-web
VENDOR="$DIR/vendor/openhongguo"
PROBE="$DIR/scripts/probe.mjs"
LOCK="$DIR/scripts/.updating"
STATE="$DIR/scripts/.health-state"
LOG="$DIR/scripts/autoupdate.log"
MEOW_ID="2750b6e0"
PKG=openhongguo
D=/usr/local/bin/docker

log() { echo "$(date '+%F %T') $*" >> "$LOG"; }

meow() {
  curl -s -m 15 -X POST "https://api.chuckfang.com/$MEOW_ID" \
    -H 'Content-Type: application/json' \
    -d "{\"title\": \"$1\", \"msg\": $(printf '%s' "$2" | jq -Rs .)}" >/dev/null 2>&1
}

# 修复 Container Manager 配置：compose 重建时新容器以临时名 <旧容器短ID>_hongguo-web 出生再改名，
# CM 按出生名在 /volume1/@appconf/ContainerManager 建 .config 且不跟随改名，
# 导致 GUI 显示幽灵容器名、双击报 "no such container"。重建后统一改回正确名。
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

CURRENT=$(jq -r '.version' "$VENDOR/package.json" 2>/dev/null)
if [ -z "$CURRENT" ] || [ "$CURRENT" = "null" ]; then
  log "ERROR cannot read current vendor version"
  exit 1
fi

LATEST=$(curl -s -m 10 "https://registry.npmjs.org/$PKG/latest" 2>/dev/null | jq -r '.version' 2>/dev/null)
if [ -z "$LATEST" ] || [ "$LATEST" = "null" ]; then
  LATEST=$(curl -s -m 10 "https://registry.npmmirror.com/$PKG/latest" 2>/dev/null | jq -r '.version' 2>/dev/null)
fi
if [ -z "$LATEST" ] || [ "$LATEST" = "null" ]; then
  log "WARN cannot fetch npm latest"
  exit 0
fi

if [ "$CURRENT" = "$LATEST" ]; then
  exit 0
fi

# 版本比较：只比基础版本号。基础号相同时，本地 fork（-medusa 等后缀，含上游未合并修复如 x-medusa 头）
# 比官方同号版本修复更全，不算更新；等官方发更高版本号（如 0.4.2）才升级，失败会自动回滚
CUR_BASE=$(printf '%s' "$CURRENT" | cut -d- -f1)
LAT_BASE=$(printf '%s' "$LATEST" | cut -d- -f1)
NEWEST=$(printf '%s\n%s\n' "$CUR_BASE" "$LAT_BASE" | sort -V | tail -1)
if [ "$CUR_BASE" = "$LAT_BASE" ] || [ "$NEWEST" != "$LAT_BASE" ]; then
  log "up-to-date $CURRENT (npm latest $LATEST not newer)"
  exit 0
fi

log "update $CURRENT -> $LATEST starting"
touch "$LOCK"
trap 'rm -f "$LOCK"' EXIT

BAK="$DIR/vendor/openhongguo.bak.$(date +%Y%m%d%H%M%S)"
if ! cp -a "$VENDOR" "$BAK"; then
  log "ERROR backup failed"
  exit 1
fi

rollback() {
  log "ROLLBACK to $CURRENT"
  rm -rf "$VENDOR"
  mv "$BAK" "$VENDOR"
  $D run --rm -v "$DIR:/app" -w /app node:24-alpine npm install --package-lock-only --omit=dev --no-audit --no-fund >> "$LOG" 2>&1
  cd "$DIR" && $D compose build >> "$LOG" 2>&1 && $D compose up -d >> "$LOG" 2>&1
  fix_cm_config
  meow "红果升级失败" "openhongguo $LATEST 健康验证未通过，已回滚到 $CURRENT，详情见 autoupdate.log"
  exit 1
}

TARBALL="/tmp/$PKG-$LATEST.tgz"
if ! curl -sf -m 180 -o "$TARBALL" "https://registry.npmjs.org/$PKG/-/$PKG-$LATEST.tgz"; then
  if ! curl -sf -m 180 -o "$TARBALL" "https://registry.npmmirror.com/$PKG/-/$PKG-$LATEST.tgz"; then
    log "ERROR download $LATEST failed"
    rm -rf "$BAK" "$TARBALL"
    exit 1
  fi
fi

TMP=$(mktemp -d)
if ! tar -xzf "$TARBALL" -C "$TMP"; then
  rm -rf "$TMP" "$TARBALL" "$BAK"
  log "ERROR extract failed"
  exit 1
fi
rm -rf "$VENDOR"
mv "$TMP/package" "$VENDOR"
rm -rf "$TMP" "$TARBALL"
log "vendor replaced with $LATEST"

# 刷新 package-lock.json 里 vendored 包的版本记录
if ! $D run --rm -v "$DIR:/app" -w /app node:24-alpine npm install --package-lock-only --omit=dev --no-audit --no-fund >> "$LOG" 2>&1; then
  log "WARN npm install (lock refresh) failed, continue build"
fi

cd "$DIR" || exit 1
if ! $D compose build >> "$LOG" 2>&1; then
  log "ERROR build failed"
  rollback
fi
if ! $D compose up -d >> "$LOG" 2>&1; then
  log "ERROR up -d failed"
  rollback
fi
fix_cm_config

sleep 10
$D cp "$PROBE" hongguo-web:/app/hongguo-probe.mjs >/dev/null 2>&1
OUT=$($D exec -w /app hongguo-web node hongguo-probe.mjs 2>/dev/null)
if echo "$OUT" | grep -q '"status":"OK"'; then
  log "updated to $LATEST, health OK: $OUT"
  echo "OK" > "$STATE"
  rm -rf "$DIR"/vendor/openhongguo.bak.* 2>/dev/null
  meow "红果升级完成" "openhongguo $CURRENT -> $LATEST，播放链路验证通过"
else
  log "health check after update FAILED: $OUT"
  rollback
fi
