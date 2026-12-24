#!/usr/bin/env bash
set -euo pipefail

# Required: CORE_DATABASE_URL (and optionally OPS_DATABASE_URL)
# Optional encryption: BACKUP_GPG_PASSPHRASE
# Optional R2/S3 upload: R2_BUCKET_URI (e.g. s3://aloo-backups/pg) + R2_ENDPOINT_URL
BACKUP_DIR="${BACKUP_DIR:-./backups}"
TIMESTAMP="$(date -u +"%Y%m%dT%H%M%SZ")"
mkdir -p "$BACKUP_DIR"

dump_one() {
  local name="$1"
  local url="$2"
  local base="${BACKUP_DIR}/${name}-${TIMESTAMP}.dump"

  echo "[backup] Dumping ${name}..."
  pg_dump --format=custom --no-owner --no-acl --file="$base" "$url"

  local final_file="$base"
  if [[ -n "${BACKUP_GPG_PASSPHRASE:-}" ]]; then
    echo "[backup] Encrypting ${name} dump..."
    gpg --batch --yes --symmetric --cipher-algo AES256 \
      --passphrase "$BACKUP_GPG_PASSPHRASE" \
      --output "${base}.gpg" "$base"
    rm -f "$base"
    final_file="${base}.gpg"
  fi

  local checksum
  checksum="$(sha256sum "$final_file" | awk '{print $1}')"
  echo "${checksum}  $(basename "$final_file")" > "${final_file}.sha256"
  echo "[backup] Created ${final_file} (sha256: ${checksum})"

  if [[ -n "${R2_BUCKET_URI:-}" ]]; then
    local aws_args=()
    if [[ -n "${R2_ENDPOINT_URL:-}" ]]; then
      aws_args+=(--endpoint-url "$R2_ENDPOINT_URL")
    fi
    aws s3 cp "$final_file" "${R2_BUCKET_URI}/${name}/$(basename "$final_file")" "${aws_args[@]}"
    aws s3 cp "${final_file}.sha256" "${R2_BUCKET_URI}/${name}/$(basename "${final_file}.sha256")" "${aws_args[@]}"
    echo "[backup] Uploaded ${name} backup and checksum to ${R2_BUCKET_URI}/${name}/"
  fi
}

if [[ -z "${CORE_DATABASE_URL:-}" ]]; then
  echo "[backup] ERROR: CORE_DATABASE_URL is required." >&2
  exit 1
fi

dump_one "aloo_core" "$CORE_DATABASE_URL"

if [[ -n "${OPS_DATABASE_URL:-}" ]]; then
  dump_one "aloo_ops" "$OPS_DATABASE_URL"
fi

echo "[backup] Completed at $(date -u +"%Y-%m-%dT%H:%M:%SZ")"
