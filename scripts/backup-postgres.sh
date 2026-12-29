#!/usr/bin/env bash
set -euo pipefail
umask 077

# Required: CORE_BACKUP_DATABASE_URL or CORE_DATABASE_URL
# Optional: OPS_BACKUP_DATABASE_URL or OPS_DATABASE_URL (empty or SKIP_OPS_BACKUP=1 skips aloo_ops)
# Optional encryption: BACKUP_GPG_PASSPHRASE_FILE (preferred) or BACKUP_GPG_PASSPHRASE
# Optional R2/S3 upload: R2_BUCKET_URI (e.g. s3://aloo-backups/pg) + R2_ENDPOINT_URL
BACKUP_DIR="${BACKUP_DIR:-./backups}"
TIMESTAMP="$(date -u +"%Y%m%dT%H%M%SZ")"
mkdir -p "$BACKUP_DIR"

TEMP_PATHS=()
ACTIVE_PLAIN_DUMP=""
cleanup() {
  local rc=$?
  if [[ -n "$ACTIVE_PLAIN_DUMP" && -e "$ACTIVE_PLAIN_DUMP" ]]; then
    rm -f "$ACTIVE_PLAIN_DUMP"
  fi
  if [[ ${#TEMP_PATHS[@]} -gt 0 ]]; then
    for p in "${TEMP_PATHS[@]}"; do
      if [[ -n "$p" && -e "$p" ]]; then
        rm -rf "$p"
      fi
    done
  fi
  exit "$rc"
}
trap cleanup EXIT INT TERM

PASS_FILE=""
if [[ -n "${BACKUP_GPG_PASSPHRASE_FILE:-}" ]]; then
  if [[ ! -r "$BACKUP_GPG_PASSPHRASE_FILE" || ! -s "$BACKUP_GPG_PASSPHRASE_FILE" ]]; then
    echo "[backup] ERROR: BACKUP_GPG_PASSPHRASE_FILE is missing, unreadable, or empty." >&2
    exit 1
  fi
  PASS_FILE="$BACKUP_GPG_PASSPHRASE_FILE"
elif [[ -n "${BACKUP_GPG_PASSPHRASE:-}" ]]; then
  PASS_FILE="$(mktemp)"
  TEMP_PATHS+=("$PASS_FILE")
  chmod 600 "$PASS_FILE"
  printf '%s' "$BACKUP_GPG_PASSPHRASE" > "$PASS_FILE"
fi

check_url_mode() {
  local label="$1"
  local url="$2"
  local mode
  mode="$(node -e '
    try {
      const u = new URL(process.argv[1]);
      console.log(u.hostname.includes("-pooler") ? "pooler" : "direct");
    } catch {
      console.log("invalid");
    }
  ' "$url")"
  echo "[backup] ${label} connection mode: ${mode}"
  if [[ "$mode" == "invalid" ]]; then
    echo "[backup] ERROR: ${label} URL is not a valid URL." >&2
    exit 1
  fi
  if [[ "$mode" == "pooler" ]]; then
    echo "[backup] WARNING: ${label} uses a pooler endpoint; a direct connection URL is recommended for pg_dump." >&2
    if [[ "${REQUIRE_DIRECT_BACKUP_URL:-0}" == "1" ]]; then
      echo "[backup] ERROR: REQUIRE_DIRECT_BACKUP_URL=1 rejected pooler endpoint for ${label}." >&2
      exit 1
    fi
  fi
}

dump_one() {
  local name="$1"
  local url="$2"
  local base="${BACKUP_DIR}/${name}-${TIMESTAMP}.dump"
  local final_file="$base"
  local partial_enc="${base}.gpg.part"
  local verify_tmp=""
  local sha_file=""

  check_url_mode "$name" "$url"

  ACTIVE_PLAIN_DUMP="$base"
  echo "[backup] Dumping ${name}..."
  pg_dump --format=custom --no-owner --no-acl --file="$base" "$url"

  if [[ ! -s "$base" ]]; then
    echo "[backup] ERROR: pg_dump produced an empty file for ${name}." >&2
    exit 1
  fi

  if [[ -n "$PASS_FILE" ]]; then
    if ! command -v gpg >/dev/null 2>&1; then
      echo "[backup] ERROR: gpg is required for encrypted backups." >&2
      exit 1
    fi
    verify_tmp="$(mktemp)"
    TEMP_PATHS+=("$partial_enc" "$verify_tmp")

    echo "[backup] Encrypting ${name} dump (AES256)..."
    gpg --batch --yes --no-tty --pinentry-mode loopback \
      --symmetric --cipher-algo AES256 \
      --passphrase-file "$PASS_FILE" \
      --output "$partial_enc" "$base"
    rm -f "$base"
    ACTIVE_PLAIN_DUMP=""

    echo "[backup] Verifying encrypted archive integrity for ${name}..."
    gpg --batch --yes --no-tty --pinentry-mode loopback \
      --decrypt --passphrase-file "$PASS_FILE" \
      --output "$verify_tmp" "$partial_enc"
    pg_restore --list "$verify_tmp" >/dev/null
    rm -f "$verify_tmp"

    mv "$partial_enc" "${base}.gpg"
    final_file="${base}.gpg"
    chmod 600 "$final_file"
    echo "[backup] Integrity check passed (full decrypt + pg_restore --list) for ${name}."
  else
    chmod 600 "$final_file"
    pg_restore --list "$final_file" >/dev/null
    ACTIVE_PLAIN_DUMP=""
    echo "[backup] Integrity check passed (pg_restore --list) for ${name}."
  fi

  local checksum fname sha_dir
  checksum="$(sha256sum "$final_file" | awk '{print $1}')"
  fname="$(basename "$final_file")"
  sha_file="${final_file}.sha256"
  sha_dir="$(dirname "$final_file")"
  printf '%s  %s\n' "$checksum" "$fname" > "$sha_file"
  chmod 600 "$sha_file"
  (cd "$sha_dir" && sha256sum -c "$(basename "$sha_file")" >/dev/null)
  echo "[backup] Created ${final_file} (sha256: ${checksum})"

  if [[ -n "${R2_BUCKET_URI:-}" ]]; then
    if ! command -v aws >/dev/null 2>&1; then
      echo "[backup] ERROR: R2_BUCKET_URI is set but aws CLI is not installed." >&2
      exit 1
    fi
    local bucket_uri="${R2_BUCKET_URI%/}"
    local aws_args=()
    if [[ -n "${R2_ENDPOINT_URL:-}" ]]; then
      aws_args+=(--endpoint-url "$R2_ENDPOINT_URL")
    fi
    aws s3 cp "$final_file" "${bucket_uri}/${name}/${fname}" "${aws_args[@]}"
    aws s3 cp "$sha_file" "${bucket_uri}/${name}/$(basename "$sha_file")" "${aws_args[@]}"
    echo "[backup] Uploaded ${name} backup and checksum to ${bucket_uri}/${name}/"
  else
    echo "[backup] R2_BUCKET_URI not set; keeping backup locally."
  fi
}

CORE_URL="${CORE_BACKUP_DATABASE_URL:-${CORE_DATABASE_URL:-}}"
if [[ -z "$CORE_URL" ]]; then
  echo "[backup] ERROR: CORE_DATABASE_URL is required." >&2
  exit 1
fi

dump_one "aloo_core" "$CORE_URL"

if [[ "${SKIP_OPS_BACKUP:-0}" == "1" ]]; then
  echo "[backup] Skipping aloo_ops (SKIP_OPS_BACKUP=1)."
else
  OPS_URL="${OPS_BACKUP_DATABASE_URL:-${OPS_DATABASE_URL:-}}"
  if [[ -n "$OPS_URL" ]]; then
    dump_one "aloo_ops" "$OPS_URL"
  else
    echo "[backup] Skipping aloo_ops (OPS_DATABASE_URL not set)."
  fi
fi

echo "[backup] Completed at $(date -u +"%Y-%m-%dT%H:%M:%SZ")"
