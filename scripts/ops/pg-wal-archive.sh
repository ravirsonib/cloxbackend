#!/usr/bin/env bash
# =============================================================================
# CLOX — PostgreSQL Continuous WAL Archiving to Encrypted AWS S3 (for PITR)
# =============================================================================
# Configure in postgresql.conf:
#   wal_level = replica
#   archive_mode = on
#   archive_timeout = 300
#   archive_command = '/var/www/clox/launch/scripts/ops/pg-wal-archive.sh "%p" "%f"'
#
# Required env file: /etc/clox/pg-backup.env (readable by postgres user, chmod 640)
#   S3_BUCKET, AWS_REGION (default ap-southeast-2), S3_WAL_PREFIX (default postgres/wal)
# =============================================================================

set -euo pipefail
umask 077

WAL_PATH="${1:?Usage: pg-wal-archive.sh <wal_full_path> <wal_filename>}"
WAL_FILE="${2:?Usage: pg-wal-archive.sh <wal_full_path> <wal_filename>}"

ENV_FILE="${CLOX_PG_BACKUP_ENV:-/etc/clox/pg-backup.env}"
if [[ -f "${ENV_FILE}" ]]; then
  # shellcheck disable=SC1090
  source "${ENV_FILE}"
fi

S3_BUCKET="${S3_BUCKET:?S3_BUCKET is required}"
AWS_REGION="${AWS_REGION:-ap-southeast-2}"
S3_WAL_PREFIX="${S3_WAL_PREFIX:-postgres/wal}"
S3_SSE="${S3_SSE:-AES256}"
S3_KMS_KEY_ID="${S3_KMS_KEY_ID:-}"

S3_URI="s3://${S3_BUCKET}/${S3_WAL_PREFIX}/${WAL_FILE}"

# Do not overwrite an already-archived WAL segment (PostgreSQL safety contract)
if aws s3api head-object --region "${AWS_REGION}" --bucket "${S3_BUCKET}" --key "${S3_WAL_PREFIX}/${WAL_FILE}" >/dev/null 2>&1; then
  exit 0
fi

S3_ARGS=(--region "${AWS_REGION}" --sse "${S3_SSE}" --only-show-errors)
if [[ "${S3_SSE}" == "aws:kms" && -n "${S3_KMS_KEY_ID}" ]]; then
  S3_ARGS+=(--sse-kms-key-id "${S3_KMS_KEY_ID}")
fi

aws s3 cp "${WAL_PATH}" "${S3_URI}" "${S3_ARGS[@]}"
