#!/usr/bin/env bash
# Host-side admin helper for magpie-fleet.
# Talks to magpie-fleet over its owner-only Unix domain socket (~/.magpie-plugins/fleet/admin.sock).
set -euo pipefail

SERVER_HOME="${MAGPIE_SERVER_HOME:-$HOME/.magpie-plugins}"
ADMIN_SOCK="${FLEET_ADMIN_SOCK:-$SERVER_HOME/fleet/admin.sock}"

usage() {
  cat <<'EOF'
Usage: fleet-admin.sh device <command> [args]

Commands:
  device add <name> [--agents a,b,...]   Create a device token and MCP-only Magpie gateway keys
                                         (default agents: claude,claude-desktop,codex,cursor,pi,dsh,antigravity,devin)
  device list                            List devices and metadata (never prints secrets)
  device revoke <name>                   Revoke a device and delete its Magpie gateway keys
  device bundle <name> [--rotate]        Print ONE JSON line bundle to stdout:
                                         {"fleetUrl":"...","device":"<name>","token":"..."}
                                         Note: only token sha256 hashes are stored on disk, so
                                         bundle ALWAYS rotates the device token.
EOF
}

die() {
  printf 'fleet-admin: %s\n' "$*" >&2
  exit 1
}

require_sock() {
  [[ -S "$ADMIN_SOCK" ]] || die "Admin socket not found at $ADMIN_SOCK (is magpie-fleet running?)"
}

api_call() {
  local method="$1"
  local path="$2"
  local body="${3:-}"
  require_sock
  local resp status
  if [[ -n "$body" ]]; then
    resp="$(curl -sS --unix-socket "$ADMIN_SOCK" -X "$method" \
      -H 'Content-Type: application/json' \
      -d "$body" \
      -w $'\n%{http_code}' \
      "http://localhost${path}")"
  else
    resp="$(curl -sS --unix-socket "$ADMIN_SOCK" -X "$method" \
      -w $'\n%{http_code}' \
      "http://localhost${path}")"
  fi
  status="${resp##*$'\n'}"
  resp="${resp%$'\n'*}"
  if [[ "$status" -lt 200 || "$status" -ge 300 ]]; then
    printf 'fleet-admin: HTTP %s: %s\n' "$status" "$resp" >&2
    exit 1
  fi
  printf '%s\n' "$resp"
}

if [[ $# -lt 1 || "$1" == "-h" || "$1" == "--help" || "$1" == "help" ]]; then
  usage
  exit 0
fi

[[ "$1" == "device" ]] || die "Unknown command '$1' (expected 'device')"
shift
[[ $# -ge 1 ]] || { usage >&2; exit 1; }
sub="$1"
shift

case "$sub" in
  -h|--help|help)
    usage
    ;;
  list)
    api_call GET "/api/admin/devices"
    ;;
  add)
    [[ $# -ge 1 ]] || die "device add requires <name>"
    name="$1"
    shift
    agents_csv=""
    while [[ $# -gt 0 ]]; do
      case "$1" in
        --agents)
          [[ $# -ge 2 ]] || die "--agents requires a comma-separated value"
          agents_csv="$2"
          shift 2
          ;;
        --agents=*)
          agents_csv="${1#--agents=}"
          shift
          ;;
        *)
          die "Unknown option for device add: $1"
          ;;
      esac
    done
    payload="$(node -e '
      const name = process.argv[1];
      const csv = process.argv[2];
      const out = { name };
      if (csv) out.agents = csv.split(",").map(s => s.trim()).filter(Boolean);
      process.stdout.write(JSON.stringify(out));
    ' "$name" "$agents_csv")"
    api_call POST "/api/admin/devices" "$payload"
    ;;
  revoke)
    [[ $# -eq 1 ]] || die "device revoke requires <name>"
    name="$1"
    api_call DELETE "/api/admin/devices/${name}"
    ;;
  bundle)
    [[ $# -ge 1 ]] || die "device bundle requires <name>"
    name="$1"
    shift
    while [[ $# -gt 0 ]]; do
      case "$1" in
        --rotate)
          shift
          ;;
        *)
          die "Unknown option for device bundle: $1"
          ;;
      esac
    done
    api_call POST "/api/admin/devices/${name}/bundle" '{"rotate":true}'
    ;;
  *)
    die "Unknown device subcommand '$sub' (expected add|list|revoke|bundle)"
    ;;
esac
