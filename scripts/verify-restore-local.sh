#!/usr/bin/env bash
set -euo pipefail
umask 077

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
cd "$REPO_DIR"

LOCAL_BACKUP_DIR="${LOCAL_BACKUP_DIR:-${HOME}/storage/downloads/ALOO_backups}"
PASS_FILE="${BACKUP_GPG_PASSPHRASE_FILE:-${HOME}/.config/aloo/backup.passphrase}"

ARCHIVE="${1:-}"
if [[ -z "$ARCHIVE" ]]; then
  ARCHIVE="$(ls -1t "${LOCAL_BACKUP_DIR}"/aloo_core-*.dump.gpg 2>/dev/null | head -n 1 || true)"
fi
if [[ -z "$ARCHIVE" || ! -s "$ARCHIVE" ]]; then
  echo "[restore-test] ERROR: No encrypted aloo_core archive found in ${LOCAL_BACKUP_DIR}." >&2
  exit 1
fi
if [[ ! -s "${ARCHIVE}.sha256" ]]; then
  echo "[restore-test] ERROR: Missing checksum file ${ARCHIVE}.sha256." >&2
  exit 1
fi
if [[ ! -s "$PASS_FILE" ]]; then
  echo "[restore-test] ERROR: Passphrase file missing at ${PASS_FILE}." >&2
  exit 1
fi

echo "[restore-test] Target archive: $(basename "$ARCHIVE")"
(cd "$(dirname "$ARCHIVE")" && sha256sum -c "$(basename "$ARCHIVE").sha256")

WORK_DIR="$(mktemp -d "${TMPDIR:-/tmp}/arXXXXXX")"
PG_DATA="${WORK_DIR}/pgdata"
PG_SOCK="${WORK_DIR}/s"
PLAIN_DUMP="${WORK_DIR}/restore.dump"
PG_STARTED=0

cleanup() {
  local rc=$?
  if [[ "$PG_STARTED" -eq 1 && -d "$PG_DATA" ]]; then
    pg_ctl -D "$PG_DATA" -m immediate stop >/dev/null 2>&1 || true
  fi
  rm -rf "$WORK_DIR"
  echo "[restore-test] Cleanup complete (temp cluster and plaintext dump removed)."
  exit "$rc"
}
trap cleanup EXIT INT TERM

mkdir -p "$PG_SOCK"
chmod 700 "$WORK_DIR" "$PG_SOCK"

PG_PORT="$(node -e '
  const net = require("net");
  const srv = net.createServer();
  srv.listen(0, "127.0.0.1", () => {
    console.log(srv.address().port);
    srv.close();
  });
')"

echo "[restore-test] Initializing ephemeral PostgreSQL cluster (port ${PG_PORT})..."
initdb -D "$PG_DATA" -U postgres -A trust --encoding=UTF8 --no-locale >/dev/null
pg_ctl -D "$PG_DATA" -l "${WORK_DIR}/pg.log" -o "-k ${PG_SOCK} -h 127.0.0.1 -p ${PG_PORT}" start >/dev/null
PG_STARTED=1

TEST_DB_URL="postgresql://postgres@127.0.0.1:${PG_PORT}/aloo_restore_test"
psql -h 127.0.0.1 -p "$PG_PORT" -U postgres -d postgres -v ON_ERROR_STOP=1 -c "CREATE DATABASE aloo_restore_test;" >/dev/null

echo "[restore-test] Decrypting archive into temporary file..."
gpg --batch --yes --no-tty --pinentry-mode loopback \
  --decrypt --passphrase-file "$PASS_FILE" \
  --output "$PLAIN_DUMP" "$ARCHIVE"

echo "[restore-test] Restoring into ephemeral database aloo_restore_test..."
pg_restore --no-owner --no-acl --exit-on-error --dbname="$TEST_DB_URL" "$PLAIN_DUMP"
rm -f "$PLAIN_DUMP"

echo "[restore-test] Restored tables & outbox schema check:"
psql "$TEST_DB_URL" -v ON_ERROR_STOP=1 -c "\dt public.*"
psql "$TEST_DB_URL" -v ON_ERROR_STOP=1 -c "SELECT column_name, data_type FROM information_schema.columns WHERE table_name = 'outbox_events' ORDER BY ordinal_position;"

if [[ ! -f dist/src/database/backup-verify.js ]]; then
  npm run build >/dev/null
fi

echo "[restore-test] Running verifyRestoredCoreDatabase + read-only source comparison:"
TEST_DB_URL="$TEST_DB_URL" node << 'NODE_EOF'
require("dotenv").config();
const { Pool } = require("pg");
const { verifyRestoredCoreDatabase } = require("./dist/src/database/backup-verify");

(async () => {
  const testUrl = process.env.TEST_DB_URL;
  const prodUrl = process.env.CORE_DATABASE_URL;

  const verification = await verifyRestoredCoreDatabase(testUrl);
  console.log("restored_verification:", JSON.stringify(verification, null, 2));

  if (prodUrl) {
    const prodPool = new Pool({ connectionString: prodUrl, max: 1 });
    try {
      const prodUsers = await prodPool.query("SELECT COUNT(*)::int AS cnt FROM users");
      const prodTx = await prodPool.query("SELECT COUNT(*)::int AS cnt FROM economy_transactions");
      const prodOutbox = await prodPool.query("SELECT COUNT(*)::int AS cnt FROM outbox_events");
      const testPool = new Pool({ connectionString: testUrl, max: 1 });
      try {
        const testOutbox = await testPool.query("SELECT COUNT(*)::int AS cnt FROM outbox_events");
        const cmp = {
          users: { source_ro: prodUsers.rows[0].cnt, restored: verification.usersCount },
          economy_transactions: { source_ro: prodTx.rows[0].cnt, restored: verification.txCount },
          outbox_events: { source_ro: prodOutbox.rows[0].cnt, restored: testOutbox.rows[0].cnt },
        };
        console.log("row_count_comparison:", JSON.stringify(cmp, null, 2));
      } finally {
        await testPool.end();
      }
    } finally {
      await prodPool.end();
    }
  }

  if (!verification.ok) {
    process.exit(1);
  }
})();
NODE_EOF

echo "[restore-test] SUCCESS: Encrypted backup decrypted, restored, and verified against isolated local DB."
