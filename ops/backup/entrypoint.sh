#!/usr/bin/env bash
# Nightly logical backup + retention (compose service `pg-backup`, profile prod).
# Pair with continuous WAL archiving for point-in-time recovery (ops/postgres/postgresql.conf).
# Restore drill monthly into a scratch DB — untested backups do not count.
set -euo pipefail

: "${DATABASE_HOST:=postgres}"
: "${DATABASE_USER:=gameapi}"
: "${DATABASE_NAME:=gameapi}"
: "${BACKUP_DIR:=/backups}"
: "${BACKUP_RETENTION_DAYS:=14}"

if [ -z "${PGPASSWORD:-}" ] && [ -f /run/secrets/postgres_password ]; then
  PGPASSWORD="$(cat /run/secrets/postgres_password)"
  export PGPASSWORD
fi

run_backup() {
  local ts file
  ts="$(date -u +%Y%m%dT%H%M%SZ)"
  file="${BACKUP_DIR}/${DATABASE_NAME}_${ts}.dump"
  echo "backup: dumping to ${file}"
  # custom format: compressed, restorable table by table with pg_restore
  pg_dump -h "${DATABASE_HOST}" -U "${DATABASE_USER}" -d "${DATABASE_NAME}" -Fc -f "${file}.partial"
  mv "${file}.partial" "${file}"

  # retention (only after a successful dump)
  find "${BACKUP_DIR}" -name "${DATABASE_NAME}_*.dump" -mtime "+${BACKUP_RETENTION_DAYS}" -delete

  # offsite (3-2-1): needs an image with rclone and RCLONE_REMOTE configured
  if [ -n "${RCLONE_REMOTE:-}" ]; then
    if command -v rclone >/dev/null 2>&1; then
      rclone copy "${file}" "${RCLONE_REMOTE}" || echo "backup: rclone copy failed"
    else
      echo "backup: RCLONE_REMOTE is set but rclone is not installed in this image"
    fi
  fi
  echo "backup: done"
}

# wait for postgres, then once per day
until pg_isready -h "${DATABASE_HOST}" -U "${DATABASE_USER}" -q; do sleep 2; done
while true; do
  run_backup || echo "backup: FAILED"
  sleep 86400
done
