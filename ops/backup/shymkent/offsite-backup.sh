#!/usr/bin/env bash
# Daily offsite copy of the Shymkent database, run ON THE VPS by shymkent-backup.service (see README.md).
#
# 1. The installed ops/postgres/vps/backup.sh writes an encrypted pair (.dump.gpg + .json) to BACKUP_AUTO_DIR.
# 2. The pair goes to daily/ in B2, and to weekly/ and monthly/ when the current ISO week or month has no
#    complete copy there yet. Upload runs in a pinned rclone container that sees the dumps read-only.
# 3. Only when every upload succeeded: local pairs beyond the 7 newest are removed from BACKUP_AUTO_DIR.
# 4. status.json in BACKUP_STATE_DIR records the outcome for the daily report and shymkent-status. It keeps
#    the names uploaded to each layer; one that B2 no longer lists before its retention ends counts as missing.
#
# This script never deletes, moves or overwrites anything in B2: old copies expire by the bucket's own
# lifecycle rules. The B2 key reaches only the rclone container, through --env-file.
#
# Required: BACKUP_SCRIPT, PG_CONTAINER, BACKUP_GPG_HOME, BACKUP_GPG_RECIPIENT, BACKUP_AUTO_DIR (0700),
#           BACKUP_STATE_DIR, B2_ENV_FILE (0600), B2_BUCKET, RCLONE_IMAGE.
# Exit: 0 ok, 64 unsafe or missing configuration (nothing changed), 1 failed run (recorded in status.json).
set -euo pipefail
set +x
umask 077

refuse() { printf 'offsite_backup:FAIL usage_error:%s\n' "$1" >&2; exit 64; }

for name in BACKUP_SCRIPT PG_CONTAINER BACKUP_GPG_HOME BACKUP_GPG_RECIPIENT BACKUP_AUTO_DIR \
            BACKUP_STATE_DIR B2_ENV_FILE B2_BUCKET RCLONE_IMAGE; do
  [[ -n "${!name:-}" ]] || refuse "$name is not set"
done
for name in BACKUP_SCRIPT BACKUP_AUTO_DIR BACKUP_STATE_DIR B2_ENV_FILE; do
  [[ "${!name}" == /* ]] || refuse "$name must be an absolute path"
done
[[ -f "$BACKUP_SCRIPT" ]] || refuse 'BACKUP_SCRIPT is not a file'
[[ -d "$BACKUP_AUTO_DIR" ]] || refuse 'BACKUP_AUTO_DIR is not a directory'
[[ "$(stat -c %a -- "$BACKUP_AUTO_DIR")" == 700 ]] || refuse 'BACKUP_AUTO_DIR must have mode 0700'
[[ -d "$BACKUP_STATE_DIR" ]] || refuse 'BACKUP_STATE_DIR is not a directory'
[[ -f "$B2_ENV_FILE" && ! -L "$B2_ENV_FILE" ]] || refuse 'B2_ENV_FILE is not a regular file'
[[ "$(stat -c %a -- "$B2_ENV_FILE")" == 600 ]] || refuse 'B2_ENV_FILE must have mode 0600'
[[ "$B2_BUCKET" =~ ^[a-z0-9][a-z0-9-]{4,48}[a-z0-9]$ ]] || refuse 'B2_BUCKET is not a valid bucket name'
[[ "$RCLONE_IMAGE" != -* ]] || refuse 'RCLONE_IMAGE is not an image name'

work="$(mktemp -d)"
trap 'rm -rf -- "$work"' EXIT

# JSON and calendar arithmetic. The host has no jq. Arguments are passed as argv, never put into the code.
state_tool() { python3 -I -c "$STATE_TOOL" "$@"; }
STATE_TOOL="$(cat <<'PY'
import datetime as dt
import json
import os
import re
import sys
import tempfile

LAYERS = ("daily", "weekly", "monthly")
# The days the bucket's lifecycle rules keep a copy of each layer visible (README.md).
RETENTION_DAYS = {"daily": 14, "weekly": 56, "monthly": 365}
NAME = re.compile(r"shymkent-(\d{8}T\d{6}Z)-[0-9a-f]{8}\.dump\.gpg\Z")


def listing(work, layer):
    with open(os.path.join(work, layer), encoding="utf-8") as handle:
        return set(handle.read().split("\n"))


def moment(name):
    return dt.datetime.strptime(NAME.match(name).group(1), "%Y%m%dT%H%M%SZ")


def period(layer, when):
    return tuple(when.isocalendar())[:2] if layer == "weekly" else (when.year, when.month)


def layers(work, name):
    """The layers this dump goes to. A period is covered only by a complete pair (dump and manifest)."""
    chosen = ["daily"]
    for layer in ("weekly", "monthly"):
        names = listing(work, layer)
        covered = {period(layer, moment(n)) for n in names if NAME.match(n) and n + ".json" in names}
        if period(layer, moment(name)) not in covered:
            chosen.append(layer)
    print(" ".join(chosen))


def load(state):
    status = {"version": 1, "lastSuccessAt": None, "lastFile": None, "lastBytes": None,
              "lastFailureAt": None, "lastFailure": None, "counts": dict.fromkeys(LAYERS, 0),
              "missing": 0, "ledger": {layer: [] for layer in LAYERS}}
    try:
        with open(os.path.join(state, "status.json"), encoding="utf-8") as handle:
            old = json.load(handle)
        if old.get("version") == 1:
            status.update({key: old[key] for key in status if key in old})
    except (OSError, ValueError, AttributeError):
        pass
    ledger = status["ledger"] if isinstance(status["ledger"], dict) else {}
    status["ledger"] = {layer: [n for n in ledger.get(layer) or [] if isinstance(n, str) and NAME.match(n)]
                        for layer in LAYERS}
    return status


def record(status, name, uploaded):
    for layer in uploaded:
        status["ledger"][layer] = sorted(set(status["ledger"][layer]) | {name})


def save(state, status):
    handle, temp = tempfile.mkstemp(dir=state, prefix=".status.")
    try:
        with os.fdopen(handle, "w", encoding="utf-8") as out:
            json.dump(status, out)
            out.write("\n")
            out.flush()
            # The report container reads it through the directory's group.
            os.fchown(out.fileno(), -1, os.stat(state).st_gid)
            os.fchmod(out.fileno(), 0o640)
            os.fsync(out.fileno())
        os.replace(temp, os.path.join(state, "status.json"))
    finally:
        if os.path.exists(temp):
            os.unlink(temp)


def success(state, work, now, name, size, *uploaded):
    status = load(state)
    record(status, name, uploaded)
    listed = {layer: listing(work, layer) for layer in LAYERS}
    counts = {layer: sum(1 for n in listed[layer] if NAME.match(n)) for layer in LAYERS}
    # B2 hides expired copies on its own schedule, so the last day of a copy's retention is not checked.
    moment_now = dt.datetime.strptime(now, "%Y-%m-%dT%H:%M:%SZ")
    missing = 0
    for layer in LAYERS:
        age_limit = dt.timedelta(days=RETENTION_DAYS[layer] - 1)
        status["ledger"][layer] = [n for n in status["ledger"][layer] if moment_now - moment(n) < age_limit]
        missing += sum(1 for n in status["ledger"][layer]
                       if n not in listed[layer] or n + ".json" not in listed[layer])
    status.update({"missing": missing, "lastSuccessAt": now, "lastFile": name, "lastBytes": int(size),
                   "lastFailureAt": None, "lastFailure": None, "counts": counts})
    save(state, status)
    print("counts=%d/%d/%d missing=%d" % (*(counts[layer] for layer in LAYERS), status["missing"]))


def failure(state, now, reason, name="", *uploaded):
    status = load(state)
    record(status, name, uploaded)
    status.update({"lastFailureAt": now, "lastFailure": reason})
    save(state, status)


{"layers": layers, "success": success, "failure": failure}[sys.argv[1]](*sys.argv[2:])
PY
)"

now() { date -u +%Y-%m-%dT%H:%M:%SZ; }

dump=''
uploaded=()

fail() {
  printf 'offsite_backup:FAIL %s\n' "$1" >&2
  state_tool failure "$BACKUP_STATE_DIR" "$(now)" "$1" "$dump" "${uploaded[@]}" || printf 'offsite_backup:FAIL state\n' >&2
  exit 1
}

# The error output of rclone and docker is dropped: it can quote the configuration, which holds the key.
rclone() {
  docker run --rm --pull never --read-only --cap-drop ALL --security-opt no-new-privileges:true --tmpfs /tmp:size=16m \
    -e HOME=/tmp -e RCLONE_CONFIG=/tmp/none.conf --env-file "$B2_ENV_FILE" -v "$BACKUP_AUTO_DIR:/backups:ro" \
    "$RCLONE_IMAGE" -q --retries 3 --low-level-retries 10 --stats 0 "$@" 2>/dev/null
}

list_layers() {
  local layer
  for layer in daily weekly monthly; do
    rclone lsf "b2:$B2_BUCKET/$layer/" > "$work/$layer" || return 1
  done
}

# Keeps the 7 newest pairs. Only names that backup.sh produces are ever considered.
rotate() {
  local file name pairs=()
  for file in "$BACKUP_AUTO_DIR"/shymkent-*.dump.gpg; do
    name="${file##*/}"
    [[ "$name" =~ ^shymkent-[0-9]{8}T[0-9]{6}Z-[0-9a-f]{8}\.dump\.gpg$ ]] && pairs+=("$name")
  done
  local i
  for (( i = 0; i < ${#pairs[@]} - 7; i++ )); do
    rm -f -- "$BACKUP_AUTO_DIR/${pairs[i]}" "$BACKUP_AUTO_DIR/${pairs[i]}.json" || return 1
  done
}

output="$(BACKUP_OUTPUT_DIR="$BACKUP_AUTO_DIR" bash -- "$BACKUP_SCRIPT")" || fail dump
[[ "$output" =~ backup:PASS\ (shymkent-[0-9]{8}T[0-9]{6}Z-[0-9a-f]{8}\.dump\.gpg) ]] || fail dump
dump="${BASH_REMATCH[1]}"
[[ -s "$BACKUP_AUTO_DIR/$dump" && -s "$BACKUP_AUTO_DIR/$dump.json" ]] || fail dump

list_layers || fail list
targets="$(state_tool layers "$work" "$dump")" || fail list
for layer in $targets; do
  for file in "$dump" "$dump.json"; do
    rclone copyto "/backups/$file" "b2:$B2_BUCKET/$layer/$file" > /dev/null || fail upload
  done
  uploaded+=("$layer")
done
list_layers || fail list
rotate || fail rotate

summary="$(state_tool success "$BACKUP_STATE_DIR" "$work" "$(now)" "$dump" "$(stat -c %s -- "$BACKUP_AUTO_DIR/$dump")" "${uploaded[@]}")" \
  || { printf 'offsite_backup:FAIL state\n' >&2; exit 1; }
printf 'offsite_backup:PASS %s %s\n' "$dump" "$summary"
