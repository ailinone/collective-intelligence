#!/usr/bin/env bash
# Copyright (C) 2026 Ailin One, Inc.
#
# This file is part of Collective Intelligence Engine (ci).
# Licensed under the GNU Affero General Public License v3.0 or later.
# See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
#
# SPDX-License-Identifier: AGPL-3.0-or-later
# Source: https://github.com/ailinone/collective-intelligence

#
# restore-drill.sh — REL-06 disaster-recovery restore drill.
#
# Proves that the most recent database backup produced by
# api/scripts/backup-database.sh (a gzip'd pg_dump CUSTOM-format archive) can
# actually be restored and that the key business tables come back with data.
#
# It does this WITHOUT EVER TOUCHING PRODUCTION:
#   1. Starts an EPHEMERAL, throwaway Postgres container (pgvector/pgvector:pg16
#      to match production, so the `vector` extension in the dump restores).
#      No host port is published and no named volume is mounted — all state is
#      discarded when the container is removed.
#   2. Restores the newest backup into that container with pg_restore.
#      Before that it reads the whole backup: the gzip stream must be intact
#      and the archive must end with pg_dump's end-of-data marker, so a dump
#      cut short never gets this far.
#   3. Runs sanity SELECT count(*) queries on the key tables
#      (organizations, api_keys, request_logs, invoices); each one must exist
#      and hold at least one row.
#   4. Prints a PASS/FAIL summary.
#   5. Tears the ephemeral container down (always, via trap).
#
# This script NEVER connects to the production database. It only talks to the
# throwaway container it created, over that container's loopback interface.
#
# Usage:
#   docker/backup/restore-drill.sh [BACKUP_FILE]
#
#   BACKUP_FILE  Optional path to a specific .sql.gz backup. If omitted, the
#                newest file matching BACKUP_GLOB in BACKUP_DIR is used.
#
# Environment overrides (all optional):
#   BACKUP_DIR    Directory holding backups        (default: /var/backups/ailin-dev)
#   BACKUP_GLOB   Glob for backup files            (default: ailin_dev_*.sql.gz)
#   PG_IMAGE      Ephemeral Postgres image         (default: pgvector/pgvector:pg16)
#   DRILL_DB      DB name inside the container      (default: app_db)
#   DRILL_USER    DB user inside the container      (default: app_user)
#   DRILL_TABLES  Space-separated tables to check   (default: organizations api_keys request_logs invoices)
#   READY_TIMEOUT Seconds to wait for Postgres      (default: 60)
#   DRILL_METRICS_FILE  When set, a Prometheus text file written at the end of every run
#                 (pass or fail): the result, the time it took (the measured RTO of a
#                 restore from this backup) and the time of the last pass. Point it at
#                 <db-backups volume>/.restore-drill.prom and the db-backup service
#                 publishes it with its own metrics (RestoreDrill* alerts).
#
# Weekly schedule: docker/backup/install-restore-drill-cron.sh.
#
# Exit status: 0 on PASS, 1 on FAIL (or setup error).

set -euo pipefail

# ---------------------------------------------------------------------------
# Configuration
# ---------------------------------------------------------------------------
BACKUP_DIR="${BACKUP_DIR:-/var/backups/ailin-dev}"
BACKUP_GLOB="${BACKUP_GLOB:-ailin_dev_*.sql.gz}"
PG_IMAGE="${PG_IMAGE:-pgvector/pgvector:pg16}"
DRILL_DB="${DRILL_DB:-app_db}"
DRILL_USER="${DRILL_USER:-app_user}"
DRILL_TABLES="${DRILL_TABLES:-organizations api_keys request_logs invoices}"
READY_TIMEOUT="${READY_TIMEOUT:-60}"

# Throwaway superuser password — only ever lives inside the ephemeral container,
# which publishes no ports and is destroyed at the end of the run.
DRILL_PASSWORD="drill_$(date +%s)_$$"

# Unique container name so concurrent/leftover drills never collide.
CONTAINER="ci-restore-drill-$$-${RANDOM}"

DRILL_METRICS_FILE="${DRILL_METRICS_FILE:-}"
DRILL_STARTED_AT="$(date +%s)"
DRILL_RESULT=""

log()  { printf '%s %s\n' "$(date +%H:%M:%S)" "$*"; }
fail() { printf '\n[FAIL] %s\n' "$*" >&2; exit 1; }

# ---------------------------------------------------------------------------
# Cleanup — always remove the ephemeral container (and its anonymous storage).
# ---------------------------------------------------------------------------
cleanup() {
  if docker inspect "$CONTAINER" >/dev/null 2>&1; then
    log "Tearing down ephemeral container ${CONTAINER}"
    docker rm -f "$CONTAINER" >/dev/null 2>&1 || true
  fi
}
# Metrics of this run, written whatever the outcome. The time of the last pass is kept
# from the previous file when this run fails, so a failing week shows as a stale pass.
write_drill_metrics() {
  [ -n "$DRILL_METRICS_FILE" ] || return 0
  local now success last_success duration
  now="$(date +%s)"
  success=0
  [ "$DRILL_RESULT" = "pass" ] && success=1
  last_success="$(awk '$1 == "ailin_restore_drill_last_success_timestamp_seconds" {print $2}' "$DRILL_METRICS_FILE" 2>/dev/null | tail -n 1)"
  printf '%s' "$last_success" | grep -Eq '^[0-9]+$' || last_success=0
  [ "$success" -eq 1 ] && last_success="$now"
  duration=$(( now - DRILL_STARTED_AT ))
  {
    echo "# HELP ailin_restore_drill_success 1 when the last restore drill passed, 0 when it failed."
    echo "# TYPE ailin_restore_drill_success gauge"
    echo "ailin_restore_drill_success ${success}"
    echo "# HELP ailin_restore_drill_last_run_timestamp_seconds Unix time the last restore drill ended."
    echo "# TYPE ailin_restore_drill_last_run_timestamp_seconds gauge"
    echo "ailin_restore_drill_last_run_timestamp_seconds ${now}"
    echo "# HELP ailin_restore_drill_last_success_timestamp_seconds Unix time of the last restore drill that passed. 0 = none."
    echo "# TYPE ailin_restore_drill_last_success_timestamp_seconds gauge"
    echo "ailin_restore_drill_last_success_timestamp_seconds ${last_success}"
    echo "# HELP ailin_restore_drill_duration_seconds Wall time of the last drill, from the backup check to the verified restore (the RTO measured on a pass)."
    echo "# TYPE ailin_restore_drill_duration_seconds gauge"
    echo "ailin_restore_drill_duration_seconds ${duration}"
  } > "${DRILL_METRICS_FILE}.tmp" && mv "${DRILL_METRICS_FILE}.tmp" "$DRILL_METRICS_FILE"
}

on_exit() {
  local rc=$?
  cleanup
  write_drill_metrics || printf 'WARNING: could not write %s\n' "$DRILL_METRICS_FILE" >&2
  exit "$rc"
}
trap on_exit EXIT

# ---------------------------------------------------------------------------
# Pre-flight checks
# ---------------------------------------------------------------------------
command -v docker >/dev/null 2>&1 || fail "docker is not installed / not on PATH"
docker info >/dev/null 2>&1 || fail "docker daemon is not reachable"

# Resolve the backup file: explicit arg wins, else newest match in BACKUP_DIR.
BACKUP_FILE="${1:-}"
if [ -z "$BACKUP_FILE" ]; then
  [ -d "$BACKUP_DIR" ] || fail "Backup dir not found: $BACKUP_DIR"
  # SC2012: ls -t is the simplest reliable newest-first sort here.
  # SC2086: BACKUP_GLOB is intentionally unquoted so the shell expands the glob.
  # shellcheck disable=SC2012,SC2086
  BACKUP_FILE="$(ls -1t "${BACKUP_DIR}"/${BACKUP_GLOB} 2>/dev/null | head -n1 || true)"
  [ -n "$BACKUP_FILE" ] || fail "No backups matching '${BACKUP_GLOB}' in ${BACKUP_DIR}"
fi
[ -f "$BACKUP_FILE" ] || fail "Backup file not found: $BACKUP_FILE"

log "Using backup:  $BACKUP_FILE"
log "Backup age:    $(( ( $(date +%s) - $(stat -c %Y "$BACKUP_FILE" 2>/dev/null || echo 0) ) / 60 )) min old"

# Confirm the archive is complete before spinning anything up. `gunzip -t`
# alone is not enough: it passes an empty gzip (the 20-byte file of
# 2026-09-23) and an archive that pg_dump stopped writing early while gzip
# still closed its stream cleanly (the 5.4 GB file of 2026-09-23). So read the
# whole stream (gzip CRC and length) and require the 5 zero bytes every
# complete pg_dump custom-format archive ends with, the same check
# api/scripts/backup-database.sh runs before it promotes a dump.
log "Verifying the archive: full gzip read and pg_dump's end-of-data marker"
tail_hex="$(gunzip -c -- "$BACKUP_FILE" | tail -c 5 | od -An -tx1 | tr -d ' \n'; exit "${PIPESTATUS[0]}")" \
  || fail "Backup is not a valid gzip archive (corrupt or truncated): $BACKUP_FILE"
[ "$tail_hex" = "0000000000" ] \
  || fail "Backup does not end with pg_dump's end-of-data marker (last bytes: ${tail_hex:-none}), so the archive is truncated: $BACKUP_FILE"

# ---------------------------------------------------------------------------
# 1. Start the ephemeral Postgres container
# ---------------------------------------------------------------------------
log "Starting ephemeral Postgres (${PG_IMAGE}) as ${CONTAINER}"
docker run -d --rm \
  --name "$CONTAINER" \
  -e POSTGRES_DB="$DRILL_DB" \
  -e POSTGRES_USER="$DRILL_USER" \
  -e POSTGRES_PASSWORD="$DRILL_PASSWORD" \
  "$PG_IMAGE" >/dev/null \
  || fail "Failed to start ephemeral Postgres container"

# Wait for readiness (no host port needed — we exec inside the container).
log "Waiting for Postgres to accept connections (timeout ${READY_TIMEOUT}s)"
ready=0
for _ in $(seq 1 "$READY_TIMEOUT"); do
  if docker exec "$CONTAINER" pg_isready -U "$DRILL_USER" -d "$DRILL_DB" >/dev/null 2>&1; then
    ready=1
    break
  fi
  sleep 1
done
[ "$ready" -eq 1 ] || fail "Ephemeral Postgres did not become ready within ${READY_TIMEOUT}s"
log "Postgres is ready"

# Helper: run psql inside the ephemeral container (loopback + password auth).
drill_psql() {
  docker exec -i -e PGPASSWORD="$DRILL_PASSWORD" "$CONTAINER" \
    psql -h 127.0.0.1 -U "$DRILL_USER" -d "$DRILL_DB" "$@"
}

# ---------------------------------------------------------------------------
# 2. Restore the backup into the ephemeral DB
# ---------------------------------------------------------------------------
log "Restoring backup into ephemeral DB '${DRILL_DB}'"
restore_rc=0
# pg_restore reads the custom-format archive from stdin. --no-owner/--no-acl
# mirror how the dump was taken. We do NOT use --exit-on-error: benign notices
# (e.g. re-declaring an extension) shouldn't abort the drill — the real
# pass/fail gate is whether the sanity queries below succeed with data.
gunzip -c "$BACKUP_FILE" \
  | docker exec -i -e PGPASSWORD="$DRILL_PASSWORD" "$CONTAINER" \
      pg_restore -h 127.0.0.1 -U "$DRILL_USER" -d "$DRILL_DB" \
        --no-owner --no-acl --verbose >/dev/null 2>&1 \
  || restore_rc=$?

if [ "$restore_rc" -ne 0 ]; then
  log "WARNING: pg_restore exited non-zero (${restore_rc}); continuing to sanity queries"
fi

# ---------------------------------------------------------------------------
# 3. Sanity queries — SELECT count(*) on the key tables
# ---------------------------------------------------------------------------
log "Running sanity queries on: ${DRILL_TABLES}"
echo
printf '  %-20s %12s   %s\n' "TABLE" "ROWS" "RESULT"
printf '  %-20s %12s   %s\n' "--------------------" "------------" "------"

overall_ok=1
for table in $DRILL_TABLES; do
  # -tA = tuples only, unaligned. Numeric count on success, empty on error.
  count="$(drill_psql -tA -c "SELECT count(*) FROM \"${table}\";" 2>/dev/null || true)"
  count="$(printf '%s' "$count" | tr -d '[:space:]')"
  if printf '%s' "$count" | grep -Eq '^[0-9]+$' && [ "$count" -gt 0 ]; then
    printf '  %-20s %12s   %s\n' "$table" "$count" "OK"
  elif printf '%s' "$count" | grep -Eq '^[0-9]+$'; then
    # A dump cut during table data still creates every table (pre-data), so
    # an empty key table means a failed restore, not a pass.
    printf '  %-20s %12s   %s\n' "$table" "$count" "EMPTY"
    overall_ok=0
  else
    printf '  %-20s %12s   %s\n' "$table" "n/a" "MISSING/ERROR"
    overall_ok=0
  fi
done
echo

# ---------------------------------------------------------------------------
# 4. Verdict (cleanup runs automatically via the EXIT trap)
# ---------------------------------------------------------------------------
if [ "$overall_ok" -eq 1 ]; then
  if [ "$restore_rc" -ne 0 ]; then
    log "Note: pg_restore reported non-fatal errors (rc=${restore_rc}); all key tables restored."
  fi
  DRILL_RESULT=pass
  printf '[PASS] Restore drill succeeded — all key tables restored with queryable data (%ss).\n' "$(( $(date +%s) - DRILL_STARTED_AT ))"
  exit 0
else
  printf '[FAIL] Restore drill FAILED: one or more key tables missing, unqueryable or empty.\n' >&2
  exit 1
fi
