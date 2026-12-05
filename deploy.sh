#!/usr/bin/env bash
# 部署脚本：更新代码 →（可选）重建镜像 → 重启服务 → 等服务真的起来。
#
# 用法：
#   ./deploy.sh                    # 交互：问要不要换分支、要不要重建镜像
#   ./deploy.sh --branch main      # 指定分支，不问
#   ./deploy.sh --build            # 顺带重建镜像
#   ./deploy.sh --no-update        # 只重启（刚改完 .env 时用）
#   ./deploy.sh --yes              # 无人值守：当前分支、不重建
#
# 为什么要这个脚本，而不是一条条手敲：
#   ① 顺序固定 —— 更新代码 → 构建 → 重启 → 验收。少一步或错一步，后面全白搭；
#   ② 验收是硬门槛 —— 服务没真的起来（healthy + /version）就当失败退出，
#      而不是「看着像起来了」；
#   ③ 不许悄悄冲掉部署机上的改动 —— 工作区脏就停下报错，人自己决定怎么办。
#
# 它不碰 .env（曲库凭据）也不碰 data/（房间快照、SQLite）：那两样不是代码，
# 部署脚本没有替它们做决定的道理。
#
# 零依赖：只用 bash + git + docker。NAS 上没装 Node 也能跑。
# 兼容 bash 3.2（macOS 自带）：不用关联数组、不用 mapfile、不用 ${var,,}。

set -euo pipefail

# 变量后面紧跟中文时，一律写成 ${VAR}。
# 原因：bash 3.2 在 UTF-8 locale 下会把 $VAR 后面那个多字节字符也算进变量名
# （"$health，" 会被当成变量 "health，"），报 "unbound variable" 而不是正常取值。

# ─────────────────────────────────────────────────────────────
# 输出
# ─────────────────────────────────────────────────────────────

BOLD=''
RESET=''
if [[ -t 1 ]]; then
  BOLD=$'\033[1m'
  RESET=$'\033[0m'
fi

step() { printf '\n%s▸ %s%s\n' "$BOLD" "$*" "$RESET"; }
info() { printf '  %s\n' "$*"; }
warn() { printf '  ! %s\n' "$*" >&2; }
fail() { printf '\n✗ %s\n' "$*" >&2; exit 1; }
ok() { printf '\n✓ %s\n' "$*"; }

usage() {
  cat <<'EOF'
用法：./deploy.sh [选项]

选项：
  -b, --branch <分支>   更新到指定分支（不给就在交互时问；不是终端就保持当前分支）
      --no-update       跳过「更新代码」（比如只想重启一下）
      --build           重新构建镜像（不给就在交互时问）
      --no-build        不重新构建镜像（不给就在交互时问，默认不构建）
  -y, --yes             不问任何问题：当前分支、不重建镜像
  -t, --timeout <秒>   等服务健康的超时，默认 120 秒
  -h, --help            显示这份说明

步骤：更新代码 →（可选）重建镜像 → 重启服务 → 等 healthy 并探测 /version。
EOF
}

# ─────────────────────────────────────────────────────────────
# 自己跑自己：先把自己复制一份
# ─────────────────────────────────────────────────────────────
#
# 第一步就是 git pull，而拉下来的新版本可能正好改了这个脚本。
# bash 是边执行边读脚本文件的：文件在执行途中变了，后面的指令会读歪
# （经典的「脚本更新自己，把自己跑坏」）。所以先把脚本复制到临时目录，
# 从副本继续跑 —— 原文件被 git 改动时，正在跑的那份不受影响。

SRC_SELF="$0"

if [[ -z "${GTS_DEPLOY_REEXEC:-}" ]]; then
  REPO_ROOT="$(cd "$(dirname "$SRC_SELF")" && pwd)"
  tmp_self="$(mktemp "${TMPDIR:-/tmp}/gts-deploy.XXXXXX")"
  cp "$SRC_SELF" "$tmp_self"
  set +e
  # REPO_ROOT 传下去：副本在 /tmp 下，不能再从副本的位置推算部署目录。
  GTS_DEPLOY_REEXEC=1 GTS_DEPLOY_ROOT="$REPO_ROOT" bash "$tmp_self" "$@"
  rc=$?
  set -e
  rm -f "$tmp_self"
  exit "$rc"
fi

REPO_ROOT="${GTS_DEPLOY_ROOT:-$(cd "$(dirname "$SRC_SELF")" && pwd)}"
cd "$REPO_ROOT"

# ─────────────────────────────────────────────────────────────
# 参数
# ─────────────────────────────────────────────────────────────

BRANCH=''
DO_UPDATE=1
DO_BUILD='' # 空 = 没指定，等交互时问
ASSUME_YES=0
TIMEOUT=120

while [[ $# -gt 0 ]]; do
  case "$1" in
    -b|--branch)
      [[ $# -ge 2 ]] || { echo "$1 后面要跟分支名" >&2; exit 2; }
      BRANCH="$2"
      shift 2
      ;;
    --branch=*)
      BRANCH="${1#*=}"
      shift
      ;;
    --no-update)
      DO_UPDATE=0
      shift
      ;;
    --build)
      DO_BUILD=1
      shift
      ;;
    --no-build)
      DO_BUILD=0
      shift
      ;;
    -y|--yes)
      ASSUME_YES=1
      shift
      ;;
    -t|--timeout)
      [[ $# -ge 2 ]] || { echo "$1 后面要跟秒数" >&2; exit 2; }
      TIMEOUT="$2"
      shift 2
      ;;
    --timeout=*)
      TIMEOUT="${1#*=}"
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "不认识的选项：$1" >&2
      usage >&2
      exit 2
      ;;
  esac
done

[[ "$TIMEOUT" =~ ^[0-9]+$ ]] || fail "超时秒数得是数字：$TIMEOUT"

[[ -f docker-compose.yml ]] || fail "这个目录里没有 docker-compose.yml：$REPO_ROOT"

# ─────────────────────────────────────────────────────────────
# docker compose
# ─────────────────────────────────────────────────────────────
#
# compose v2 是 docker 的插件（`docker compose`）；老机器上只有独立的
# `docker-compose` 二进制。两个都找一下，找到哪个用哪个。

COMPOSE=()
if docker compose version >/dev/null 2>&1; then
  COMPOSE=(docker compose)
elif command -v docker-compose >/dev/null 2>&1; then
  COMPOSE=(docker-compose)
else
  fail '找不到 docker compose（也没找到 docker-compose）。这台机器上要先有 Docker。'
fi

# ─────────────────────────────────────────────────────────────
# 问问题
# ─────────────────────────────────────────────────────────────

# 是不是终端：不是终端（比如被 CI、cron 或别的脚本调用）就别问，
# 直接用默认值，免得脚本卡在那儿等一个永远不来的回答。
interactive() { [[ "$ASSUME_YES" -eq 0 && -t 0 ]]; }

ask_yes_no() {
  # $1 = 问题，$2 = 默认（y / n）
  local q="$1" d="$2" ans=''
  if ! interactive; then
    if [[ "$d" == 'y' ]]; then return 0; fi
    return 1
  fi
  printf '  %s [y/N] ' "$q"
  read -r ans || ans=''
  ans="${ans:-$d}"
  if [[ "$ans" == 'y' || "$ans" == 'Y' ]]; then return 0; fi
  return 1
}

# 选分支：列远端分支让用户挑；回车 = 保持当前分支。
# 结果放进全局 PICKED_BRANCH（不靠命令替换：菜单文字会一起被收走）。
PICKED_BRANCH=''
ask_branch() {
  local cur=''
  cur="$(git rev-parse --abbrev-ref HEAD 2>/dev/null || echo '')"
  if [[ "$cur" == 'HEAD' ]]; then
    cur=''
  fi

  local -a list=()
  local picked=" $cur "
  if [[ -n "$cur" ]]; then
    list+=("$cur")
  fi

  local b=''
  while IFS= read -r b; do
    [[ -n "$b" ]] || continue
    # 当前分支通常也在远端列表里，不重复列
    case "$picked" in
      *" $b "*) continue ;;
    esac
    list+=("$b")
    picked="$picked$b "
  done < <(git for-each-ref --format='%(refname:short)' refs/remotes/origin 2>/dev/null | grep -v '^origin/HEAD$' || true)

  if [[ "${#list[@]}" -eq 0 ]]; then
    warn '没找到任何分支，保持当前分支。'
    PICKED_BRANCH="$cur"
    return 0
  fi

  printf '\n  要更新到哪个分支？\n'
  local i=0
  local item=''
  for item in "${list[@]}"; do
    i=$((i + 1))
    local mark=''
    if [[ "$item" == "$cur" ]]; then
      mark='  ← 当前分支'
    fi
    printf '    %d) %s%s\n' "$i" "$item" "$mark"
  done
  printf '  选一个（直接回车 = 当前分支）：'

  local pick=''
  read -r pick || pick=''
  if [[ -z "$pick" ]]; then
    PICKED_BRANCH="$cur"
    return 0
  fi
  if [[ ! "$pick" =~ ^[0-9]+$ ]] || [[ "$pick" -lt 1 ]] || [[ "$pick" -gt "${#list[@]}" ]]; then
    fail "看不懂的分支编号：$pick"
  fi
  PICKED_BRANCH="${list[$((pick - 1))]}"
}

# ─────────────────────────────────────────────────────────────
# 第一步：更新代码
# ─────────────────────────────────────────────────────────────

update_code() {
  step '更新代码'

  if ! git rev-parse --git-dir >/dev/null 2>&1; then
    warn '这里不是 git 仓库（可能是 git archive 出来的干净副本）：跳过更新代码。'
    return 0
  fi

  # 工作区脏就停下：部署机上的手改（改端口、改 compose）不该被脚本悄悄冲掉，
  # 也不该被脚本自作主张丢掉 —— 怎么处理，人自己决定。
  local dirty=''
  dirty="$(git status --porcelain --untracked-files=no)"
  if [[ -n "$dirty" ]]; then
    printf '%s\n' "$dirty" >&2
    fail '工作区有未提交的改动，脚本不动它。先 git stash / git checkout -- <文件>，再跑一次。'
  fi

  local cur=''
  cur="$(git rev-parse --abbrev-ref HEAD 2>/dev/null || echo '')"
  if [[ "$cur" == 'HEAD' ]]; then
    cur=''
    info '当前是游离 HEAD（detached），得指一个分支。'
  fi

  # 选分支
  if [[ -z "$BRANCH" ]]; then
    if interactive; then
      ask_branch
      BRANCH="$PICKED_BRANCH"
    else
      BRANCH="$cur"
    fi
  fi
  if [[ -z "$BRANCH" ]]; then
    fail '不知道该更新到哪个分支：用 --branch <分支> 指一个。'
  fi
  info "分支：$BRANCH"

  # 取远端最新
  if ! git remote | grep -q '^origin$'; then
    warn '这个仓库没有 origin 远端：跳过 fetch，只在本地分支上走。'
  else
    info '拉远端…'
    if ! git fetch --prune origin; then
      fail 'git fetch 失败：查一下网络和远端凭据（SSH key / HTTPS token）。'
    fi
  fi

  # 切到目标分支
  if git show-ref --verify --quiet "refs/heads/$BRANCH"; then
    if ! git checkout "$BRANCH"; then
      fail "切不到分支 ${BRANCH}（可能被别的 worktree 占着？）。"
    fi
  elif git show-ref --verify --quiet "refs/remotes/origin/$BRANCH"; then
    git checkout --track -b "$BRANCH" "origin/$BRANCH"
  else
    fail "本地和 origin 都没有分支 ${BRANCH}。"
  fi

  local old_sha=''
  old_sha="$(git rev-parse HEAD)"

  # 快进：只接受「远端在前面」的情况。分叉了不自动合并 —— 合并策略该由人决定。
  if git show-ref --verify --quiet "refs/remotes/origin/$BRANCH"; then
    if ! git merge --ff-only "origin/$BRANCH"; then
      fail "分支 $BRANCH 和 origin/$BRANCH 分叉了，脚本不自动合并。自己 git rebase / merge 完再来。"
    fi
  fi

  local new_sha=''
  new_sha="$(git rev-parse HEAD)"
  if [[ "$new_sha" == "$old_sha" ]]; then
    info '代码已经是最新。'
  else
    info "更新到 ${new_sha:0:7}："
    git --no-pager log --oneline "$old_sha..$new_sha" | head -n 20 | sed 's/^/    /'
    # Dockerfile / compose 变了，光重启不够：容器还得按新配置重建。
    local changed=''
    changed="$(git diff --name-only "$old_sha" "$new_sha" -- Dockerfile docker-compose.yml || true)"
    if [[ -n "$changed" ]]; then
      warn 'Dockerfile / docker-compose.yml 变了：光重启不生效，得重新构建镜像（--build）。'
    fi
  fi
}

# ─────────────────────────────────────────────────────────────
# 第二步：构建（可选）
# ─────────────────────────────────────────────────────────────

build_image() {
  step '构建镜像'

  if [[ -z "$DO_BUILD" ]]; then
    if ask_yes_no '要重新构建镜像吗？（只改了页面/JS 的话不用）' 'n'; then
      DO_BUILD=1
    else
      DO_BUILD=0
    fi
  fi

  if [[ "$DO_BUILD" -eq 1 ]]; then
    info 'docker compose up -d --build'
    "${COMPOSE[@]}" up -d --build
    info '镜像构建完成，容器已按新镜像重建。'
  else
    info '跳过（页面和 JS 是挂进容器的，改完重启就够）。'
  fi
}

# ─────────────────────────────────────────────────────────────
# 第三步：重启
# ─────────────────────────────────────────────────────────────

container_ids() {
  # `ps -q` 只列跑着的；加 -a 把停了的也算上 —— 停了也该拉起来。
  "${COMPOSE[@]}" ps -q -a 2>/dev/null || "${COMPOSE[@]}" ps -q 2>/dev/null || true
}

restart_service() {
  step '重启服务'

  if [[ "$DO_BUILD" -eq 1 ]]; then
    # 已经在 build 那步 up -d --build 过了，容器就是新的，不用再重启一次。
    info '容器已随新镜像重建，跳过单独重启。'
    return 0
  fi

  if [[ -n "$(container_ids)" ]]; then
    info 'docker compose restart'
    "${COMPOSE[@]}" restart
  else
    info '还没有容器，第一次起：docker compose up -d'
    "${COMPOSE[@]}" up -d
  fi
}

# ─────────────────────────────────────────────────────────────
# 第四步：验收
# ─────────────────────────────────────────────────────────────

# 容器健康状态：没有 healthcheck 的容器返回 none（那就跳过这一关）。
health_of() {
  docker inspect --format '{{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}' "$1" 2>/dev/null || echo unknown
}

# 服务版本接口：优先在容器里问（端口映射、NAT 都不管事），
# 容器里没有 wget 就从宿主问映射出来的端口。
probe_version() {
  local cid="$1" out=''
  out="$(docker exec "$cid" wget -qO- 'http://127.0.0.1:8765/version' 2>/dev/null || true)"
  if [[ -z "$out" ]]; then
    local port=''
    port="$(docker port "$cid" 8765/tcp 2>/dev/null | head -n 1 | awk -F: '{print $NF}')"
    if [[ -n "$port" ]]; then
      if command -v curl >/dev/null 2>&1; then
        out="$(curl -fsS "http://127.0.0.1:$port/version" 2>/dev/null || true)"
      elif command -v wget >/dev/null 2>&1; then
        out="$(wget -qO- "http://127.0.0.1:$port/version" 2>/dev/null || true)"
      fi
    fi
  fi
  printf '%s' "$out"
}

dump_logs() {
  warn '容器最近 50 行日志：'
  "${COMPOSE[@]}" logs --tail 50 2>&1 | sed 's/^/    /' >&2 || true
}

VER_RAW=''
verify_service() {
  step '验收'

  local cid=''
  cid="$(container_ids | head -n 1)"
  if [[ -z "$cid" ]]; then
    dump_logs
    fail 'compose 里没有容器：服务没起来。'
  fi

  local health=''
  health="$(health_of "$cid")"
  if [[ "$health" != 'none' && "$health" != 'unknown' ]]; then
    info "等容器健康（当前 ${health}，超时 ${TIMEOUT} 秒）…"
    local deadline=$((SECONDS + TIMEOUT))
    while :; do
      health="$(health_of "$cid")"
      case "$health" in
        healthy)
          info '容器 healthy。'
          break
          ;;
        unhealthy)
          dump_logs
          fail '容器不健康（unhealthy）。'
          ;;
        none | unknown)
          break
          ;;
      esac
      if [[ "$SECONDS" -ge "$deadline" ]]; then
        dump_logs
        fail "等了 ${TIMEOUT} 秒容器还没 healthy。"
      fi
      sleep 3
    done
  else
    info '这个容器没配 healthcheck：跳过健康检查，直接探活。'
  fi

  local ver=''
  ver="$(probe_version "$cid")"
  if [[ -z "$ver" ]]; then
    dump_logs
    fail '服务没回答 /version：没起来。'
  fi
  info "版本接口：$ver"
  VER_RAW="$ver"
}

# ─────────────────────────────────────────────────────────────
# 走一遍
# ─────────────────────────────────────────────────────────────

main() {
  info "部署目录：$REPO_ROOT"

  if [[ "$DO_UPDATE" -eq 1 ]]; then
    update_code
  else
    step '更新代码'
    info '跳过（--no-update）。'
  fi

  build_image
  restart_service
  verify_service

  local head_sha=''
  head_sha="$(git rev-parse --short HEAD 2>/dev/null || echo '')"
  local build_note='未构建'
  if [[ "$DO_BUILD" -eq 1 ]]; then
    build_note='已构建'
  fi

  ok "部署完成：${BRANCH:-当前分支}${head_sha:+ @ ${head_sha}}（镜像${build_note}）· ${VER_RAW}"
}

main "$@"
