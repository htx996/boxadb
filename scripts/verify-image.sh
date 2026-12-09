#!/usr/bin/env bash
#
# scripts/verify-image.sh — 推送镜像后的强制校验
#
# 为什么存在：2026-12-08 我连着犯了两个错——
#   ① 用本机 docker build+push 发 latest，把多架构覆盖成 arm64 单架构（x86 用户直接 exec format error）；
#   ② 本地桌面构建残留的 embedded/node-windows-arm64.gz（30.9MB）被 go:embed 编进 Linux 二进制，
#      镜像从 61MB 涨到 91MB。
# 两个错误都能在推送后 30 秒内被查出来，我当时一个都没查。所以这里把"查"变成脚本，不靠记性。
#
# 用法：sh scripts/verify-image.sh [镜像引用]      默认 wukongdaily/boxadb:latest
# 退出码非 0 = 不许当成发布完成。
set -eu

REF=${1:-wukongdaily/boxadb:latest}
PORT=${PORT:-8799}
NAME=boxadb-verify-$$

say(){ printf '\033[1;32m==>\033[0m %s\n' "$*"; }
die(){ printf '\033[1;31m✗ 校验失败：\033[0m %s\n' "$*" >&2; exit 1; }

command -v docker >/dev/null 2>&1 || die "需要 docker"
docker info >/dev/null 2>&1 || die "docker 守护进程没起来"

cleanup(){ docker rm -f "$NAME" >/dev/null 2>&1 || true; }
trap cleanup EXIT INT TERM

# ── 1) 必须是多架构索引，且 amd64 必须在 ────────────────────
say "1/4 架构清单（$REF）"
raw=$(docker buildx imagetools inspect --raw "$REF" 2>/dev/null) \
  || die "取不到镜像信息，确认已推送且 buildx 可用"
case "$raw" in
  *image.index.v1*json*|*manifest.list.v2*json*) : ;;
  *) die "这不是多架构索引（单架构镜像）。禁止用本机 docker build+push 发 latest，
        请用：docker buildx build --platform linux/amd64,linux/arm64 --push ." ;;
esac
insp=$(docker buildx imagetools inspect "$REF" 2>/dev/null)
echo "$insp" | grep -q "linux/amd64" || die "索引里没有 linux/amd64 —— x86 NAS 用户拉不到可用镜像"
echo "$insp" | grep -q "linux/arm64" || die "索引里没有 linux/arm64"
say "   ✓ 含 linux/amd64 与 linux/arm64"

# ── 2) 二进制层体积：夹带桌面捆绑 Node 会瞬间涨 30MB ──────────
say "2/4 二进制层体积"
docker pull -q --platform linux/amd64 "$REF" >/dev/null 2>&1 || die "拉取 amd64 失败"
layer=$(docker history --format '{{.Size}}|{{.CreatedBy}}' "$REF" 2>/dev/null \
        | awk -F'|' '$2 ~ /^COPY/ && $2 ~ /boxadb-bridge/ {print $1; exit}')
[ -n "$layer" ] || die "history 里找不到 boxadb-bridge 层"
mb=$(printf '%s' "$layer" | grep -o '[0-9.]*' | head -1)
unit=$(printf '%s' "$layer" | grep -oE 'kB|MB|GB|B$' | head -1)
case "$unit" in GB) mb=$(awk "BEGIN{print $mb*1024}");; kB) mb=$(awk "BEGIN{print $mb/1024}");; esac
awk -v m="$mb" 'BEGIN{exit !(m<=12)}' || die "二进制层 ${mb}MB 异常偏大——八成是把 embedded/node-*.gz 编进去了（正常约 6MB）。检查 .dockerignore 是否排除 embedded/node-*"
say "   ✓ 二进制层 ${mb}MB（阈值 12MB）"

# ── 3) amd64 真的能跑起来 ────────────────────────────────────
say "3/4 amd64 起容器实测"
docker run -d --platform linux/amd64 --name "$NAME" -p "$PORT:8765" "$REF" >/dev/null 2>&1 || die "amd64 容器启动失败（exec format error？）"
ok=0
for i in 1 2 3 4 5 6 7 8 9 10; do
  sleep 2
  if [ "$(curl -s -o /dev/null -w '%{http_code}' --max-time 8 "http://127.0.0.1:$PORT/health" 2>/dev/null)" = "200" ]; then ok=1; break; fi
done
[ "$ok" = 1 ] || { docker logs "$NAME" 2>&1 | tail -5 >&2; die "/health 10 次没通"; }
say "   ✓ /health 200"

# ── 4) 页面与更新日志文件确实在镜像里 ────────────────────────
say "4/4 页面资源"
page=$(curl -s --max-time 15 "http://127.0.0.1:$PORT/")
for k in news-btn ntpfix i-date view-guide rec-entry; do
  printf '%s' "$page" | grep -q "$k" || die "首页缺少 $k（前端没打进去？）"
done
code=$(curl -s -o /dev/null -w '%{http_code}' --max-time 15 "http://127.0.0.1:$PORT/changelog-docker.json")
[ "$code" = "200" ] || die "changelog-docker.json 返回 $code（NAS 版铃铛会整个不出现）"
say "   ✓ 首页含 news-btn/ntpfix/i-date/view-guide/rec-entry，changelog-docker.json 200"

say "全部通过：$REF 可以当作发布完成"
