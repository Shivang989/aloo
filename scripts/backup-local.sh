#!/usr/bin/env bash
set -euo pipefail
umask 077

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
cd "$REPO_DIR"

LOCAL_BACKUP_DIR="${LOCAL_BACKUP_DIR:-${HOME}/storage/downloads/ALOO_backups}"
PASS_DIR="${HOME}/.config/aloo"
PASS_FILE="${BACKUP_GPG_PASSPHRASE_FILE:-${PASS_DIR}/backup.passphrase}"

if [[ ! -d "${HOME}/storage/downloads" ]]; then
  echo "[backup-local] ERROR: Android Downloads not found at ${HOME}/storage/downloads. Run termux-setup-storage once." >&2
  exit 3
fi

mkdir -p "$LOCAL_BACKUP_DIR" "$PASS_DIR"
chmod 700 "$PASS_DIR"

if [[ ! -s "$PASS_FILE" ]]; then
  node -e 'process.stdout.write(require("crypto").randomBytes(32).toString("base64"))' > "$PASS_FILE"
  chmod 600 "$PASS_FILE"
  echo "[backup-local] Generated new passphrase file at ${PASS_FILE} (mode 600, separate from Downloads)."
  echo "[backup-local] IMPORTANT: Back up this passphrase separately offline; Downloads archives cannot be decrypted without it."
else
  chmod 600 "$PASS_FILE"
  echo "[backup-local] Using existing separate passphrase file at ${PASS_FILE}."
fi

# Resolve effective URLs from .env in memory WITHOUT modifying .env
RESOLVED_CORE_URL="$(node -e '
  require("dotenv").config();
  const { Pool } = require("pg");
  (async () => {
    const raw = (process.env.CORE_BACKUP_DATABASE_URL || process.env.CORE_DATABASE_URL || "").trim();
    if (!raw) {
      console.error("CORE_MISSING");
      process.exit(1);
    }
    const u = new URL(raw);
    if (u.hostname.endsWith(".neon.tech") && u.hostname.includes("-pooler.")) {
      const directUrl = new URL(raw);
      directUrl.hostname = directUrl.hostname.replace("-pooler.", ".");
      const pool = new Pool({ connectionString: directUrl.toString(), max: 1, connectionTimeoutMillis: 5000 });
      try {
        await pool.query("SELECT 1");
        console.error("[backup-local] Verified derived direct Neon endpoint for pg_dump (CORE_DATABASE_URL unchanged).");
        process.stdout.write(directUrl.toString());
        return;
      } catch (err) {
        console.error("[backup-local] Derived direct Neon probe failed (" + (err.code || err.message) + "); keeping original URL.");
      } finally {
        await pool.end().catch(() => {});
      }
    }
    process.stdout.write(raw);
  })();
')"

export BACKUP_DIR="$LOCAL_BACKUP_DIR"
export BACKUP_GPG_PASSPHRASE_FILE="$PASS_FILE"
export CORE_BACKUP_DATABASE_URL="$RESOLVED_CORE_URL"
export R2_BUCKET_URI=""
export SKIP_OPS_BACKUP="${SKIP_OPS_BACKUP:-1}"

bash "${SCRIPT_DIR}/backup-postgres.sh"
echo "[backup-local] Exported encrypted archive(s) to ${LOCAL_BACKUP_DIR}"
