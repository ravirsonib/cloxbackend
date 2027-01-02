#!/usr/bin/env bash
# =============================================================================
# CLOX — Automated PostgreSQL (+ PostGIS) Encrypted Backup to AWS S3
# =============================================================================
# Intended host: AWS EC2 running self-hosted PostgreSQL 16 + PostGIS
# Schedule:      Daily via systemd timer or cron (e.g. 02:15 AEST / 16:15 UTC)
#                and optionally every 6 hours for low-RPO snapshots.
#
# Required env vars (load via /etc/clox/pg-backup.env with chmod 600):
#   PGHOST              (default: 127.0.0.1)
#   PGPORT              (default: 5432)
#   PGUSER              (e.g. clox_backup — read-only backup role)
#   PGDATABASE          (e.g. clox_prod)
#   PGPASSWORD          (or use ~/.pgpass with chmod 600)
#   S3_BUCKET           (e.g. clox-prod-db-backups-ap-southeast-2)
#   AWS_REGION          (default: ap-southeast-2)
#
# Optional env vars:
#   S3_PREFIX           (default: postgres/dumps)
#   S3_SSE              (default: AES256; set aws:kms + S3_KMS_KEY_ID for KMS)
#   S3_KMS_KEY_ID       (optional KMS key ARN when S3_SSE=aws:kms)
#   LOCAL_BACKUP_DIR    (default: /var/backups/clox/postgres)
#   LOCAL_RETENTION_DAYS (default: 7)
#   ALERT_WEBHOOK_URL   (optional Slack/Teams/PagerDuty webhook for failure alerts)
#   ALERT_EMAIL         (optional email if `mail` / `sendmail` is configured)
# =============================================================================

set -euo pipefail
umask 077

# Load optional environment file if passed as $1 or at default path
ENV_FILE="${1:-/etc/clox/pg-backup.env}"
if [[ -f "${ENV_FILE}" ]]; then
  # shellcheck disable=SC1090
  source "${ENV_FILE}"
fi

PGHOST="${PGHOST:-127.0.0.1}"
PGPORT="${PGPORT:-5432}"
PGUSER="${PGUSER:-postgres}"
PGDATABASE="${PGDATABASE:?PGDATABASE is required}"
S3_BUCKET="${S3_BUCKET:?S3_BUCKET is required}"
AWS_REGION="${AWS_REGION:-ap-southeast-2}"
S3_PREFIX="${S3_PREFIX:-postgres/dumps}"
S3_SSE="${S3_SSE:-AES256}"
S3_KMS_KEY_ID="${S3_KMS_KEY_ID:-}"
LOCAL_BACKUP_DIR="${LOCAL_BACKUP_DIR:-/var/backups/clox/postgres}"
LOCAL_RETENTION_DAYS="${LOCAL_RETENTION_DAYS:-7}"
ALERT_WEBHOOK_URL="${ALERT_WEBHOOK_URL:-}"
ALERT_EMAIL="${ALERT_EMAIL:-}"

HOSTNAME_SHORT="$(hostname -s 2>/dev/null || echo 'ec2-host')"
TIMESTAMP_UTC="$(date -u +%Y%m%dT%H%M%SZ)"
YEAR_MONTH="$(date -u +%Y/%m)"
DUMP_BASENAME="${PGDATABASE}_${TIMESTAMP_UTC}.dump"
DUMP_PATH="${LOCAL_BACKUP_DIR}/${DUMP_BASENAME}"
SHA_PATH="${DUMP_PATH}.sha256"
META_PATH="${DUMP_PATH}.meta.json"
LOG_PREFIX="[clox-pg-backup]"

notify_failure() {
  local exit_code="$1"
  local line_no="$2"
  local msg="${LOG_PREFIX} FAILED on ${HOSTNAME_SHORT} (db=${PGDATABASE}, exit=${exit_code}, line=${line_no}, utc=${TIMESTAMP_UTC})"
  echo "${msg}" >&2

  if [[ -n "${ALERT_WEBHOOK_URL}" ]] && command -v curl >/dev/null 2>&1; then
    curl -fsS -X POST -H "Content-Type: application/json" \
      -d "{\"text\":\"${msg}\"}" "${ALERT_WEBHOOK_URL}" >/dev/null 2>&1 || true
  fi
  if [[ -n "${ALERT_EMAIL}" ]] && command -v mail >/dev/null 2>&1; then
    echo "${msg}" | mail -s "[ALERT] CLOX PostgreSQL Backup Failed (${PGDATABASE})" "${ALERT_EMAIL}" || true
  fi
}

trap 'notify_failure $? $LINENO' ERR

for bin in pg_dump psql aws sha256sum; do
  if ! command -v "${bin}" >/dev/null 2>&1; then
    echo "${LOG_PREFIX} Missing required binary: ${bin}" >&2
    exit 1
  fi
done

mkdir -p "${LOCAL_BACKUP_DIR}"
chmod 700 "${LOCAL_BACKUP_DIR}"

START_EPOCH="$(date -u +%s)"
echo "${LOG_PREFIX} Starting compressed custom-format dump for ${PGDATABASE} at ${TIMESTAMP_UTC}..."

# Consistent transactional snapshot via pg_dump custom format (-Fc) with zlib compression (-Z 6)
PGHOST="${PGHOST}" PGPORT="${PGPORT}" PGUSER="${PGUSER}" \
  pg_dump \
    --dbname="${PGDATABASE}" \
    --format=custom \
    --compress=6 \
    --no-owner \
    --no-acl \
    --verbose \
    --file="${DUMP_PATH}"

# Validate dump archive integrity locally before uploading
pg_restore --list "${DUMP_PATH}" >/dev/null

# Compute SHA-256 checksum & capture basic audit metadata
sha256sum "${DUMP_PATH}" > "${SHA_PATH}"
SHA256_VALUE="$(awk '{print $1}' "${SHA_PATH}")"
DUMP_BYTES="$(stat -c%s "${DUMP_PATH}" 2>/dev/null || wc -c < "${DUMP_PATH}")"

PG_VERSION="$(PGHOST="${PGHOST}" PGPORT="${PGPORT}" PGUSER="${PGUSER}" psql -d "${PGDATABASE}" -Atc "SHOW server_version;" || echo "unknown")"
POSTGIS_VERSION="$(PGHOST="${PGHOST}" PGPORT="${PGPORT}" PGUSER="${PGUSER}" psql -d "${PGDATABASE}" -Atc "SELECT PostGIS_Lib_Version();" 2>/dev/null || echo "none")"
LATEST_MIGRATION="$(PGHOST="${PGHOST}" PGPORT="${PGPORT}" PGUSER="${PGUSER}" psql -d "${PGDATABASE}" -Atc "SELECT migration_name FROM _prisma_migrations WHERE finished_at IS NOT NULL ORDER BY finished_at DESC LIMIT 1;" 2>/dev/null || echo "none")"

cat > "${META_PATH}" <<EOF
{
  "database": "${PGDATABASE}",
  "host": "${HOSTNAME_SHORT}",
  "timestampUtc": "${TIMESTAMP_UTC}",
  "dumpFile": "${DUMP_BASENAME}",
  "sizeBytes": ${DUMP_BYTES},
  "sha256": "${SHA256_VALUE}",
  "postgresVersion": "${PG_VERSION}",
  "postgisVersion": "${POSTGIS_VERSION}",
  "latestPrismaMigration": "${LATEST_MIGRATION}"
}
EOF

# Build S3 upload flags (server-side encryption mandatory)
S3_ARGS=(--region "${AWS_REGION}" --sse "${S3_SSE}")
if [[ "${S3_SSE}" == "aws:kms" && -n "${S3_KMS_KEY_ID}" ]]; then
  S3_ARGS+=(--sse-kms-key-id "${S3_KMS_KEY_ID}")
fi

S3_DEST="s3://${S3_BUCKET}/${S3_PREFIX}/${YEAR_MONTH}"
echo "${LOG_PREFIX} Uploading ${DUMP_BASENAME} (${DUMP_BYTES} bytes) to ${S3_DEST}/..."

aws s3 cp "${DUMP_PATH}" "${S3_DEST}/${DUMP_BASENAME}" "${S3_ARGS[@]}" --only-show-errors
aws s3 cp "${SHA_PATH}" "${S3_DEST}/${DUMP_BASENAME}.sha256" "${S3_ARGS[@]}" --only-show-errors
aws s3 cp "${META_PATH}" "${S3_DEST}/${DUMP_BASENAME}.meta.json" "${S3_ARGS[@]}" --only-show-errors

# Update a small pointer file so restore-verify always knows the latest verified object key
LATEST_POINTER_LOCAL="${LOCAL_BACKUP_DIR}/LATEST.json"
cat > "${LATEST_POINTER_LOCAL}" <<EOF
{
  "s3Key": "${S3_PREFIX}/${YEAR_MONTH}/${DUMP_BASENAME}",
  "sha256Key": "${S3_PREFIX}/${YEAR_MONTH}/${DUMP_BASENAME}.sha256",
  "metaKey": "${S3_PREFIX}/${YEAR_MONTH}/${DUMP_BASENAME}.meta.json",
  "timestampUtc": "${TIMESTAMP_UTC}",
  "sha256": "${SHA256_VALUE}",
  "sizeBytes": ${DUMP_BYTES}
}
EOF
aws s3 cp "${LATEST_POINTER_LOCAL}" "s3://${S3_BUCKET}/${S3_PREFIX}/LATEST.json" "${S3_ARGS[@]}" --only-show-errors

# Prune old local backups beyond LOCAL_RETENTION_DAYS (S3 lifecycle manages long-term retention)
find "${LOCAL_BACKUP_DIR}" -maxdepth 1 -type f \( -name "*.dump" -o -name "*.sha256" -o -name "*.meta.json" \) \
  -mtime "+${LOCAL_RETENTION_DAYS}" -delete

END_EPOCH="$(date -u +%s)"
DURATION_SEC=$((END_EPOCH - START_EPOCH))
echo "${LOG_PREFIX} SUCCESS: uploaded ${S3_DEST}/${DUMP_BASENAME} (sha256=${SHA256_VALUE}, duration=${DURATION_SEC}s)"
