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

  say "1/5 未コミットの変更を退避"
  if [ -n "$(git status --porcelain)" ]; then
    backup="devmoter-backup/$stamp"
    git switch --quiet -c "$backup"
    git add -A
    backup_commit "DevMoter: 未コミットの変更を退避 ($stamp)"
    echo "退避しました: ブランチ $backup"
  elif ! git symbolic-ref --quiet HEAD >/dev/null; then
    backup="devmoter-backup/$stamp"
    git branch "$backup" HEAD
    echo "ブランチのないコミットを退避しました: $backup"
  else
    echo "未コミットの変更はありません"
  fi

  say "2/5 最新の $branch に移動"
  git fetch --quiet --prune "$remote" "$branch"
  local target
  target="$(git rev-parse "refs/remotes/$remote/$branch")"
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
  local host port
  host="$(service_env "$unit" POCKET_HOST)"
  port="$(service_env "$unit" POCKET_PORT)"
  host="${host:-127.0.0.1}"
  port="${port:-8787}"
  if [ "$host" = "::1" ]; then host="[::1]"; fi
  local url="http://$host:$port/"
  echo "DevMoter のターミナルから実行した場合、ここで接続が切れます。少し待ってから $url を開き直してください。"
  systemctl --user enable --quiet "$unit" 2>/dev/null || true
  systemctl --user restart --no-block "$unit"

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
