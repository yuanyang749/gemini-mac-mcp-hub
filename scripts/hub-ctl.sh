#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"

LABEL="${HUB_LAUNCHD_LABEL:-com.mcp.gemini-mac-mcp-hub}"
PLIST_PATH="$HOME/Library/LaunchAgents/${LABEL}.plist"
NODE_BIN="${HUB_NODE_BIN:-$HOME/.local/bin/node}"
SAFE_PATH="$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"
LOGS_DIR="$ROOT_DIR/logs"
PID_FILE="$LOGS_DIR/hub.pid"
STDOUT_LOG="$LOGS_DIR/stdout.log"
STDERR_LOG="$LOGS_DIR/stderr.log"
PUBLIC_URL_FILE="$ROOT_DIR/current-public-url.txt"
CONFIG_FILE="$ROOT_DIR/config.json"

GUI_DOMAIN="gui/$(id -u)"
SERVICE_TARGET="${GUI_DOMAIN}/${LABEL}"

usage() {
  cat <<'EOF'
Usage: scripts/hub-ctl.sh <command>

Commands:
  start              Start the hub (LaunchAgent if installed, else PID fallback)
  stop               Stop the hub
  restart            Restart the hub
  status             Show launchd state, /health check, cloudflared & caffeinate PIDs
  logs [-f]          Show (or follow with -f) stdout/stderr logs
  url                Print current-public-url.txt (private secret URL)
  install-launchd    Install and bootstrap LaunchAgent for 24/7 auto-start
  uninstall-launchd  Bootout and remove LaunchAgent plist
EOF
}

resolve_node_bin() {
  if [[ -x "$NODE_BIN" ]]; then
    printf '%s' "$NODE_BIN"
  elif command -v node >/dev/null 2>&1; then
    command -v node
  else
    echo "Error: node binary not found (expected $NODE_BIN)" >&2
    exit 1
  fi
}

read_config_value() {
  local key="$1"
  local fallback="$2"
  local node_exe
  node_exe="$(resolve_node_bin)"
  if [[ -f "$CONFIG_FILE" ]]; then
    "$node_exe" -e '
      const fs = require("fs");
      try {
        const cfg = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
        const val = cfg[process.argv[2]];
        process.stdout.write(val !== undefined && val !== null && val !== "" ? String(val) : process.argv[3]);
      } catch {
        process.stdout.write(process.argv[3]);
      }
    ' "$CONFIG_FILE" "$key" "$fallback"
  else
    printf '%s' "$fallback"
  fi
}

is_plist_installed() {
  [[ -f "$PLIST_PATH" ]]
}

is_launchd_loaded() {
  launchctl print "$SERVICE_TARGET" >/dev/null 2>&1
}

stop_pid_fallback() {
  if [[ ! -f "$PID_FILE" ]]; then
    return 0
  fi
  local pid
  pid="$(tr -d '[:space:]' < "$PID_FILE" || true)"
  if [[ -n "$pid" && "$pid" =~ ^[0-9]+$ ]] && kill -0 "$pid" 2>/dev/null; then
    echo "Stopping hub process (pid=$pid)..."
    kill -TERM "$pid" 2>/dev/null || true
    local waited=0
    while kill -0 "$pid" 2>/dev/null && (( waited < 50 )); do
      sleep 0.1
      waited=$((waited + 1))
    done
    if kill -0 "$pid" 2>/dev/null; then
      echo "Process $pid did not exit after 5s; sending SIGKILL..."
      kill -KILL "$pid" 2>/dev/null || true
    fi
  fi
  rm -f "$PID_FILE"
}

start_pid_fallback() {
  mkdir -p "$LOGS_DIR"
  if [[ -f "$PID_FILE" ]]; then
    local existing_pid
    existing_pid="$(tr -d '[:space:]' < "$PID_FILE" || true)"
    if [[ -n "$existing_pid" && "$existing_pid" =~ ^[0-9]+$ ]] && kill -0 "$existing_pid" 2>/dev/null; then
      echo "Hub already running via PID fallback (pid=$existing_pid)."
      return 0
    fi
    rm -f "$PID_FILE"
  fi

  local node_exe
  node_exe="$(resolve_node_bin)"
  PATH="$SAFE_PATH" nohup "$node_exe" "$ROOT_DIR/src/run-all.mjs" >> "$STDOUT_LOG" 2>> "$STDERR_LOG" < /dev/null &
  local new_pid=$!
  printf '%s\n' "$new_pid" > "$PID_FILE"
  sleep 1
  if kill -0 "$new_pid" 2>/dev/null; then
    echo "Started hub via PID fallback (pid=$new_pid)."
  else
    echo "Hub exited prematurely; check $STDERR_LOG" >&2
    rm -f "$PID_FILE"
    return 1
  fi
}

cmd_install_launchd() {
  stop_pid_fallback
  mkdir -p "$HOME/Library/LaunchAgents" "$LOGS_DIR"

  local node_exe
  node_exe="$(resolve_node_bin)"

  cat > "$PLIST_PATH" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${node_exe}</string>
    <string>${ROOT_DIR}/src/run-all.mjs</string>
  </array>
  <key>WorkingDirectory</key>
  <string>${ROOT_DIR}</string>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>${SAFE_PATH}</string>
  </dict>
  <key>StandardOutPath</key>
  <string>${ROOT_DIR}/logs/stdout.log</string>
  <key>StandardErrorPath</key>
  <string>${ROOT_DIR}/logs/stderr.log</string>
</dict>
</plist>
EOF

  plutil -lint "$PLIST_PATH" >/dev/null
  launchctl bootout "$SERVICE_TARGET" 2>/dev/null || true
  launchctl bootstrap "$GUI_DOMAIN" "$PLIST_PATH"
  echo "Installed and bootstrapped LaunchAgent: $PLIST_PATH"
}

cmd_uninstall_launchd() {
  launchctl bootout "$SERVICE_TARGET" 2>/dev/null || true
  rm -f "$PLIST_PATH"
  echo "Uninstalled LaunchAgent: $LABEL"
}

cmd_start() {
  mkdir -p "$LOGS_DIR"
  if is_plist_installed; then
    stop_pid_fallback
    if is_launchd_loaded; then
      launchctl kickstart "$SERVICE_TARGET"
      echo "Kickstarted LaunchAgent: $SERVICE_TARGET"
    else
      launchctl bootstrap "$GUI_DOMAIN" "$PLIST_PATH"
      echo "Bootstrapped LaunchAgent: $SERVICE_TARGET"
    fi
  else
    start_pid_fallback
  fi
}

cmd_stop() {
  if is_plist_installed; then
    launchctl bootout "$SERVICE_TARGET" 2>/dev/null || true
    echo "Stopped LaunchAgent: $SERVICE_TARGET"
  fi
  stop_pid_fallback
}

cmd_restart() {
  mkdir -p "$LOGS_DIR"
  if is_plist_installed; then
    stop_pid_fallback
    if is_launchd_loaded; then
      launchctl kickstart -k "$SERVICE_TARGET"
      echo "Restarted LaunchAgent: $SERVICE_TARGET"
    else
      launchctl bootstrap "$GUI_DOMAIN" "$PLIST_PATH"
      echo "Bootstrapped LaunchAgent: $SERVICE_TARGET"
    fi
  else
    stop_pid_fallback
    start_pid_fallback
  fi
}

cmd_status() {
  local port public_domain node_exe
  node_exe="$(resolve_node_bin)"
  port="$(read_config_value "port" "28790")"
  public_domain="$(read_config_value "publicDomain" "")"

  echo "=== LaunchAgent ==="
  if is_plist_installed; then
    echo "plist: installed ($PLIST_PATH)"
    if is_launchd_loaded; then
      launchctl print "$SERVICE_TARGET" 2>/dev/null | grep -E "^[[:space:]]*(state|pid|last exit code|active count) =" || echo "loaded (details unavailable)"
    else
      echo "state = not loaded"
    fi
  else
    echo "plist: not installed"
    if [[ -f "$PID_FILE" ]]; then
      local pid
      pid="$(tr -d '[:space:]' < "$PID_FILE" || true)"
      if [[ -n "$pid" && "$pid" =~ ^[0-9]+$ ]] && kill -0 "$pid" 2>/dev/null; then
        echo "pid-fallback: running (pid=$pid)"
      else
        echo "pid-fallback: stale pidfile ($pid)"
      fi
    else
      echo "pid-fallback: not running"
    fi
  fi

  echo ""
  echo "=== Local /health (http://127.0.0.1:${port}/health) ==="
  if curl -fsS --max-time 3 "http://127.0.0.1:${port}/health"; then
    echo ""
  else
    echo "unreachable"
  fi

  echo ""
  echo "=== Public /health ==="
  if [[ -n "$public_domain" ]]; then
    echo "url: https://${public_domain}/health"
    if curl -fsS --max-time 5 "https://${public_domain}/health"; then
      echo ""
    else
      echo "unreachable"
    fi
  else
    echo "(publicDomain not configured)"
  fi

  echo ""
  echo "=== Processes ==="
  echo "[hub node processes]"
  pgrep -fl "gemini-mac-mcp-hub/src/(run-all|server)\.mjs" || echo "(none)"
  echo "[cloudflared (hub tunnel)]"
  pgrep -fl "cloudflared.*gemini-mac-mcp-hub/tunnel-config\.yml" || echo "(none)"
  echo "[caffeinate]"
  pgrep -fl "caffeinate.*-is" || echo "(none)"
}

cmd_logs() {
  local follow="${1:-}"
  if [[ "$follow" == "-f" ]]; then
    mkdir -p "$LOGS_DIR"
    touch "$STDOUT_LOG" "$STDERR_LOG"
    exec tail -n 60 -f "$STDOUT_LOG" "$STDERR_LOG"
  fi

  echo "=== stdout ($STDOUT_LOG) ==="
  if [[ -f "$STDOUT_LOG" ]]; then
    tail -n 60 "$STDOUT_LOG"
  else
    echo "(no stdout.log yet)"
  fi

  echo ""
  echo "=== stderr ($STDERR_LOG) ==="
  if [[ -f "$STDERR_LOG" ]]; then
    tail -n 60 "$STDERR_LOG"
  else
    echo "(no stderr.log yet)"
  fi
}

cmd_url() {
  if [[ ! -f "$PUBLIC_URL_FILE" ]]; then
    echo "Error: $PUBLIC_URL_FILE not found. Start the hub once to generate config.json and current-public-url.txt." >&2
    exit 1
  fi
  echo "[WARNING] Keep this MCP URL strictly private — do NOT share or commit it!" >&2
  local require_bearer
  require_bearer="$(read_config_value "requireBearerHeader" "false")"
  if [[ "$require_bearer" == "true" ]]; then
    echo "[NOTE] requireBearerHeader=true in config.json; clients must also send Authorization: Bearer <bearerToken>." >&2
  fi
  cat "$PUBLIC_URL_FILE"
}

SUBCMD="${1:-}"
case "$SUBCMD" in
  start)
    cmd_start
    ;;
  stop)
    cmd_stop
    ;;
  restart)
    cmd_restart
    ;;
  status)
    cmd_status
    ;;
  logs)
    cmd_logs "${2:-}"
    ;;
  url)
    cmd_url
    ;;
  install-launchd)
    cmd_install_launchd
    ;;
  uninstall-launchd)
    cmd_uninstall_launchd
    ;;
  -h|--help|help|"")
    usage
    [[ -n "$SUBCMD" ]] || exit 1
    ;;
  *)
    echo "Unknown command: $SUBCMD" >&2
    usage >&2
    exit 1
    ;;
esac
