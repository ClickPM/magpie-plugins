#!/usr/bin/env bash
# Generic idempotent bootstrap for Magpie + magpie-fleet + magpie-tools using
# host binaries and systemd --user services (Linux).
# Never prints secret values to stdout or stderr.
set -euo pipefail

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd -- "$SCRIPT_DIR/.." && pwd)"

SERVER_HOME="${MAGPIE_SERVER_HOME:-$HOME/.magpie-plugins}"
PUBLIC_HOST="${MAGPIE_PUBLIC_HOST:-127.0.0.1}"
MAGPIE_PORT="${MAGPIE_PORT:-3425}"
MAGPIE_WEB_PORT="${MAGPIE_WEB_PORT:-3430}"
FLEET_PORT="${FLEET_PORT:-3431}"
TOOLS_PORT="${TOOLS_PORT:-3432}"
MAGPIE_NAME="${MAGPIE_NAME:-magpie-hub}"
MAGPIE_BIN="${MAGPIE_BIN:-$HOME/.local/bin/magpie}"
BUN_BIN="${BUN_BIN:-$(command -v bun || echo /usr/bin/bun)}"

MAGPIE_CONFIG_DIR="$SERVER_HOME/magpie-config"
FLEET_DATA_DIR="$SERVER_HOME/fleet"
ADMIN_KEY_FILE="$SERVER_HOME/magpie-admin-key"
MODEL_KEYS_FILE="$SERVER_HOME/model-keys.json"
ADMIN_SOCK="$FLEET_DATA_DIR/admin.sock"
TOOLS_DATA_DIR="$SERVER_HOME/tools"
TOOLS_TOKEN_FILE="$SERVER_HOME/tools-mcp-token"
SYSTEMD_USER_DIR="$HOME/.config/systemd/user"

log() {
  printf '[bootstrap] %s\n' "$*"
}

die() {
  printf '[bootstrap] ERROR: %s\n' "$*" >&2
  exit 1
}

magpie_cli() {
  env \
    XDG_CONFIG_HOME="$MAGPIE_CONFIG_DIR" \
    XDG_CACHE_HOME="$MAGPIE_CONFIG_DIR/cache" \
    XDG_DATA_HOME="$MAGPIE_CONFIG_DIR/data" \
    XDG_STATE_HOME="$MAGPIE_CONFIG_DIR/state" \
    MAGPIE_ADDR="0.0.0.0:${MAGPIE_PORT}" \
    MAGPIE_PUBLIC_URL="http://${PUBLIC_HOST}:${MAGPIE_PORT}" \
    MAGPIE_NAME="$MAGPIE_NAME" \
    DO_NOT_TRACK="1" \
    "$MAGPIE_BIN" "$@"
}

# 1. Verify required env files exist (never print their contents).
[[ -f "$SERVER_HOME/web.env" ]] || die "Missing $SERVER_HOME/web.env (see deploy/env.example)"
[[ -f "$SERVER_HOME/mcp.env" ]] || touch "$SERVER_HOME/mcp.env" && chmod 600 "$SERVER_HOME/mcp.env"
[[ -x "$BUN_BIN" ]] || die "bun binary not found at $BUN_BIN (install bun or set BUN_BIN)"

# 2. Ensure host directories and secret placeholder files exist.
mkdir -p \
  "$SERVER_HOME" \
  "$MAGPIE_CONFIG_DIR/magpie" \
  "$MAGPIE_CONFIG_DIR/cache" \
  "$MAGPIE_CONFIG_DIR/data" \
  "$MAGPIE_CONFIG_DIR/state" \
  "$FLEET_DATA_DIR" \
  "$TOOLS_DATA_DIR/bin" \
  "$TOOLS_DATA_DIR/home" \
  "$TOOLS_DATA_DIR/files" \
  "$SERVER_HOME/skills.d"
chmod 700 "$SERVER_HOME" "$FLEET_DATA_DIR" "$TOOLS_DATA_DIR" "$TOOLS_DATA_DIR/home" "$TOOLS_DATA_DIR/files"

ensure_secret_file() {
  local f="$1"
  if [[ -d "$f" ]]; then
    die "$f is a directory; remove it and re-run"
  fi
  if [[ ! -f "$f" ]]; then
    install -m 600 /dev/null "$f"
  else
    chmod 600 "$f"
  fi
}

ensure_secret_file "$ADMIN_KEY_FILE"
ensure_secret_file "$MODEL_KEYS_FILE"
ensure_secret_file "$TOOLS_TOKEN_FILE"

if [[ ! -s "$TOOLS_TOKEN_FILE" ]]; then
  log "Generating magpie-tools MCP token (32-byte random hex)"
  umask 077
  openssl rand -hex 32 > "$TOOLS_TOKEN_FILE"
  chmod 600 "$TOOLS_TOKEN_FILE"
fi

# Sync token into mcp.env as TOOLS_MCP_TOKEN without printing it.
node -e '
  const fs = require("fs");
  const envFile = process.argv[1];
  const token = fs.readFileSync(process.argv[2], "utf8").trim();
  if (!token) { console.error("empty tools token"); process.exit(1); }
  let lines = [];
  try { lines = fs.readFileSync(envFile, "utf8").split("\n"); } catch {}
  const keyLine = "TOOLS_MCP_TOKEN=" + token;
  const idx = lines.findIndex(l => l.startsWith("TOOLS_MCP_TOKEN="));
  let changed = false;
  if (idx >= 0) {
    if (lines[idx] !== keyLine) { lines[idx] = keyLine; changed = true; }
  } else {
    while (lines.length && lines[lines.length - 1] === "") lines.pop();
    lines.push(keyLine);
    changed = true;
  }
  if (changed) {
    const tmp = envFile + ".tools.tmp";
    fs.writeFileSync(tmp, lines.join("\n") + "\n", { mode: 0o600 });
    fs.renameSync(tmp, envFile);
  }
' "$SERVER_HOME/mcp.env" "$TOOLS_TOKEN_FILE"
chmod 600 "$SERVER_HOME/mcp.env" 2>/dev/null || true

# 3. Install native magpie binary if missing.
if [[ ! -x "$MAGPIE_BIN" ]]; then
  log "Installing native magpie binary into ~/.local/bin"
  curl -fsSL https://usemagpie.ai/install.sh | sh -s -- --tui
  [[ -x "$MAGPIE_BIN" ]] || die "magpie installer finished but $MAGPIE_BIN is missing"
fi

# 4. Write systemd --user units idempotently.
mkdir -p "$SYSTEMD_USER_DIR"

cat > "$SYSTEMD_USER_DIR/magpie.service" <<EOF
[Unit]
Description=Magpie MCP Hub
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
ExecStart=$MAGPIE_BIN serve --web=0.0.0.0:${MAGPIE_WEB_PORT}
Environment="PATH=$HOME/.local/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"
Environment="MAGPIE_ADDR=0.0.0.0:${MAGPIE_PORT}"
Environment="MAGPIE_PUBLIC_URL=http://${PUBLIC_HOST}:${MAGPIE_PORT}"
Environment="MAGPIE_NAME=${MAGPIE_NAME}"
Environment="DO_NOT_TRACK=1"
Environment="XDG_CONFIG_HOME=$MAGPIE_CONFIG_DIR"
Environment="XDG_CACHE_HOME=$MAGPIE_CONFIG_DIR/cache"
Environment="XDG_DATA_HOME=$MAGPIE_CONFIG_DIR/data"
Environment="XDG_STATE_HOME=$MAGPIE_CONFIG_DIR/state"
EnvironmentFile=$SERVER_HOME/web.env
EnvironmentFile=$SERVER_HOME/mcp.env
Restart=on-failure
RestartSec=3

[Install]
WantedBy=default.target
EOF

cat > "$SYSTEMD_USER_DIR/magpie-fleet.service" <<EOF
[Unit]
Description=magpie-fleet device sync sidecar
After=network-online.target magpie.service
Wants=magpie.service

[Service]
Type=simple
ExecStart=$BUN_BIN run $REPO_ROOT/services/fleet/src/index.ts
Environment="FLEET_PORT=${FLEET_PORT}"
Environment="FLEET_DB=$FLEET_DATA_DIR/fleet.db"
Environment="FLEET_ADMIN_SOCK=$FLEET_DATA_DIR/admin.sock"
Environment="FLEET_PAGE_DIR=$REPO_ROOT/plugins/magpie-fleet-page/page"
Environment="FLEET_PUBLIC_URL=http://${PUBLIC_HOST}:${FLEET_PORT}"
Environment="MAGPIE_LOCAL_URL=http://127.0.0.1:${MAGPIE_PORT}"
Environment="MAGPIE_PUBLIC_URL=http://${PUBLIC_HOST}:${MAGPIE_PORT}"
Environment="MAGPIE_ADMIN_KEY_FILE=$ADMIN_KEY_FILE"
Environment="MODEL_KEYS_FILE=$MODEL_KEYS_FILE"
Restart=on-failure
RestartSec=3

[Install]
WantedBy=default.target
EOF

cat > "$SYSTEMD_USER_DIR/magpie-tools.service" <<EOF
[Unit]
Description=magpie-tools MCP toolbox sidecar
After=network-online.target magpie.service
Wants=magpie.service

[Service]
Type=simple
ExecStart=$BUN_BIN run $REPO_ROOT/services/tools/src/index.ts
Environment="HOME=$TOOLS_DATA_DIR/home"
Environment="TOOLS_PORT=${TOOLS_PORT}"
Environment="TOOLS_DATA_DIR=$TOOLS_DATA_DIR"
Environment="TOOLS_PAGE_DIR=$REPO_ROOT/plugins/magpie-tools-page/page"
Environment="TOOLS_PUBLIC_URL=http://${PUBLIC_HOST}:${TOOLS_PORT}"
Environment="MAGPIE_LOCAL_URL=http://127.0.0.1:${MAGPIE_PORT}"
Environment="MODEL_KEYS_FILE=$MODEL_KEYS_FILE"
Environment="TOOLS_MCP_TOKEN_FILE=$TOOLS_TOKEN_FILE"
Environment="SKILLS_DIR=$SERVER_HOME/skills"
Environment="PATH=$TOOLS_DATA_DIR/bin:$HOME/.local/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"
Restart=on-failure
RestartSec=3

[Install]
WantedBy=default.target
EOF

log "Reloading systemd user units and starting magpie"
systemctl --user daemon-reload
systemctl --user enable --now magpie.service >/dev/null 2>&1 || systemctl --user start magpie.service

log "Waiting for magpie healthcheck"
magpie_ok=0
for _ in $(seq 1 40); do
  if magpie_cli healthcheck >/dev/null 2>&1; then
    magpie_ok=1
    break
  fi
  sleep 1
done
[[ "$magpie_ok" -eq 1 ]] || die "magpie failed healthcheck"

# 5. Register the 4 magpie-tools MCP servers in Magpie Library.
ensure_http_mcp() {
  local name="$1"
  local url="$2"
  shift 2
  if ! magpie_cli library mcp show "$name" >/dev/null 2>&1; then
    log "Adding HTTP MCP server: $name"
    magpie_cli library mcp add "$name" "$url" "$@" >/dev/null
  else
    local cur_url
    cur_url="$(magpie_cli library mcp show "$name" | node -e 'const d = JSON.parse(require("fs").readFileSync(0,"utf8")); process.stdout.write(d.url || "");')"
    if [[ "$cur_url" != "$url" ]]; then
      magpie_cli library mcp rm "$name" >/dev/null
      magpie_cli library mcp add "$name" "$url" "$@" >/dev/null
    else
      magpie_cli library mcp set "$name" "$@" >/dev/null
    fi
  fi
}

ensure_http_mcp "web-search" \
  "http://127.0.0.1:${TOOLS_PORT}/mcp/search" \
  'header=Authorization=Bearer ${TOOLS_MCP_TOKEN}' \
  'call-timeout=300'

ensure_http_mcp "image-gen" \
  "http://127.0.0.1:${TOOLS_PORT}/mcp/image" \
  'header=Authorization=Bearer ${TOOLS_MCP_TOKEN}' \
  'call-timeout=300'

ensure_http_mcp "gemini-api" \
  "http://127.0.0.1:${TOOLS_PORT}/mcp/gemini-api" \
  'header=Authorization=Bearer ${TOOLS_MCP_TOKEN}' \
  'call-timeout=300'

ensure_http_mcp "skills" \
  "http://127.0.0.1:${TOOLS_PORT}/mcp/skills" \
  'header=Authorization=Bearer ${TOOLS_MCP_TOKEN}' \
  'call-timeout=60'

# 6. Enable MCP Router and disable telemetry.
magpie_cli library mcp router on >/dev/null
magpie_cli settings set noStats on >/dev/null
magpie_cli settings set noUsageStats on >/dev/null

# 7. Ensure local admin gateway key "magpie-fleet-admin" exists.
verify_admin_key() {
  node -e '
    const http = require("http"), fs = require("fs");
    const key = fs.readFileSync(0, "utf8").trim();
    if (!key) process.exit(1);
    const req = http.request("http://127.0.0.1:" + process.argv[1] + "/v1/magpie/admin/gateway-keys", {
      headers: { Authorization: "Bearer " + key },
      timeout: 5000,
    }, res => {
      res.resume();
      res.on("end", () => process.exit(res.statusCode === 200 ? 0 : 1));
    });
    req.on("error", () => process.exit(1));
    req.on("timeout", () => { req.destroy(); process.exit(1); });
    req.end();
  ' "$MAGPIE_PORT" < "$ADMIN_KEY_FILE"
}

if [[ ! -s "$ADMIN_KEY_FILE" ]] || ! verify_admin_key; then
  key_id="$(node -e '
    const fs = require("fs");
    const p = process.argv[1];
    if (!fs.existsSync(p)) process.exit(0);
    const data = JSON.parse(fs.readFileSync(p, "utf8"));
    const keys = Array.isArray(data) ? data : (data.keys || []);
    const found = keys.find(k => k.name === "magpie-fleet-admin");
    if (found) process.stdout.write(found.id || "");
  ' "$MAGPIE_CONFIG_DIR/magpie/caller-keys.json")"
  if [[ -z "$key_id" ]]; then
    log "Creating gateway key magpie-fleet-admin"
    magpie_cli gateway-key add magpie-fleet-admin >/dev/null
    key_id="$(node -e '
      const fs = require("fs");
      const data = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
      const keys = Array.isArray(data) ? data : (data.keys || []);
      const found = keys.find(k => k.name === "magpie-fleet-admin");
      if (!found) process.exit(1);
      process.stdout.write(found.id);
    ' "$MAGPIE_CONFIG_DIR/magpie/caller-keys.json")"
  fi
  magpie_cli gateway-key admin "$key_id" local >/dev/null
  umask 077
  node -e '
    const fs = require("fs");
    const data = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
    const keys = Array.isArray(data) ? data : (data.keys || []);
    const found = keys.find(k => k.id === process.argv[2]);
    if (!found || !found.secret) process.exit(1);
    process.stdout.write(found.secret);
  ' "$MAGPIE_CONFIG_DIR/magpie/caller-keys.json" "$key_id" > "$ADMIN_KEY_FILE"
  chmod 600 "$ADMIN_KEY_FILE"
  verify_admin_key || die "magpie-fleet-admin key verification failed"
fi

# 8. Register both Web UI page plugins.
ensure_plugin() {
  local name="$1"
  local plugin_path="$2"
  local has
  has="$(magpie_cli plugin list --json 2>/dev/null | node -e '
    const raw = require("fs").readFileSync(0, "utf8").trim();
    if (!raw) process.exit(0);
    try {
      const arr = JSON.parse(raw);
      const list = Array.isArray(arr) ? arr : (arr.plugins || []);
      const hit = list.find(p => (p.name || "") === process.argv[1] || (p.spec || "") === process.argv[2]);
      if (hit) process.stdout.write("1");
    } catch {}
  ' "$name" "$plugin_path")"
  if [[ "$has" != "1" ]]; then
    magpie_cli plugin add "$plugin_path" >/dev/null
  fi
  magpie_cli plugin on "$name" >/dev/null 2>&1 || true
}

ensure_plugin "magpie-fleet-page" "$REPO_ROOT/plugins/magpie-fleet-page"
ensure_plugin "magpie-tools-page" "$REPO_ROOT/plugins/magpie-tools-page"

# 9. Restart all three services and healthcheck.
log "Restarting magpie, magpie-fleet, and magpie-tools services"
systemctl --user enable --now magpie.service magpie-fleet.service magpie-tools.service >/dev/null 2>&1 || true
systemctl --user restart magpie.service magpie-fleet.service magpie-tools.service

for _ in $(seq 1 40); do
  if magpie_cli healthcheck >/dev/null 2>&1; then break; fi
  sleep 1
done
magpie_cli healthcheck >/dev/null 2>&1 || die "magpie failed healthcheck after restart"

for _ in $(seq 1 30); do
  if [[ -S "$ADMIN_SOCK" ]] && curl -fsS --unix-socket "$ADMIN_SOCK" http://localhost/healthz >/dev/null 2>&1; then
    break
  fi
  sleep 1
done
curl -fsS --unix-socket "$ADMIN_SOCK" http://localhost/healthz >/dev/null 2>&1 || die "magpie-fleet failed healthcheck"

for _ in $(seq 1 30); do
  if curl -fsS "http://127.0.0.1:${TOOLS_PORT}/healthz" >/dev/null 2>&1; then
    break
  fi
  sleep 1
done
curl -fsS "http://127.0.0.1:${TOOLS_PORT}/healthz" >/dev/null 2>&1 || die "magpie-tools failed healthcheck"

log "Bootstrap complete."
