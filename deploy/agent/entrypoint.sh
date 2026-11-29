#!/bin/sh
set -eu
umask 077

CONFIG_FILE="${RCM_AGENT_CONFIG:-/state/agent.json}"
WORKSPACE_DIR="${RCM_WORKSPACE:-/workspace}"

if [ ! -d "$WORKSPACE_DIR" ]; then
  printf '%s\n' "Workspace directory not found: $WORKSPACE_DIR. Mount a host folder to /workspace." >&2
  exit 1
fi

if [ ! -f "$CONFIG_FILE" ] && [ -z "${RCM_GATEWAY:-}" ]; then
  case " $* " in
    *" --help "*|*" -h "*|*" --report "*|*" --logout "*) ;;
    *)
      printf '%s\n' "First run requires RCM_GATEWAY (e.g. https://mcp.example.com). Set it in deploy/agent/.env and restart." >&2
      exit 1
      ;;
  esac
fi

exec node /app/dist/remote-cli.js remote \
  --no-browser \
  --disable-no-sleep \
  --config "$CONFIG_FILE" \
  --workspace "$WORKSPACE_DIR" \
  "$@"
