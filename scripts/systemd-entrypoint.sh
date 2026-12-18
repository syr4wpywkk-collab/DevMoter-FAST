#!/usr/bin/env bash
set -Eeuo pipefail
umask 077

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
OC_PORT="${OPENCODE_PORT:-49374}"
POCKET_PORT="${POCKET_PORT:-8787}"
POCKET_HOST="${POCKET_HOST:-127.0.0.1}"
STATE_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/opencode-pocket"
OC_SECRET_FILE="$STATE_DIR/opencode-server-password"
AUTH_SECRET_FILE="$STATE_DIR/devmoter-auth-password"

# systemd --user does not necessarily inherit the interactive shell PATH.
# Keep this list conservative and user-local so common OpenCode/Codex installs
# remain discoverable after login, reboot, or service restart.
export PATH="${PATH:-/usr/local/bin:/usr/bin:/bin}:$HOME/.local/bin:$HOME/.opencode/bin:$HOME/.bun/bin:$HOME/.npm-global/bin:$HOME/bin"

resolve_binary() {
  local env_name="$1"
  local command_name="$2"
  local configured
  configured="$(printenv "$env_name" 2>/dev/null || true)"

  if [ -n "$configured" ]; then
    if [ ! -x "$configured" ]; then
      echo "$env_name points to a non-executable path: $configured" >&2
      return 1
    fi
    printf '%s\n' "$configured"
    return 0
  fi

  command -v "$command_name" 2>/dev/null || true
}

OPENCODE_BIN_RESOLVED="$(resolve_binary OPENCODE_BIN opencode)"
if [ -z "$OPENCODE_BIN_RESOLVED" ]; then
  echo "OpenCode executable not found." >&2
  echo "Checked PATH: $PATH" >&2
  echo "Set OPENCODE_BIN=/absolute/path/to/opencode if it is installed elsewhere." >&2
  exit 1
fi

CODEX_BIN_RESOLVED="$(resolve_binary CODEX_BIN codex)"
if [ -z "$CODEX_BIN_RESOLVED" ]; then
  echo "Codex executable not found." >&2
  echo "Checked PATH: $PATH" >&2
  echo "Set CODEX_BIN=/absolute/path/to/codex if it is installed elsewhere." >&2
  exit 1
fi

# The secret files below are created by shell redirection, which uses the
# caller's umask (typically 022 -> mode 644) until the chmod after creation
# runs. Restrict the umask first so the credentials are owner-only from the
# moment they exist; restore it once both secrets are in place.
PREV_UMASK="$(umask)"
umask 077

mkdir -p "$STATE_DIR"
chmod 700 "$STATE_DIR"

ensure_secret() {
  local file="$1"
  if [ ! -s "$file" ]; then
    python3 - <<'PY' >"$file"
import secrets
print(secrets.token_urlsafe(32))
PY
  fi
  # Re-apply on every start, not only at creation: a file left over from
  # before this hardening (e.g. created at 644 by an interrupted bootstrap)
  # must not keep its weaker mode just because it already exists.
  chmod 600 "$file"
}

ensure_secret "$OC_SECRET_FILE"
OC_PASS="$(cat "$OC_SECRET_FILE")"

AUTH_USER="${DEVMOTER_AUTH_USERNAME:-devmoter}"
if [ -n "${DEVMOTER_AUTH_PASSWORD:-}" ]; then
  AUTH_PASS="$DEVMOTER_AUTH_PASSWORD"
else
  ensure_secret "$AUTH_SECRET_FILE"
  AUTH_PASS="$(cat "$AUTH_SECRET_FILE")"
fi

umask "$PREV_UMASK"

if [ "${#AUTH_PASS}" -lt 16 ]; then
  echo "DEVMOTER_AUTH_PASSWORD must be at least 16 characters" >&2
  exit 1
fi

OC_DIR="${OPENCODE_DIRECTORY:-$REPO}"
cd "$REPO"

# Build missing/stale assets once; ordinary service restarts skip the build.
bash scripts/build-if-needed.sh

# A single readiness request that never answers must not stall startup: each
# curl is capped, and each readiness phase has a wall-clock deadline.
READY_REQUEST_TIMEOUT="${DEVMOTER_READY_REQUEST_TIMEOUT:-5}"
READY_TIMEOUT="${DEVMOTER_READY_TIMEOUT:-120}"
# DevMoter's /api/health and provider list wait on backend checks (Codex
# initialize, `devin auth status`) that can legitimately take ~10s.
HEALTH_REQUEST_TIMEOUT="${DEVMOTER_HEALTH_REQUEST_TIMEOUT:-30}"
for value in "$READY_REQUEST_TIMEOUT" "$READY_TIMEOUT" "$HEALTH_REQUEST_TIMEOUT"; do
  if ! [[ "$value" =~ ^[1-9][0-9]*$ ]]; then
    echo "DEVMOTER_READY_REQUEST_TIMEOUT, DEVMOTER_READY_TIMEOUT and DEVMOTER_HEALTH_REQUEST_TIMEOUT must be positive whole seconds" >&2
    exit 1
  fi
done

is_low_memory_mode() {
  local raw="${DEVMOTER_CLI_LOW_MEMORY:-}"
  if [ -n "$raw" ]; then
    case "${raw,,}" in
      1|true|yes|on|enabled|low-memory|on-demand) return 0 ;;
      *) return 1 ;;
    esac
  fi
  local cfg="$STATE_DIR/cli-runtime-mode.json"
  if [ -f "$cfg" ]; then
    python3 - "$cfg" <<'PY' 2>/dev/null && return 0 || return 1
import json, sys
data = json.load(open(sys.argv[1], encoding="utf-8"))
enabled = data.get("enabled")
mode = str(data.get("mode") or "").lower()
raise SystemExit(0 if (enabled is True or mode in ("on-demand", "low-memory")) else 1)
PY
  fi
  return 1
}

OC_PID=""
POCKET_PID=""

cleanup() {
  if [ -n "$POCKET_PID" ]; then kill "$POCKET_PID" 2>/dev/null || true; fi
  if [ -n "$OC_PID" ]; then kill "$OC_PID" 2>/dev/null || true; fi
}
trap cleanup EXIT INT TERM

# Same readiness contract on OpenCode 1.x and 2.x: a version on the server's own
# version endpoint (2.x: /api/info, 1.x: /global/health), /api/location, and at
# least one enabled model on /api/model. /api/provider may be empty on 2.x.
curl_escape_into() {
  local target="$1"
  local value="$2"
  value="${value//\\/\\\\}"
  value="${value//\"/\\\"}"
  value="${value//$'\t'/\\t}"
  value="${value//$'\n'/\\n}"
  value="${value//$'\r'/\\r}"
  value="${value//$'\v'/\\v}"
  printf -v "$target" '%s' "$value"
}

curl_auth_get() {
  local user pass
  curl_escape_into user "$1"
  curl_escape_into pass "$2"
  shift 2
  printf 'user = "%s:%s"\n' "$user" "$pass" | curl -fsS -K - --max-time "${CURL_MAX_TIME:-$READY_REQUEST_TIMEOUT}" "$@"
}

oc_get() {
  curl_auth_get "opencode" "$OC_PASS" -H "x-opencode-directory: $OC_DIR" \
    "http://127.0.0.1:$OC_PORT$1" 2>/dev/null || true
}

runtime_ready() {
  INFO_RAW="$(oc_get /api/info)" HEALTH_RAW="$(oc_get /global/health)" \
  LOCATION_RAW="$(oc_get /api/location)" MODELS_RAW="$(oc_get /api/model)" \
  python3 - <<'PY' >/dev/null 2>&1
import json, os

def parse(name):
    try:
        return json.loads(os.environ.get(name) or "")
    except ValueError:
        return None

versions = [parse(name) for name in ("INFO_RAW", "HEALTH_RAW")]
if not any(isinstance(p, dict) and isinstance(p.get("version"), str) for p in versions):
    raise SystemExit(1)
location = parse("LOCATION_RAW")
if not isinstance(location, dict) or not location.get("directory"):
    raise SystemExit(1)
models = parse("MODELS_RAW")
m = models.get("data") if isinstance(models, dict) else models
if not isinstance(m, list) or not m:
    raise SystemExit(1)
PY
}

if is_low_memory_mode; then
  echo "CLI low-memory mode enabled: OpenCode, Codex, and Devin will start on demand"
else
  echo "Starting OpenCode: $OPENCODE_BIN_RESOLVED"
  env \
    OPENCODE_SERVER_USERNAME=opencode \
    OPENCODE_SERVER_PASSWORD="$OC_PASS" \
    "$OPENCODE_BIN_RESOLVED" serve --hostname 127.0.0.1 --port "$OC_PORT" &
  OC_PID=$!

  READY=0
  DEADLINE=$((SECONDS + READY_TIMEOUT))
  for _ in $(seq 1 120); do
    if [ "$SECONDS" -ge "$DEADLINE" ]; then break; fi
    if ! kill -0 "$OC_PID" 2>/dev/null; then
      echo "OpenCode exited before its runtime became ready" >&2
      break
    fi
    if runtime_ready; then
      READY=1
      break
    fi
    sleep .25
  done

  if [ "$READY" -ne 1 ]; then
    echo "OpenCode failed to become ready (version endpoint, /api/location or /api/model warmup incomplete)" >&2
    exit 1
  fi

  echo "OpenCode runtime ready"
fi

env \
  OPENCODE_URL="http://127.0.0.1:$OC_PORT" \
  OPENCODE_BIN="$OPENCODE_BIN_RESOLVED" \
  OPENCODE_SERVER_USERNAME=opencode \
  OPENCODE_SERVER_PASSWORD="$OC_PASS" \
  OPENCODE_DIRECTORY="$OC_DIR" \
  DEVMOTER_AUTH_USERNAME="$AUTH_USER" \
  DEVMOTER_AUTH_PASSWORD="$AUTH_PASS" \
  DEVMOTER_CLI_LOW_MEMORY="${DEVMOTER_CLI_LOW_MEMORY:-}" \
  DEVMOTER_CLI_IDLE_TIMEOUT_MS="${DEVMOTER_CLI_IDLE_TIMEOUT_MS:-}" \
  POCKET_HOST="$POCKET_HOST" \
  POCKET_PORT="$POCKET_PORT" \
  CODEX_BIN="$CODEX_BIN_RESOLVED" \
  CODEX_CWD="${CODEX_CWD:-$HOME}" \
  node server.mjs &
POCKET_PID=$!

HEALTH_HOST="$POCKET_HOST"
if [ "$HEALTH_HOST" = "::1" ]; then HEALTH_HOST="[::1]"; fi
READY=0
DEADLINE=$((SECONDS + READY_TIMEOUT))
for _ in $(seq 1 120); do
  if [ "$SECONDS" -ge "$DEADLINE" ]; then break; fi
  RESULT="$(CURL_MAX_TIME="$HEALTH_REQUEST_TIMEOUT" curl_auth_get "$AUTH_USER" "$AUTH_PASS" \
    "http://$HEALTH_HOST:$POCKET_PORT/api/health" 2>/dev/null || true)"

  if [ -n "$RESULT" ] && echo "$RESULT" | python3 -c '
import json, sys
data = json.load(sys.stdin)
assert data["backends"]["opencode"]["online"] is True
assert data["backends"]["codex"]["online"] is True
' 2>/dev/null; then
    READY=1
    break
  fi

  if ! kill -0 "$POCKET_PID" 2>/dev/null; then
    echo "DevMoter exited before health checks passed" >&2
    break
  fi
  sleep .25
done

if [ "$READY" -ne 1 ]; then
  echo "DevMoter failed to become ready with both OpenCode and Codex online" >&2
  exit 1
fi

echo "DevMoter FAST user service ready on $POCKET_HOST:$POCKET_PORT"
wait "$POCKET_PID"
