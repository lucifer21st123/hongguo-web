#!/bin/sh
# 手动构建/更新 openhongguo-signer 镜像：绕过 daemon 慢速拉取，用 curl 经 1ms.run 下载 blob，
# sha256 校验后组装 legacy docker-save 格式 tar，docker load 导入
# 用法: sh build-signer-image.sh [tag]   默认 v0.4.1
set -e
TAG=${1:-v0.4.1}
B=/volume1/signer-build
IMG=$B/img
REPO=beilunyang/openhongguo-signer
MIRROR=https://docker.1ms.run
D=/usr/local/bin/docker

mkdir -p "$IMG"
cd "$IMG"

new_token() {
  TOKEN=$(curl -s -m 20 "$MIRROR/openapi/v1/auth/token?service=docker.1ms.run&scope=repository:$REPO:pull" | jq -r .token)
  [ -n "$TOKEN" ] && [ "$TOKEN" != "null" ] || { echo "token fetch failed" >&2; return 1; }
}
new_token
AUTH="Authorization: Bearer $TOKEN"

verify() { # $1 file, $2 digest(sha256:...)
  [ "sha256:$(sha256sum "$1" | cut -d' ' -f1)" = "$2" ]
}

fetch() { # $1 digest, $2 outfile；已存在且校验通过则跳过
  [ -f "$2" ] && verify "$2" "$1" && return 0
  rm -f "$2" "$2.part"
  n=0
  while [ $n -lt 5 ]; do
    n=$((n+1))
    curl -sL -m 900 --retry 2 -C - -H "$AUTH" -o "$2.part" "$MIRROR/v2/$REPO/blobs/$1" || { sleep 3; new_token && AUTH="Authorization: Bearer $TOKEN"; continue; }
    if verify "$2.part" "$1"; then mv "$2.part" "$2"; return 0; fi
    echo "digest mismatch on $1 (attempt $n), retrying" >&2
    rm -f "$2.part"
    sleep 3
    new_token && AUTH="Authorization: Bearer $TOKEN"
  done
  echo "FAILED to fetch $1" >&2
  return 1
}

# 清单：index -> amd64 manifest -> config digest + layer digests
curl -sL -m 60 -H "$AUTH" -H "Accept: application/vnd.oci.image.index.v1+json,application/vnd.docker.distribution.manifest.list.v2+json" "$MIRROR/v2/$REPO/manifests/$TAG" -o index.json
AMD=$(jq -r '.manifests[] | select(.platform.architecture=="amd64") | .digest' index.json)
echo "amd64 manifest: $AMD"
curl -sL -m 60 -H "$AUTH" -H "Accept: application/vnd.oci.image.manifest.v1+json,application/vnd.docker.distribution.manifest.v2+json" "$MIRROR/v2/$REPO/manifests/$AMD" -o manifest.raw.json
verify manifest.raw.json "$AMD" || { echo "manifest digest mismatch" >&2; exit 1; }

CFG=$(jq -r .config.digest manifest.raw.json)
CFGHEX=$(echo "$CFG" | sed 's/sha256://')
fetch "$CFG" "$CFGHEX.json"
echo "config ok: $CFGHEX.json"

# 逐层下载（串行，避免镜像源限速）
i=0
for DG in $(jq -r '.layers[].digest' manifest.raw.json); do
  HEX=$(echo "$DG" | sed 's/sha256://')
  echo "layer $i: $DG ($(jq -r ".layers[$i].size" manifest.raw.json) bytes)"
  fetch "$DG" "$HEX.gz"
  gunzip -c "$HEX.gz" > "layer-$i.tar"
  i=$((i+1))
done
NLAYER=$i
echo "downloaded $NLAYER layers"

# legacy manifest.json
LAYERS=$(seq 0 $((NLAYER-1)) | sed 's/^/layer-/' | sed 's/$/.tar/' | jq -R . | jq -s .)
jq -n --arg cfg "$CFGHEX.json" --argjson layers "$LAYERS" --arg repo "$REPO:$TAG" \
  '[{Config: $cfg, RepoTags: [$repo], Layers: $layers}]' > manifest.json
cat manifest.json

cd "$B"
echo "=== building tar ==="
TARFILES="manifest.json $CFGHEX.json"
i=0
while [ $i -lt $NLAYER ]; do TARFILES="$TARFILES layer-$i.tar"; i=$((i+1)); done
tar cf signer-image.tar -C "$IMG" $TARFILES

echo "=== docker load ==="
$D load -i "$B/signer-image.tar"
$D tag "$REPO:$TAG" "$REPO:latest"
$D images | grep signer
echo "DONE $TAG"
