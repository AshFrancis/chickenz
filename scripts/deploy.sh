#!/bin/bash
# Deploy to multi-region servers
#
# Usage:
#   ./scripts/deploy.sh                  # full deploy to all regions
#   ./scripts/deploy.sh client           # client-only to all
#   ./scripts/deploy.sh server           # server-only to all regions
#   ./scripts/deploy.sh server eu        # server-only to EU
#   ./scripts/deploy.sh server us        # server-only to US
#   ./scripts/deploy.sh server asia      # server-only to Asia
#   ./scripts/deploy.sh prover <region>  # prover-only rebuild

set -euo pipefail

# ── Server definitions ─────────────────────────────────────────
# US is ash-server1 (OVH, Docker + Traefik), reached over Tailscale only. It builds from the
# pushed main branch (client included), so only server deploys reach it; client-only skips it.
US_SERVER="ubuntu@100.80.126.19"
EU_SERVER="root@89.167.92.60"
ASIA_SERVER="root@5.223.61.107"

declare -A SERVERS=(
  [us]="$US_SERVER"
  [eu]="$EU_SERVER"
  [asia]="$ASIA_SERVER"
)

REMOTE_DIR="/root/chickenz"
SSH_OPTS="-o ConnectTimeout=10 -o ServerAliveInterval=15 -o ServerAliveCountMax=3"
PROJECT_ROOT="$(cd "$(dirname "$0")/.." && pwd)"

GREEN='\033[0;32m'
RED='\033[0;31m'
YELLOW='\033[0;33m'
NC='\033[0m'

log() { echo -e "${GREEN}[deploy]${NC} $1"; }
err() { echo -e "${RED}[deploy]${NC} $1" >&2; }
warn() { echo -e "${YELLOW}[deploy]${NC} $1"; }

MODE="${1:-both}"
REGION="${2:-all}"

# Resolve which servers to target
get_targets() {
  if [ "$REGION" = "all" ]; then
    echo "us eu asia"
  else
    if [ -z "${SERVERS[$REGION]+x}" ]; then
      err "Unknown region: $REGION (valid: us, eu, asia)"
      exit 1
    fi
    echo "$REGION"
  fi
}

deploy_to_server() {
  local region="$1"
  local server="${SERVERS[$region]}"
  log "[$region] Deploying to $server..."

  if [ "$region" = "us" ]; then
    # Rebuilds and restarts the container from GitHub's main: only for server deploys
    if [ "$MODE" != "server" ] && [ "$MODE" != "both" ]; then
      warn "[$region] Skipped: US only deploys pushed main (use 'server us')."
      return
    fi
    if ssh $SSH_OPTS "$server" /opt/ash-server1/scripts/deploy-from-git.sh chickenz; then
      log "[$region] Done."
    else
      err "[$region] Failed (is Tailscale up?). Carrying on with the other regions."
      FAILED="$FAILED $region"
    fi
    return
  fi

  if [ "$MODE" = "server" ] || [ "$MODE" = "both" ]; then
    log "[$region] Git pull..."
    ssh $SSH_OPTS "$server" "cd $REMOTE_DIR && git pull origin main 2>&1 | tail -3 && bun install 2>&1 | tail -3"
  fi

  if [ "$MODE" = "client" ] || [ "$MODE" = "both" ]; then
    log "[$region] Uploading client dist..."
    ssh $SSH_OPTS "$server" "mkdir -p $REMOTE_DIR/services/server/public"
    scp $SSH_OPTS -r "$PROJECT_ROOT/services/server/public/"* "$server:$REMOTE_DIR/services/server/public/"
  fi

  if [ "$MODE" = "server" ] || [ "$MODE" = "both" ]; then
    log "[$region] Uploading WASM pkg..."
    ssh $SSH_OPTS "$server" "mkdir -p $REMOTE_DIR/services/prover/wasm/pkg"
    scp $SSH_OPTS "$PROJECT_ROOT/services/prover/wasm/pkg/chickenz_wasm_bg.wasm" "$server:$REMOTE_DIR/services/prover/wasm/pkg/"
    scp $SSH_OPTS "$PROJECT_ROOT/services/prover/wasm/pkg/chickenz_wasm.js" "$server:$REMOTE_DIR/services/prover/wasm/pkg/"
    scp $SSH_OPTS "$PROJECT_ROOT/services/prover/wasm/pkg/chickenz_wasm.d.ts" "$server:$REMOTE_DIR/services/prover/wasm/pkg/"
  fi

  if [ "$MODE" = "server" ] || [ "$MODE" = "both" ] || [ "$MODE" = "prover" ]; then
    log "[$region] Building prover binary..."
    ssh $SSH_OPTS "$server" "source ~/.cargo/env && cd $REMOTE_DIR/services/prover && cargo build -p chickenz-host --release --features boundless 2>&1 | tail -5"
  fi

  if [ "$MODE" = "server" ] || [ "$MODE" = "both" ]; then
    log "[$region] Restarting chickenz systemd unit..."
    # systemctl targets the unit's MainPID — does not affect other bun processes
    # on shared hosts. Never use pkill -f 'bun.*' here.
    ssh $SSH_OPTS "$server" "systemctl restart chickenz && sleep 2 && systemctl is-active chickenz && tail -5 /var/log/chickenz/server.log"
  fi

  log "[$region] Done."
}

# --- Build client locally (servers can't — no pnpm/npx) ---

if [ "$MODE" = "client" ] || [ "$MODE" = "both" ]; then
  log "Building client locally..."
  "$PROJECT_ROOT/apps/client/node_modules/.bin/vite" build "$PROJECT_ROOT/apps/client" 2>&1 | tail -3
fi

# --- Deploy to target servers ---

FAILED=""
TARGETS=$(get_targets)
for target in $TARGETS; do
  deploy_to_server "$target"
done

if [ -n "$FAILED" ]; then
  err "Deploy failed for:$FAILED"
  exit 1
fi
log "Deploy complete! Regions: $TARGETS"
