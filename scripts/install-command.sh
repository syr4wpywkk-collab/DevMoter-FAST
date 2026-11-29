#!/usr/bin/env bash
# Install the `devmoter` command. With no arguments it runs
# scripts/devmoter-up.sh; with arguments it runs the CLI (cli/devmoter.mjs).
# Default: /usr/local/bin when it is writable without sudo, else ~/.local/bin.
# Only --system uses sudo. Refuses to replace a command it did not write.
set -Eeuo pipefail

MODE="auto"
case "${1:-}" in
  "") ;;
  --system) MODE="system" ;;
  --user) MODE="user" ;;
  *) echo "Usage: bash scripts/install-command.sh [--system|--user]" >&2; exit 2 ;;
esac

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"
if [[ ! "$REPO" =~ ^/[A-Za-z0-9_./+-]+$ ]]; then
  echo "Repository path contains characters unsafe for the command wrapper." >&2
  exit 1
fi
MARKER="# Managed by DevMoter FAST (scripts/install-command.sh)"

staged="$(mktemp)"
trap 'rm -f "$staged"' EXIT
cat > "$staged" <<WRAPPER
#!/usr/bin/env bash
$MARKER
set -euo pipefail
REPO="$REPO"
if [ "\$(id -u)" != "\$(stat -c %u "\$REPO")" ]; then
  echo "devmoter runs only as the owner of \$REPO." >&2
  exit 1
fi
if [ "\$#" -eq 0 ]; then
  exec bash "\$REPO/scripts/devmoter-up.sh"
fi
exec node "\$REPO/cli/devmoter.mjs" "\$@"
WRAPPER
chmod 755 "$staged"

check_target() {
  local target="$1"
  if [ -L "$target" ] || { [ -e "$target" ] && ! grep -qxF "$MARKER" "$target"; }; then
    echo "$target already exists and was not installed by DevMoter; leaving it unchanged." >&2
    return 1
  fi
}

install_system() {
  local use_sudo="$1"
  local target="/usr/local/bin/devmoter"
  check_target "$target" || return 1
  if cmp -s "$staged" "$target"; then echo "unchanged: $target"; return 0; fi
  if [ -w /usr/local/bin ]; then
    install -m 755 "$staged" "$target"
  elif [ "$use_sudo" = 1 ] && command -v sudo >/dev/null 2>&1; then
    sudo install -m 755 "$staged" "$target"
  else
    return 1
  fi
  echo "installed: $target"
}

install_user() {
  local dir="$HOME/.local/bin"
  local target="$dir/devmoter"
  check_target "$target" || return 1
  mkdir -p "$dir"
  if cmp -s "$staged" "$target"; then echo "unchanged: $target"; else
    install -m 755 "$staged" "$target"
    echo "installed: $target"
  fi
  case ":$PATH:" in
    *":$dir:"*) ;;
    *) echo "~/.local/bin が PATH にありません。新しいターミナルを開くか、~/.profile に export PATH=\"\$HOME/.local/bin:\$PATH\" を追加してください。" ;;
  esac
}

case "$MODE" in
  system) install_system 1 || { echo "Could not write /usr/local/bin/devmoter (try: sudo bash scripts/install-command.sh --system)." >&2; exit 1; } ;;
  user) install_user ;;
  auto) install_system 0 2>/dev/null || install_user ;;
esac
echo "使い方: devmoter   (退避 → 最新 main → 再ビルド → 再起動)"
