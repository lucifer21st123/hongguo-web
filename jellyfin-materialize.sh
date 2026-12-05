#!/bin/bash
# strm -> 真实 mp4 落库（按剧集目录保存真实文件，便于管理/上传云盘）
# 用法: jellyfin-materialize.sh <导出解包目录> [目标库目录]
HG_BASE="${HG_BASE:-http://127.0.0.1:3000}"
CACHE=/volume1/docker/hongguo-web/data/cache/mp4
SRC="${1:?need src dir}"
DEST="${2:-/volume1/video/hongguo-jf}"
[ -d "$SRC" ] || { echo "materialize: src dir not found: $SRC"; exit 1; }
mkdir -p "$DEST"

n_orphan=0; n_have=0; n_link=0; n_dl=0; n_fail=0; n_confail=0

# 1) 清理孤儿 mp4（对应 strm 已不在最新导出里 = 收藏已取消）；跳过 DSM 的 @eaDir
while IFS= read -r -d '' mp; do
  rel="${mp#"$DEST"/}"
  if [ ! -f "$SRC/${rel%.mp4}.strm" ]; then
    rm -f -- "$mp"; n_orphan=$((n_orphan+1)); echo "orphan rm: $rel"
  fi
done < <(find "$DEST" -name '*.mp4' -not -path '*@eaDir*' -type f -print0)
find "$DEST" -mindepth 1 -type d -empty -not -path '*@eaDir*' -delete

# 2) strm -> mp4
while IFS= read -r -d '' s; do
  rel="${s#"$SRC"/}"
  strm="$DEST/$rel"
  tgt="$DEST/${rel%.strm}.mp4"
  if [ -f "$tgt" ]; then rm -f -- "$strm"; n_have=$((n_have+1)); continue; fi
  url=$(cat -- "$s" 2>/dev/null) || continue
  case "$url" in
    */mp4/*) ;;
    *) echo "skip non-mp4 strm: $rel"; continue ;;
  esac
  id=${url##*/mp4/}
  cf="$CACHE/${id//\//_}.mp4"
  if [ ! -f "$cf" ]; then
    # 缓存 miss：经 /mp4 端点补缓存（顺带完成解密 remux）
    if ! curl -sf -m 300 -o /dev/null "$url"; then
      echo "download failed: $rel"; n_fail=$((n_fail+1)); n_confail=$((n_confail+1))
      # 熔断：连续失败 = 上游风控/封锁进行中，继续请求只会烧掉设备档案
      if [ "$n_confail" -ge "${MAT_MAXFAILS:-5}" ]; then
        echo "materialize: circuit breaker tripped after $n_confail consecutive failures - upstream likely blocked, aborting"
        break
      fi
      continue
    fi
    n_confail=0
    n_dl=$((n_dl+1))
    # 节流：爆发式解析/下载会触发上游对匿名设备的临时限制（2026-11-20 实测约 90 分钟）
    sleep "${MAT_DELAY:-2}"
  fi
  if [ -f "$cf" ]; then
    mkdir -p "$(dirname "$tgt")"
    if ln "$cf" "$tgt" 2>/dev/null || cp "$cf" "$tgt"; then
      rm -f -- "$strm"
      n_link=$((n_link+1))
    else
      echo "link failed: $rel"; n_fail=$((n_fail+1))
    fi
  else
    echo "cache miss after fetch: $rel"; n_fail=$((n_fail+1))
  fi
done < <(find "$SRC" -name '*.strm' -print0)

echo "[$(date '+%F %T')] materialize done: exist=$n_have linked=$n_link downloaded=$n_dl orphan_rm=$n_orphan fail=$n_fail"
[ "$n_fail" -eq 0 ]
