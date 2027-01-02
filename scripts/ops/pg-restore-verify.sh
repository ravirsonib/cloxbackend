#!/usr/bin/env bash
# =============================================================================
# CLOX — Automated PostgreSQL (+ PostGIS) Restore Verification Drill
# =============================================================================
# Downloads the latest backup from AWS S3 (or a specific S3 key passed via $2),
# verifies its SHA-256 checksum, restores into an ISOLATED scratch database,
# validates PostGIS, Prisma migrations, and core table counts, writes an
# auditable verification report (for QA / Go-Live evidence), and drops the
# scratch database upon completion.
#
# NEVER touches the live production database!
#
# Usage:
#   ./pg-restore-verify.sh [/etc/clox/pg-backup.env] [optional-s3-dump-key]
# =============================================================================

set -euo pipefail
umask 077

ENV_FILE="${1:-/etc/clox/pg-backup.env}"
EXPLICIT_S3_KEY="${2:-}"

if [[ -f "${ENV_FILE}" ]]; then
  # shellcheck disable=SC1090
  source "${ENV_FILE}"
fi

PGHOST="${PGHOST:-127.0.0.1}"
PGPORT="${PGPORT:-5432}"
PGUSER="${PGUSER:-postgres}"
PGDATABASE="${PGDATABASE:?PGDATABASE is required (used ONLY to guard against accidental overwrite)}"
S3_BUCKET="${S3_BUCKET:?S3_BUCKET is required}"
AWS_REGION="${AWS_REGION:-ap-southeast-2}"
S3_PREFIX="${S3_PREFIX:-postgres/dumps}"
VERIFY_REPORT_DIR="${VERIFY_REPORT_DIR:-/var/backups/clox/restore-drills}"

TIMESTAMP_UTC="$(date -u +%Y%m%dT%H%M%SZ)"
SCRATCH_DB="clox_restore_verify_${TIMESTAMP_UTC,,}"
TMP_DIR="$(mktemp -d /tmp/clox-restore-verify.XXXXXX)"
REPORT_FILE="${VERIFY_REPORT_DIR}/restore-drill-${TIMESTAMP_UTC}.txt"
LOG_PREFIX="[clox-pg-restore-verify]"

if [[ "${SCRATCH_DB}" == "${PGDATABASE}" ]]; then
  echo "${LOG_PREFIX} Refusing to overwrite live database ${PGDATABASE}" >&2
  exit 1
fi

cleanup() {
  local exit_code=$?
  echo "${LOG_PREFIX} Cleaning up scratch DB ${SCRATCH_DB} and temp dir ${TMP_DIR}..."
  PGHOST="${PGHOST}" PGPORT="${PGPORT}" PGUSER="${PGUSER}" \
    psql -d postgres -v ON_ERROR_STOP=0 -c "DROP DATABASE IF EXISTS \"${SCRATCH_DB}\" WITH (FORCE);" >/dev/null 2>&1 || true
  rm -rf "${TMP_DIR}"
  exit "${exit_code}"
}
trap cleanup EXIT

for bin in psql pg_restore aws sha256sum python3; do
  if ! command -v "${bin}" >/dev/null 2>&1; then
    echo "${LOG_PREFIX} Missing required binary: ${bin}" >&2
    exit 1
  fi
done

mkdir -p "${VERIFY_REPORT_DIR}"
START_EPOCH="$(date -u +%s)"

# 1. Resolve S3 dump key & checksum key
if [[ -n "${EXPLICIT_S3_KEY}" ]]; then
  DUMP_KEY="${EXPLICIT_S3_KEY}"
  SHA_KEY="${EXPLICIT_S3_KEY}.sha256"
else
  aws s3 cp "s3://${S3_BUCKET}/${S3_PREFIX}/LATEST.json" "${TMP_DIR}/LATEST.json" \
    --region "${AWS_REGION}" --only-show-errors
  DUMP_KEY="$(python3 -c "import json; print(json.load(open('${TMP_DIR}/LATEST.json'))['s3Key'])")"
  SHA_KEY="$(python3 -c "import json; print(json.load(open('${TMP_DIR}/LATEST.json'))['sha256Key'])")"
fi

LOCAL_DUMP="${TMP_DIR}/backup.dump"
LOCAL_SHA="${TMP_DIR}/backup.dump.sha256"

echo "${LOG_PREFIX} Downloading s3://${S3_BUCKET}/${DUMP_KEY}..."
aws s3 cp "s3://${S3_BUCKET}/${DUMP_KEY}" "${LOCAL_DUMP}" --region "${AWS_REGION}" --only-show-errors
aws s3 cp "s3://${S3_BUCKET}/${SHA_KEY}" "${LOCAL_SHA}" --region "${AWS_REGION}" --only-show-errors

# 2. Verify SHA-256 checksum
EXPECTED_SHA="$(awk '{print $1}' "${LOCAL_SHA}")"
ACTUAL_SHA="$(sha256sum "${LOCAL_DUMP}" | awk '{print $1}')"
if [[ "${EXPECTED_SHA}" != "${ACTUAL_SHA}" ]]; then
  echo "${LOG_PREFIX} CHECKSUM MISMATCH! expected=${EXPECTED_SHA} actual=${ACTUAL_SHA}" >&2
  exit 1
fi
echo "${LOG_PREFIX} SHA-256 verified: ${ACTUAL_SHA}"

# 3. Create isolated scratch database + enable PostGIS
echo "${LOG_PREFIX} Creating isolated scratch database ${SCRATCH_DB}..."
PGHOST="${PGHOST}" PGPORT="${PGPORT}" PGUSER="${PGUSER}" \
  psql -d postgres -v ON_ERROR_STOP=1 -c "CREATE DATABASE \"${SCRATCH_DB}\";"
PGHOST="${PGHOST}" PGPORT="${PGPORT}" PGUSER="${PGUSER}" \
  psql -d "${SCRATCH_DB}" -v ON_ERROR_STOP=1 -c "CREATE EXTENSION IF NOT EXISTS postgis;"

# 4. Restore dump into scratch DB
echo "${LOG_PREFIX} Running pg_restore into ${SCRATCH_DB}..."
PGHOST="${PGHOST}" PGPORT="${PGPORT}" PGUSER="${PGUSER}" \
  pg_restore \
    --dbname="${SCRATCH_DB}" \
    --no-owner \
    --no-acl \
    --exit-on-error \
    "${LOCAL_DUMP}"

# 5. Run integrity & schema checks on restored DB
POSTGIS_VER="$(PGHOST="${PGHOST}" PGPORT="${PGPORT}" PGUSER="${PGUSER}" psql -d "${SCRATCH_DB}" -Atc "SELECT PostGIS_Version();")"
MIGRATION_COUNT="$(PGHOST="${PGHOST}" PGPORT="${PGPORT}" PGUSER="${PGUSER}" psql -d "${SCRATCH_DB}" -Atc "SELECT COUNT(*) FROM _prisma_migrations WHERE finished_at IS NOT NULL;")"
FAILED_MIGRATIONS="$(PGHOST="${PGHOST}" PGPORT="${PGPORT}" PGUSER="${PGUSER}" psql -d "${SCRATCH_DB}" -Atc "SELECT COUNT(*) FROM _prisma_migrations WHERE finished_at IS NULL AND rolled_back_at IS NULL;")"
LATEST_MIGRATION="$(PGHOST="${PGHOST}" PGPORT="${PGPORT}" PGUSER="${PGUSER}" psql -d "${SCRATCH_DB}" -Atc "SELECT migration_name FROM _prisma_migrations WHERE finished_at IS NOT NULL ORDER BY finished_at DESC LIMIT 1;")"

TABLE_COUNTS="$(PGHOST="${PGHOST}" PGPORT="${PGPORT}" PGUSER="${PGUSER}" psql -d "${SCRATCH_DB}" -Atc "
SELECT table_name || '=' ||
  (xpath('/row/cnt/text()', query_to_xml(format('SELECT count(*) AS cnt FROM %I.%I', table_schema, table_name), false, true, '')))[1]::text
FROM information_schema.tables
WHERE table_schema = 'public'
  AND table_name IN ('AdminUser','User','Company','Vehicle','Driver','Job','Assignment','Trip','PaymentEvent','SettlementLine','FinancialDocument','AuditEvent')
ORDER BY table_name;
")"

END_EPOCH="$(date -u +%s)"
DURATION_SEC=$((END_EPOCH - START_EPOCH))

if [[ "${FAILED_MIGRATIONS}" != "0" ]]; then
  echo "${LOG_PREFIX} WARNING: Restored DB contains ${FAILED_MIGRATIONS} unfinished Prisma migration(s)!" >&2
  exit 1
fi

# 6. Emit timestamped evidence report
{
  echo "==================================================================="
  echo "CLOX POSTGRESQL RESTORE VERIFICATION DRILL — PASS"
  echo "==================================================================="
  echo "Drill UTC Timestamp : ${TIMESTAMP_UTC}"
  echo "Host                : $(hostname -f 2>/dev/null || hostname)"
  echo "S3 Source Object    : s3://${S3_BUCKET}/${DUMP_KEY}"
  echo "SHA-256 Verified    : ${ACTUAL_SHA}"
  echo "Scratch DB Tested   : ${SCRATCH_DB} (dropped after test)"
  echo "Restore Duration    : ${DURATION_SEC}s"
  echo "PostGIS Version     : ${POSTGIS_VER}"
  echo "Applied Migrations  : ${MIGRATION_COUNT} (unfinished: ${FAILED_MIGRATIONS})"
  echo "Latest Migration    : ${LATEST_MIGRATION}"
  echo "-------------------------------------------------------------------"
  echo "Core Table Row Counts (Restored Snapshot):"
  echo "${TABLE_COUNTS}"
  echo "==================================================================="
} | tee "${REPORT_FILE}"

echo "${LOG_PREFIX} Verification report saved to ${REPORT_FILE}"
