#!/usr/bin/env bash
set -euo pipefail

DEFAULT_REPO="marcas-G/Arbor"
VERSION="${ARBOR_VERSION:-latest}"
REPO="${ARBOR_REPO:-$DEFAULT_REPO}"
BASE_URL="${ARBOR_RELEASE_BASE_URL:-}"
ARCHIVE_PATH=""
SHA256_INPUT=""
INSTALL_DIR="${XDG_DATA_HOME:-$HOME/.local/share}/arbor/app"
BIN_DIR="$HOME/.local/bin"
SKIP_ENV_INSTALL=0
NON_INTERACTIVE=0
NO_MODIFY_PATH=0

WORK_DIR=""
STAGE_DIR=""
BACKUP_DIR=""

cleanup() {
  if [[ -n "$WORK_DIR" && -d "$WORK_DIR" ]]; then
    rm -rf "$WORK_DIR"
  fi
  if [[ -n "$STAGE_DIR" && -e "$STAGE_DIR" ]]; then
    rm -rf "$STAGE_DIR"
  fi
}
trap cleanup EXIT

usage() {
  cat <<'EOF'
Arbor Linux Installer

Usage:
  install.sh [options]

Options:
  --version <ver>       Release version to install (default: latest)
  --repo <owner/repo>   GitHub repository (default: marcas-G/Arbor)
  --base-url <url>      Override download base URL (supports http/https/file)
  --archive <path>      Install from a local .tar.gz archive
  --sha256 <hex|path>   Expected SHA-256 hex digest or .sha256 file path
  --install-dir <dir>   Target installation directory (default: $XDG_DATA_HOME/arbor/app)
  --bin-dir <dir>       Target symlink directory for `arbor` (default: $HOME/.local/bin)
  --skip-env-install    Skip running `arbor sandbox setup` after installation
  --non-interactive     Do not prompt for interactive input
  --no-modify-path      Do not modify shell profile files
  --help, -h            Show this help message
EOF
}

log() {
  printf '%s\n' "$*"
}

die() {
  printf 'arbor-install error: %s\n' "$*" >&2
  exit 1
}

require_cmd() {
  if ! command -v "$1" >/dev/null 2>&1; then
    die "Required command not found: $1"
  fi
}

detect_platform() {
  local os_name arch_name
  os_name="$(uname -s)"
  if [[ "$os_name" != "Linux" ]]; then
    die "Unsupported operating system: ${os_name}. Arbor release installer supports Linux only."
  fi
  arch_name="$(uname -m)"
  case "$arch_name" in
    x86_64 | amd64)
      printf 'linux-x64'
      ;;
    aarch64 | arm64)
      printf 'linux-arm64'
      ;;
    *)
      die "Unsupported Linux architecture: ${arch_name}. Supported: x86_64, aarch64."
      ;;
  esac
}

extract_sha256_hex() {
  local input="$1"
  local raw=""
  if [[ -f "$input" ]]; then
    raw="$(awk 'NF > 0 { print $1; exit }' "$input")"
  else
    raw="$input"
  fi
  raw="$(printf '%s' "$raw" | tr '[:upper:]' '[:lower:]' | tr -d '[:space:]')"
  if [[ ! "$raw" =~ ^[0-9a-f]{64}$ ]]; then
    die "Invalid SHA-256 digest: ${input}"
  fi
  printf '%s' "$raw"
}

verify_archive_sha256() {
  local archive="$1"
  local expected_hex="$2"
  local actual_hex
  actual_hex="$(sha256sum "$archive" | awk '{print tolower($1)}')"
  if [[ "$actual_hex" != "$expected_hex" ]]; then
    die "SHA-256 verification failed for ${archive}: expected ${expected_hex}, got ${actual_hex}"
  fi
}

parse_args() {
  while [[ $# -gt 0 ]]; do
    local arg="$1"
    local flag="$arg"
    local inline_val=""
    local has_inline=0
    if [[ "$arg" == --*=* ]]; then
      flag="${arg%%=*}"
      inline_val="${arg#*=}"
      has_inline=1
    fi

    case "$flag" in
      --help | -h)
        usage
        exit 0
        ;;
      --version)
        if [[ $has_inline -eq 1 ]]; then
          VERSION="$inline_val"
        else
          [[ $# -ge 2 ]] || die "--version requires a value"
          VERSION="$2"
          shift
        fi
        ;;
      --repo)
        if [[ $has_inline -eq 1 ]]; then
          REPO="$inline_val"
        else
          [[ $# -ge 2 ]] || die "--repo requires a value"
          REPO="$2"
          shift
        fi
        ;;
      --base-url)
        if [[ $has_inline -eq 1 ]]; then
          BASE_URL="$inline_val"
        else
          [[ $# -ge 2 ]] || die "--base-url requires a value"
          BASE_URL="$2"
          shift
        fi
        ;;
      --archive)
        if [[ $has_inline -eq 1 ]]; then
          ARCHIVE_PATH="$inline_val"
        else
          [[ $# -ge 2 ]] || die "--archive requires a value"
          ARCHIVE_PATH="$2"
          shift
        fi
        ;;
      --sha256)
        if [[ $has_inline -eq 1 ]]; then
          SHA256_INPUT="$inline_val"
        else
          [[ $# -ge 2 ]] || die "--sha256 requires a value"
          SHA256_INPUT="$2"
          shift
        fi
        ;;
      --install-dir)
        if [[ $has_inline -eq 1 ]]; then
          INSTALL_DIR="$inline_val"
        else
          [[ $# -ge 2 ]] || die "--install-dir requires a value"
          INSTALL_DIR="$2"
          shift
        fi
        ;;
      --bin-dir)
        if [[ $has_inline -eq 1 ]]; then
          BIN_DIR="$inline_val"
        else
          [[ $# -ge 2 ]] || die "--bin-dir requires a value"
          BIN_DIR="$2"
          shift
        fi
        ;;
      --skip-env-install)
        SKIP_ENV_INSTALL=1
        ;;
      --non-interactive)
        NON_INTERACTIVE=1
        ;;
      --no-modify-path)
        NO_MODIFY_PATH=1
        ;;
      *)
        die "Unknown argument: ${arg}"
        ;;
    esac
    shift
  done
}

resolve_download_urls() {
  local platform="$1"
  local archive_name=""
  local clean_base=""

  if [[ -n "$BASE_URL" ]]; then
    clean_base="${BASE_URL%/}"
    if [[ "$VERSION" == "latest" ]]; then
      local manifest_file="${WORK_DIR}/release-manifest.json"
      curl -fsSL "${clean_base}/release-manifest.json" -o "$manifest_file" \
        || die "Failed to fetch ${clean_base}/release-manifest.json to resolve latest version"
      archive_name="$(grep -oE "\"arbor-[^\"]+-${platform}\\.tar\\.gz\"" "$manifest_file" | head -n 1 | tr -d '"' || true)"
      if [[ -z "$archive_name" ]]; then
        die "Could not resolve ${platform} archive from ${clean_base}/release-manifest.json"
      fi
    else
      local bare_ver="${VERSION#v}"
      archive_name="arbor-${bare_ver}-${platform}.tar.gz"
    fi
    RESOLVED_ARCHIVE_URL="${clean_base}/${archive_name}"
    RESOLVED_SHA_URL="${clean_base}/${archive_name}.sha256"
    return
  fi

  local tag_ver=""
  if [[ "$VERSION" == "latest" ]]; then
    local effective_url
    effective_url="$(curl -fsSLI -o /dev/null -w '%{url_effective}' "https://github.com/${REPO}/releases/latest")" \
      || die "Failed to resolve latest release from https://github.com/${REPO}/releases/latest"
    tag_ver="${effective_url##*/}"
    if [[ -z "$tag_ver" || "$tag_ver" == "latest" || "$tag_ver" == "releases" ]]; then
      die "Unable to determine latest release tag for ${REPO} (resolved URL: ${effective_url})"
    fi
  else
    tag_ver="v${VERSION#v}"
  fi

  local bare_ver="${tag_ver#v}"
  archive_name="arbor-${bare_ver}-${platform}.tar.gz"
  RESOLVED_ARCHIVE_URL="https://github.com/${REPO}/releases/download/${tag_ver}/${archive_name}"
  RESOLVED_SHA_URL="${RESOLVED_ARCHIVE_URL}.sha256"
}

find_bundle_root() {
  local extract_dir="$1"
  if [[ -f "${extract_dir}/bin/arbor" && -f "${extract_dir}/runtime/bin/node" ]]; then
    printf '%s' "$extract_dir"
    return
  fi
  local candidate=""
  local entry
  for entry in "$extract_dir"/*; do
    if [[ -d "$entry" && -f "${entry}/bin/arbor" && -f "${entry}/runtime/bin/node" ]]; then
      candidate="$entry"
      break
    fi
  done
  if [[ -z "$candidate" ]]; then
    die "Unpacked archive does not contain a valid Arbor bundle (missing bin/arbor or runtime/bin/node)"
  fi
  printf '%s' "$candidate"
}

verify_bundle_platform() {
  local bundle="$1"
  local platform="$2"
  local manifest="${bundle}/RELEASE_MANIFEST.json"
  [[ -f "$manifest" ]] || die "Arbor bundle is missing RELEASE_MANIFEST.json"
  local target
  target="$(awk -F'"' '/"target"[[:space:]]*:/ { print $4; exit }' "$manifest")"
  if [[ "$target" != "$platform" ]]; then
    die "Arbor bundle target ${target:-unknown} does not match this host platform ${platform}"
  fi
}

configure_path_idempotently() {
  if [[ $NO_MODIFY_PATH -eq 1 ]]; then
    return
  fi
  if [[ ":${PATH}:" == *":${BIN_DIR}:"* ]]; then
    return
  fi
  if [[ -z "${HOME:-}" || ! -d "$HOME" ]]; then
    log "Add ${BIN_DIR} to your PATH to run \`arbor\` from any shell."
    return
  fi

  local targets=()
  local profile
  for profile in "${HOME}/.profile" "${HOME}/.bashrc" "${HOME}/.zshrc"; do
    if [[ -f "$profile" ]]; then
      targets+=("$profile")
    fi
  done
  if [[ ${#targets[@]} -eq 0 ]]; then
    targets+=("${HOME}/.profile")
  fi

  local updated=0
  for profile in "${targets[@]}"; do
    if [[ -f "$profile" ]] && grep -Fq "$BIN_DIR" "$profile"; then
      continue
    fi
    printf '\n# Added by Arbor installer\nexport PATH="%s:$PATH"\n' "$BIN_DIR" >> "$profile"
    updated=1
  done

  if [[ $updated -eq 1 ]]; then
    log "Updated PATH in shell profile(s). Restart your shell or run:"
  else
    log "PATH configuration already present in shell profile. Ensure your current shell loads it:"
  fi
  log "  export PATH=\"${BIN_DIR}:\$PATH\""
}

main() {
  parse_args "$@"

  require_cmd uname
  require_cmd tar
  require_cmd sha256sum
  require_cmd mktemp
  require_cmd awk
  require_cmd grep
  require_cmd ln
  require_cmd mv
  require_cmd rm

  local platform
  platform="$(detect_platform)"
  WORK_DIR="$(mktemp -d)"

  local archive_file=""
  local expected_sha=""

  if [[ -n "$ARCHIVE_PATH" ]]; then
    [[ -f "$ARCHIVE_PATH" ]] || die "Local archive not found: ${ARCHIVE_PATH}"
    archive_file="$ARCHIVE_PATH"
    if [[ -z "$SHA256_INPUT" ]]; then
      if [[ -f "${ARCHIVE_PATH}.sha256" ]]; then
        SHA256_INPUT="${ARCHIVE_PATH}.sha256"
      else
        die "Missing --sha256 (and ${ARCHIVE_PATH}.sha256 not found). Refusing unverified installation."
      fi
    fi
    expected_sha="$(extract_sha256_hex "$SHA256_INPUT")"
  else
    require_cmd curl
    resolve_download_urls "$platform"
    archive_file="${WORK_DIR}/$(basename "$RESOLVED_ARCHIVE_URL")"
    log "Downloading ${RESOLVED_ARCHIVE_URL}..."
    curl -fsSL "$RESOLVED_ARCHIVE_URL" -o "$archive_file" \
      || die "Failed to download ${RESOLVED_ARCHIVE_URL}"
    if [[ -n "$SHA256_INPUT" ]]; then
      expected_sha="$(extract_sha256_hex "$SHA256_INPUT")"
    else
      local sha_file="${WORK_DIR}/archive.sha256"
      curl -fsSL "$RESOLVED_SHA_URL" -o "$sha_file" \
        || die "Failed to download checksum ${RESOLVED_SHA_URL}"
      expected_sha="$(extract_sha256_hex "$sha_file")"
    fi
  fi

  log "Verifying SHA-256 checksum..."
  verify_archive_sha256 "$archive_file" "$expected_sha"

  local extract_dir="${WORK_DIR}/extract"
  mkdir -p "$extract_dir"
  tar -xzf "$archive_file" -C "$extract_dir"

  local bundle_src
  bundle_src="$(find_bundle_root "$extract_dir")"
  verify_bundle_platform "$bundle_src" "$platform"
  chmod 0755 "${bundle_src}/bin/arbor" "${bundle_src}/runtime/bin/node"

  local install_parent
  install_parent="$(dirname "$INSTALL_DIR")"
  mkdir -p "$install_parent"
  STAGE_DIR="${INSTALL_DIR}.staging.$$"
  BACKUP_DIR="${INSTALL_DIR}.backup.$$"
  rm -rf "$STAGE_DIR" "$BACKUP_DIR"

  local was_upgrade=0
  if [[ -e "$INSTALL_DIR" || -L "$INSTALL_DIR" ]]; then
    was_upgrade=1
    if [[ -x "${BIN_DIR}/arbor" ]]; then
      "${BIN_DIR}/arbor" stop >/dev/null 2>&1 || true
    fi
  fi

  mv "$bundle_src" "$STAGE_DIR"
  if [[ -e "$INSTALL_DIR" || -L "$INSTALL_DIR" ]]; then
    mv "$INSTALL_DIR" "$BACKUP_DIR"
  fi
  if ! mv "$STAGE_DIR" "$INSTALL_DIR"; then
    if [[ -e "$BACKUP_DIR" || -L "$BACKUP_DIR" ]]; then
      mv "$BACKUP_DIR" "$INSTALL_DIR" || true
    fi
    die "Failed to move staged installation into ${INSTALL_DIR}"
  fi
  STAGE_DIR=""
  if [[ -e "$BACKUP_DIR" || -L "$BACKUP_DIR" ]]; then
    rm -rf "$BACKUP_DIR"
  fi
  BACKUP_DIR=""

  mkdir -p "$BIN_DIR"
  ln -sfn "${INSTALL_DIR}/bin/arbor" "${BIN_DIR}/arbor"
  log "Installed Arbor (${platform}) to ${INSTALL_DIR}"
  log "Linked CLI binary at ${BIN_DIR}/arbor"

  configure_path_idempotently

  if [[ $SKIP_ENV_INSTALL -eq 0 ]]; then
    if [[ $was_upgrade -eq 1 ]] && "${BIN_DIR}/arbor" sandbox status >/dev/null 2>&1; then
      log "Arbor Linux environment qualification is already configured; skipping setup."
    else
      local -a setup_args=(sandbox setup)
      if [[ $was_upgrade -eq 1 ]]; then
        setup_args+=(--force)
      fi
      log "Running Arbor Linux environment qualification (arbor ${setup_args[*]})..."
      if [[ $NON_INTERACTIVE -eq 1 ]]; then
        "${BIN_DIR}/arbor" "${setup_args[@]}" </dev/null
      else
        "${BIN_DIR}/arbor" "${setup_args[@]}"
      fi
    fi
  else
    log "Skipped environment installation (--skip-env-install). Run \`${BIN_DIR}/arbor sandbox setup\` before starting tasks."
  fi
}

main "$@"
