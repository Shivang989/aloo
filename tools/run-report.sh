#!/usr/bin/env bash
set -uo pipefail

if [[ $# -lt 2 ]]; then
  echo "Usage: tools/run-report.sh <label> <command> [args...]" >&2
  exit 2
fi

LABEL="$1"
shift

SAFE_LABEL="$(printf '%s' "$LABEL" | tr -cs 'A-Za-z0-9_-' '_' | sed 's/^_//;s/_$//')"
[[ -z "$SAFE_LABEL" ]] && SAFE_LABEL="task"

DOWNLOADS_DIR="${HOME}/storage/downloads"
if [[ ! -d "$DOWNLOADS_DIR" ]]; then
  echo "[run-report] Android Downloads directory not found at $DOWNLOADS_DIR" >&2
  echo "[run-report] Run once in Termux: termux-setup-storage" >&2
  exit 3
fi

STAMP="$(date +"%Y%m%d_%H%M%S")"
FILENAME="ALOO_${SAFE_LABEL}_${STAMP}.txt"
OUTFILE="${DOWNLOADS_DIR}/${FILENAME}"
COUNTER=1
while [[ -e "$OUTFILE" ]]; do
  FILENAME="ALOO_${SAFE_LABEL}_${STAMP}_${COUNTER}.txt"
  OUTFILE="${DOWNLOADS_DIR}/${FILENAME}"
  COUNTER=$((COUNTER + 1))
done

TMPFILE="$(mktemp)"
trap 'rm -f "$TMPFILE"' EXIT

{
  echo "=== ALOO REPORT: ${SAFE_LABEL} ==="
  echo "Started: $(date -u +"%Y-%m-%dT%H:%M:%SZ")"
  echo "Directory: $(pwd)"
  echo "Command: $*"
  echo "----------------------------------------"
} > "$TMPFILE"

# Run command preserving exact arguments, capture stdout + stderr, retain exit code
"$@" >> "$TMPFILE" 2>&1
EXIT_CODE=$?

{
  echo "----------------------------------------"
  echo "Finished: $(date -u +"%Y-%m-%dT%H:%M:%SZ")"
  echo "Exit Code: ${EXIT_CODE}"
} >> "$TMPFILE"

# Redact common secrets before writing to shared Downloads
sed -E \
  -e 's#(postgres(ql)?://[^:/@[:space:]]+:)[^@[:space:]]+(@)#\1[REDACTED]\3#gI' \
  -e 's#(rediss?://[^:/@[:space:]]*:)[^@[:space:]]+(@)#\1[REDACTED]\2#gI' \
  -e 's#(bot[0-9]+:[A-Za-z0-9_-]{10,})#[REDACTED_BOT_TOKEN]#g' \
  -e 's#((BOT_TOKEN|API_KEY|SECRET|PASSWORD|TOKEN|DATABASE_URL|REDIS_URL)=)[^[:space:]"'"'"']+#\1[REDACTED]#gI' \
  "$TMPFILE" > "$OUTFILE" || { echo "Status: Failed (redaction failed)" >&2; rm -f "$OUTFILE"; exit 4; }

if [[ ! -s "$OUTFILE" ]]; then
  echo "Status: Failed (report unreadable)" >&2
  echo "Exit Code: ${EXIT_CODE}" >&2
  exit "${EXIT_CODE:-1}"
fi

STATUS="Success"
[[ $EXIT_CODE -ne 0 ]] && STATUS="Failed"

echo "Status: ${STATUS}"
echo "Report: ${FILENAME}"
echo "Location: ~/storage/downloads/${FILENAME}"
echo "Exit Code: ${EXIT_CODE}"
exit "$EXIT_CODE"
