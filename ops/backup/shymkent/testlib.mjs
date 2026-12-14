// Offline fixture for offsite-backup.sh: a fake backup.sh, a fake `docker run rclone` with a directory
// standing in for B2, and a `date` that can be pinned with FAKE_NOW. No network, no Docker, no real key.
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import { modesWork } from '../../postgres/vps/testlib.mjs';

export const script = resolve(import.meta.dirname, 'offsite-backup.sh');
const hasBash = spawnSync('bash', ['--version'], { stdio: 'ignore' }).status === 0;
export const skipReason = !hasBash ? 'bash is not available' : (!modesWork() ? 'file modes are not honoured on this host' : false);

// Values that must never reach the output of a run.
export const FAKE_ACCOUNT = 'fakeaccount000000000001';
export const FAKE_KEY = 'fakekeyMUSTNOTLEAK0000000000000';

const BACKUP_STUB = `#!/usr/bin/env bash
set -u
if [[ "\${TEST_DUMP_FAIL:-}" == 1 ]]; then echo backup_failed >&2; exit 1; fi
[[ "$BACKUP_OUTPUT_DIR" == "$FAKE_AUTO" ]] || exit 98
name="shymkent-\${FAKE_STAMP:-$(date -u +%Y%m%dT%H%M%SZ)}-$(head -c 4 /dev/urandom | od -An -tx1 | tr -d ' \\n').dump.gpg"
umask 077
printf 'synthetic ciphertext\\n' > "$BACKUP_OUTPUT_DIR/$name"
printf '{"file":"%s"}\\n' "$name" > "$BACKUP_OUTPUT_DIR/$name.json"
printf 'backup:PASS %s\\n' "$name"
`;

// Understands only the call shape of the script: docker run <options> IMAGE <rclone flags> <copyto|lsf> <operands>.
const DOCKER_STUB = `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "$FAKE_LOG"
leak() { cat "$B2_ENV_FILE" >&2; cat "$B2_ENV_FILE"; exit "$1"; }
[[ "$1" == run ]] || { echo FORBIDDEN >> "$FAKE_LOG"; leak 99; }
while (($#)) && [[ "$1" != "$RCLONE_IMAGE" ]]; do shift; done
shift
sub=''
while (($#)); do
  case "$1" in
    -q) shift ;;
    --retries|--low-level-retries|--stats) shift 2 ;;
    *) sub="$1"; shift; break ;;
  esac
done
remote="b2:$B2_BUCKET/"
case "$sub" in
  copyto)
    [[ "$1" == /backups/* && "$2" == "$remote"* ]] || { echo FORBIDDEN >> "$FAKE_LOG"; leak 99; }
    source="$FAKE_AUTO/\${1#/backups/}"
    target="$FAKE_B2/\${2#"$remote"}"
    layer="\${2#"$remote"}"; layer="\${layer%%/*}"
    if [[ "\${TEST_UPLOAD_FAIL_LAYER:-}" == "$layer" && "$target" == *"\${TEST_UPLOAD_FAIL_SUFFIX:-}" ]]; then leak 1; fi
    [[ ! -e "$target" ]] || leak 1
    mkdir -p "$(dirname "$target")"
    cp "$source" "$target" ;;
  lsf)
    [[ "$1" == "$remote"* ]] || { echo FORBIDDEN >> "$FAKE_LOG"; leak 99; }
    [[ "\${TEST_LIST_FAIL:-}" != 1 ]] || leak 1
    dir="$FAKE_B2/\${1#"$remote"}"
    if [[ -d "$dir" ]]; then ls -1 "$dir"; fi ;;
  *) echo FORBIDDEN >> "$FAKE_LOG"; leak 99 ;;
esac
`;

// Pins "now" only: a call that already names a date (-d) is passed through unchanged.
const DATE_STUB = `#!/usr/bin/env bash
if [[ -n "\${FAKE_NOW:-}" ]]; then
  for arg in "$@"; do [[ "$arg" != -d* && "$arg" != --date* ]] || exec /usr/bin/date "$@"; done
  exec /usr/bin/date -d "$FAKE_NOW" "$@"
fi
exec /usr/bin/date "$@"
`;

// Lets a test break the deletion of local dumps only.
const RM_STUB = `#!/usr/bin/env bash
[[ "\${TEST_ROTATE_FAIL:-}" != 1 || "$*" != *.dump.gpg* ]] || exit 1
exec /usr/bin/rm "$@"
`;

export function fixture() {
  const temp = mkdtempSync(join(tmpdir(), 'shymkent-offsite-'));
  const dir = (path, mode) => { mkdirSync(path, { recursive: true, mode }); chmodSync(path, mode); return path; };
  const file = (path, content, mode) => { writeFileSync(path, content, { mode }); chmodSync(path, mode); return path; };
  const parent = dir(join(temp, 'backups'), 0o700);
  const auto = dir(join(parent, 'auto'), 0o700);
  const state = dir(join(temp, 'state'), 0o750);
  const b2 = dir(join(temp, 'fake-b2'), 0o700);
  const bin = dir(join(temp, 'bin'), 0o700);
  const log = join(temp, 'docker.log');
  const b2Env = file(join(temp, 'b2.env'),
    `RCLONE_CONFIG_B2_TYPE=b2\nRCLONE_CONFIG_B2_ACCOUNT=${FAKE_ACCOUNT}\nRCLONE_CONFIG_B2_KEY=${FAKE_KEY}\n`, 0o600);
  const backup = file(join(bin, 'backup.sh'), BACKUP_STUB, 0o700);
  file(join(bin, 'docker'), DOCKER_STUB, 0o700);
  file(join(bin, 'date'), DATE_STUB, 0o700);
  file(join(bin, 'rm'), RM_STUB, 0o700);
  const env = {
    PATH: `${bin}${delimiter}${process.env.PATH}`,
    BACKUP_SCRIPT: backup, PG_CONTAINER: 'synthetic-pg', BACKUP_GPG_HOME: join(temp, 'gpg'),
    BACKUP_GPG_RECIPIENT: 'A'.repeat(40), BACKUP_AUTO_DIR: auto, BACKUP_STATE_DIR: state,
    B2_ENV_FILE: b2Env, B2_BUCKET: 'synthetic-bucket', RCLONE_IMAGE: 'rclone-synthetic:1',
    FAKE_AUTO: auto, FAKE_B2: b2, FAKE_LOG: log,
  };
  const files = path => (existsSync(path) ? readdirSync(path).sort() : []);
  return {
    temp, parent, auto, state, b2, b2Env, log, env, files,
    dumps: path => files(path).filter(name => name.endsWith('.dump.gpg')),
    run: (changes = {}) => {
      const merged = { ...env, ...changes };
      for (const key of Object.keys(merged)) if (merged[key] === undefined) delete merged[key];
      return spawnSync('bash', [script], { env: merged, encoding: 'utf8' });
    },
    status: () => (existsSync(join(state, 'status.json')) ? JSON.parse(readFileSync(join(state, 'status.json'), 'utf8')) : null),
    logText: () => (existsSync(log) ? readFileSync(log, 'utf8') : ''),
    cleanup: () => rmSync(temp, { recursive: true, force: true }),
  };
}
