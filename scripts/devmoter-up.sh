#!/usr/bin/env bash
# `devmoter` with no arguments: save uncommitted work to a backup branch,
# move to the latest main, reinstall dependencies when the lockfile changed,
# rebuild, and restart the user service. Everything runs inside main() so
# bash has read the whole script before git replaces this file on disk.
set -Eeuo pipefail

say() { printf '\n== %s\n' "$*"; }
fail() { printf '\n失敗: %s\n' "$*" >&2; exit 1; }

is_devmoter_checkout() {
  [ -d "$1/.git" ] && [ -f "$1/package.json" ] &&
    python3 -c 'import json,sys; sys.exit(json.load(open(sys.argv[1])).get("name") != "devmoter-fast")' "$1/package.json" 2>/dev/null
}

find_repo() {
  local candidate
  for candidate in "${DEVMOTER_REPO:-}" "$(cd "$(dirname "${BASH_SOURCE[0]}")/.." 2>/dev/null && pwd -P)" \
                   "$(git rev-parse --show-toplevel 2>/dev/null || true)"; do
    if [ -n "$candidate" ] && is_devmoter_checkout "$candidate"; then
      (cd "$candidate" && pwd -P)
      return 0
    fi
  done
  return 1
}

backup_commit() {
  local message="$1"
  local ident=()
  git config user.email >/dev/null 2>&1 || ident+=(-c user.email=devmoter@localhost)
  git config user.name >/dev/null 2>&1 || ident+=(-c user.name=DevMoter)
  git "${ident[@]}" commit --quiet --no-verify --no-gpg-sign -m "$message"
}

service_env() {
  systemctl --user show -p Environment --value "$1" 2>/dev/null | tr ' ' '\n' |
    sed -n "s/^$2=//p" | tail -n 1
}

RESTART_HELPER='
set -u
unit="$1"; shift
for pidfile in "$@"; do
  pid="$(cat "$pidfile" 2>/dev/null || true)"
  # Only a live DevMoter/OpenCode process: a stale pidfile may name a reused pid.
  if [[ "$pid" =~ ^[0-9]+$ ]] &&
     tr "\0" " " < "/proc/$pid/cmdline" 2>/dev/null | grep -Eq "(server\.mjs|opencode)"; then
    echo "手動起動の DevMoter を停止します (pid $pid)"
    kill "$pid" 2>/dev/null || true
    for _ in $(seq 1 20); do kill -0 "$pid" 2>/dev/null || break; sleep .25; done
  fi
  rm -f "$pidfile"
done
systemctl --user enable --quiet "$unit" 2>/dev/null || true
systemctl --user restart --no-block "$unit"
'

main() {
  case "${1:-}" in
    "") ;;
    -h|--help)
      echo "Usage: devmoter"
      echo "未コミットの変更を退避ブランチに保存し、最新の main に移動して再ビルド・再起動します。"
      return 0
      ;;
    *) echo "Usage: devmoter   (引数なし)" >&2; return 2 ;;
  esac

  local repo remote="${DEVMOTER_UP_REMOTE:-origin}" branch="${DEVMOTER_UP_BRANCH:-main}"
  local unit="devmoter-fast.service" stamp previous backup=""
  repo="$(find_repo)" || fail "DevMoter FAST のフォルダが見つかりません。DevMoter-FAST の中で実行してください。"
  cd "$repo"
  echo "DevMoter FAST: $repo"

  exec 9>"$(git rev-parse --git-dir)/devmoter-up.lock"
  if command -v flock >/dev/null 2>&1 && ! flock -n 9; then
    fail "別の devmoter がまだ動いています。終わってからもう一度実行してください。"
  fi

  stamp="$(date +%Y%m%d-%H%M%S)"
  previous="$(git rev-parse HEAD)"
  trap 'printf "\n途中で止まりました。元の状態はコミット %s%s に残っています。\n" "${previous:0:12}" "${backup:+ (退避ブランチ $backup)}" >&2' ERR

  git fetch --quiet --prune "$remote" "$branch"
  local target
  target="$(git rev-parse "refs/remotes/$remote/$branch")"
  # Ignored local files at paths the target tracks would be overwritten by the
  # switch; keep them in the backup commit too.
  local clobbered=() path
  while IFS= read -r -d '' path; do
    if [ -e "$path" ] || [ -L "$path" ]; then clobbered+=("$path"); fi
  done < <(git ls-tree -r -z --name-only "$target" | git check-ignore -z --stdin || true)

  say "1/5 未コミットの変更を退避"
  if [ -n "$(git status --porcelain)" ] || [ "${#clobbered[@]}" -gt 0 ]; then
    backup="devmoter-backup/$stamp"
    git switch --quiet -c "$backup"
    # Staged content first: a later `git add -A` would replace it with the
    # working-tree version of the same file.
    if ! git diff --cached --quiet; then
      backup_commit "DevMoter: ステージ済みの変更を退避 ($stamp)"
    fi
    git add -A
    if [ "${#clobbered[@]}" -gt 0 ]; then git add -f -- "${clobbered[@]}"; fi
    if ! git diff --cached --quiet; then
      backup_commit "DevMoter: 未コミットの変更を退避 ($stamp)"
    fi
    echo "退避しました: ブランチ $backup"
  elif ! git symbolic-ref --quiet HEAD >/dev/null; then
    backup="devmoter-backup/$stamp"
    git branch "$backup" HEAD
    echo "ブランチのないコミットを退避しました: $backup"
  else
    echo "未コミットの変更はありません"
  fi

  say "2/5 最新の $branch に移動"
  if git show-ref --verify --quiet "refs/heads/$branch" &&
     ! git merge-base --is-ancestor "refs/heads/$branch" "$target"; then
    git branch "devmoter-backup/$stamp-$branch" "refs/heads/$branch"
    echo "手元の $branch だけにあるコミットを退避しました: devmoter-backup/$stamp-$branch"
  fi
  git switch --quiet -C "$branch" "$target"
  git branch --quiet --set-upstream-to="$remote/$branch" "$branch"
  echo "$branch: $(git log -1 --format='%h %s')"

  say "3/5 依存パッケージ"
  local lock_hash lock_stamp="node_modules/.devmoter-lock-sha256"
  lock_hash="$(sha256sum package-lock.json | cut -d ' ' -f 1)"
  if [ -d node_modules ] && [ -f "$lock_stamp" ] && [ "$(cat "$lock_stamp")" = "$lock_hash" ]; then
    echo "変更なし"
  else
    npm ci
    printf '%s\n' "$lock_hash" > "$lock_stamp"
  fi

  say "4/5 再ビルド"
  rm -f dist/.devmoter-source-fingerprint
  bash scripts/build-if-needed.sh

  say "5/5 再起動"
  if ! command -v systemctl >/dev/null 2>&1; then
    fail "systemctl がありません。手動で起動してください: bash scripts/start-pocket.sh"
  fi
  if ! systemctl --user cat "$unit" >/dev/null 2>&1; then
    bash scripts/install-systemd-user.sh
  fi
  local workdir
  workdir="$(systemctl --user show -p WorkingDirectory --value "$unit" 2>/dev/null || true)"
  if [ -n "$workdir" ] && [ "$(cd "$workdir" 2>/dev/null && pwd -P)" != "$(pwd -P)" ]; then
    local unit_file="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user/$unit"
    fail "$unit は別のフォルダ ($workdir) の DevMoter を起動する設定なので、再起動しませんでした。このフォルダに切り替えるには: mv \"$unit_file\" \"$unit_file.$stamp.bak\" && bash \"$repo/scripts/install-systemd-user.sh\""
  fi
  local host port
  host="$(service_env "$unit" POCKET_HOST)"
  port="$(service_env "$unit" POCKET_PORT)"
  host="${host:-127.0.0.1}"
  port="${port:-8787}"
  if [ "$host" = "::1" ]; then host="[::1]"; fi
  local url="http://$host:$port/"
  echo "DevMoter のターミナルから実行した場合、ここで接続が切れます。少し待ってから $url を開き直してください。"
  # Stop a copy started by scripts/start-pocket.sh (it would hold the port)
  # and queue the restart in a new session: if this runs inside a DevMoter
  # terminal, closing that terminal must not cancel the restart.
  local state_dir="${XDG_CONFIG_HOME:-$HOME/.config}/opencode-pocket"
  local restart_log
  restart_log="$(git rev-parse --absolute-git-dir)/devmoter-up-restart.log"
  local runner=()
  if command -v setsid >/dev/null 2>&1; then runner=(setsid -w); fi
  if ! "${runner[@]}" bash -c "$RESTART_HELPER" devmoter-restart "$unit" \
       "$state_dir/pocket.pid" "$state_dir/opencode.pid" </dev/null >"$restart_log" 2>&1; then
    cat "$restart_log" >&2
    fail "再起動を依頼できませんでした。"
  fi
  cat "$restart_log"

  local ready=0 code
  for _ in $(seq 1 "${DEVMOTER_UP_WAIT_SECONDS:-120}"); do
    sleep 1
    if systemctl --user is-failed --quiet "$unit"; then break; fi
    code="$(curl -s -o /dev/null --max-time 2 -w '%{http_code}' "${url}api/health" 2>/dev/null || true)"
    if [ -n "$code" ] && [ "$code" != "000" ] && [ "${code:0:1}" != "5" ]; then
      ready=1
      break
    fi
  done
  if [ "$ready" -ne 1 ]; then
    fail "起動を確認できませんでした。ログ: journalctl --user -u $unit -n 100 --no-pager"
  fi

  if [ -f scripts/install-command.sh ]; then
    bash scripts/install-command.sh >/dev/null 2>&1 || true
  fi
  trap - ERR
  printf '\n完了: %s で開けます\n' "$url"
  if [ -n "$backup" ]; then
    echo "退避した変更: git switch $backup で戻せます"
  fi
}

main "$@"
exit $?
