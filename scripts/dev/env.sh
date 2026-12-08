#!/usr/bin/env bash
# Arbor containerized toolchain wrapper.
#
# For Linux hosts that do not install Node 24 natively (for example hosts with
# an older system glibc), this wrapper runs toolchain commands inside the pinned
# image `arbor-node24:24.21.0` (Node 24.21.0 + pnpm 12.4.2), bind-mounting the
# repository and a host pnpm store so nothing is persisted in the container.
#
# Usage:
#   source scripts/dev/env.sh
#   arbor pnpm install
#   arbor pnpm check
#   arbor-shell        # interactive shell inside the container

ARBOR_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
ARBOR_IMAGE="${ARBOR_IMAGE:-arbor-node24:24.21.0}"
ARBOR_PNPM_STORE="${ARBOR_PNPM_STORE:-${XDG_DATA_HOME:-$HOME/.local/share}/pnpm/store}"

mkdir -p "$ARBOR_PNPM_STORE"

arbor() {
  local capability_env_args=()
  local capability_env_key
  for capability_env_key in \
    ARBOR_CAPABILITY_PROVIDER_URL \
    ARBOR_CAPABILITY_MODEL \
    ARBOR_CAPABILITY_SERVER_BUILD_ID \
    ARBOR_CAPABILITY_AUTH \
    ARBOR_CAPABILITY_API_KEY \
    ARBOR_CAPABILITY_EVIDENCE_DIR; do
    if [[ -v "$capability_env_key" ]]; then
      capability_env_args+=(-e "$capability_env_key")
    fi
  done

  docker run --rm -i \
    --user "$(id -u):$(id -g)" \
    -e HOME=/tmp \
    -e npm_config_store_dir="$ARBOR_PNPM_STORE" \
    "${capability_env_args[@]}" \
    -v "$ARBOR_ROOT":"$ARBOR_ROOT" \
    -v "$ARBOR_PNPM_STORE":"$ARBOR_PNPM_STORE" \
    -w "$ARBOR_ROOT" \
    "$ARBOR_IMAGE" "$@"
}

arbor-shell() {
  arbor bash
}

export ARBOR_ROOT ARBOR_IMAGE ARBOR_PNPM_STORE
