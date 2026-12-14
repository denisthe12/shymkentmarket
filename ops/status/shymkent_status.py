#!/usr/bin/env python3
"""Read-only status of the Shymkent Market server on one screen.

Run as root:  sudo python3 -I -B /usr/local/sbin/shymkent-status

Reads only: docker inspect/images, the image.env files (image tags, not secret), systemd unit
properties, sync run files, the mtime of sources/arbuz.json and arbuz/access-stop, the monitor
state file, the offsite backup's status.json and backup.env (image tag only), the last journal lines
of shymkent-monitor, GET http://127.0.0.1:18080/health/live, /health/ready and /api/dashboard
(snapshotAt only), df and /proc.
Never opens telegram.env, sync.env, b2.env or anything under /etc/shymkent/secrets; changes nothing.
Lines starting with "! " are warnings. Last line: RESULT=OK or RESULT=WARN n=<count>.
Exit 0 on OK, 1 on WARN, 2 on usage. Python stdlib only.
"""
import datetime as dt
import json
import os
import re
import socket
import subprocess
import sys
import time
import urllib.error
import urllib.request

API = 'http://127.0.0.1:18080'
CONTAINERS = ('shymkent-app-api-1', 'shymkent-app-frontend-1', 'shymkent-postgres')
IMAGE_ENVS = {'sync': '/etc/shymkent/sync/image.env', 'arbuz': '/etc/shymkent/sync/arbuz-image.env',
              'monitor': '/etc/shymkent/monitor/image.env', 'rclone': '/etc/shymkent/backup/backup.env'}
IMAGE_KEYS = {'sync': 'SYNC_IMAGE', 'arbuz': 'ARBUZ_IMAGE', 'monitor': 'MONITOR_IMAGE', 'rclone': 'RCLONE_IMAGE'}
TIMERS = ('shymkent-sync', 'shymkent-arbuz', 'shymkent-backup', 'shymkent-monitor', 'shymkent-report')
RUNS_DIR = '/var/lib/shymkent/sync/runs'
ARBUZ_FILE = '/var/lib/shymkent/sync/sources/arbuz.json'
ARBUZ_STOP = '/var/lib/shymkent/sync/arbuz/access-stop'
MONITOR_STATE = '/var/lib/shymkent/monitor/state/state.json'
BACKUP_STATUS = '/var/lib/shymkent/backup/state/status.json'
REBOOT_FLAG = '/var/run/reboot-required'
RUN_NAME = re.compile(r'^daily-\d{8}T\d{6}Z\.json$')
INSPECT = ('{{.Config.Image}}|{{.State.Status}}|{{if .State.Health}}{{.State.Health.Status}}{{end}}'
           '|{{.RestartCount}}|{{.State.StartedAt}}')
# Files this tool must never open, whatever a section asks for.
FORBIDDEN = ('telegram.env', 'sync.env', 'b2.env', '/etc/shymkent/secrets')

SNAPSHOT_MAX_AGE = 19 * 3600   # sync at 04:00 and 10:00 UTC: the longest gap (10:00 -> 04:00) is 18 h
DAILY_MAX_AGE = 19 * 3600
ARBUZ_MAX_AGE = 26 * 3600      # the scrape runs daily at 02:00 UTC
RUN_STUCK = 25 * 60
BACKUP_MAX_AGE = 26 * 3600     # the offsite backup runs daily at 03:30 UTC
MONITOR_MAX_AGE = 15 * 60      # timer every 5 min
DISK_WARN_PCT = 85
SHOWN_RUNS = 4
SYNC_EXIT = {1: 'not published', 3: 'published, some stores from the previous file',
             4: 'published, snapshot retention failed'}


def forbid(path):
    if any(f in path for f in FORBIDDEN):
        raise PermissionError('refusing to open a secret file')


class Host:
    """All I/O in one place, so tests can replace it."""

    def run(self, cmd, timeout=15):
        # TZ=UTC: systemctl and journalctl print times in UTC like the rest of the report.
        env = dict(os.environ, TZ='UTC', LC_ALL='C')
        try:
            p = subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                               universal_newlines=True, timeout=timeout, env=env)
            return p.returncode, p.stdout
        except FileNotFoundError:
            return 127, ''
        except subprocess.TimeoutExpired:
            return 124, ''

    def read(self, path):
        forbid(path)
        with open(path, encoding='utf-8') as f:
            return f.read(1 << 20)

    def listdir(self, path):
        return os.listdir(path)

    def exists(self, path):
        return os.path.exists(path)

    def mtime(self, path):
        try:
            return os.stat(path).st_mtime
        except OSError:
            return None

    def http(self, path, timeout=5):
        opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
        start = time.monotonic()
        try:
            with opener.open(urllib.request.Request(API + path, headers={'User-Agent': 'shymkent-status'}),
                             timeout=timeout) as resp:
                body, status = resp.read(8 << 20), resp.status
        except urllib.error.HTTPError as e:
            body, status = b'', e.code
            e.close()
        except (urllib.error.URLError, OSError) as e:
            return None, type(getattr(e, 'reason', e)).__name__, 0
        return status, body, int((time.monotonic() - start) * 1000)

    def now(self):
        return time.time()

    def euid(self):
        return os.geteuid()

    def hostname(self):
        return socket.gethostname()


class Report:
    def __init__(self):
        self.lines, self.warns = [], []

    def head(self, title):
        self.lines.append('')
        self.lines.append('== ' + title)

    def line(self, text):
        self.lines.append(text)

    def warn(self, text):
        self.lines.append('! ' + text)
        self.warns.append(text)


def parse_time(value):
    """ISO UTC string (2026-12-13T10:03:12.000Z, nanoseconds allowed) -> epoch seconds or None."""
    if not isinstance(value, str) or len(value) < 19:
        return None
    try:
        t = dt.datetime.strptime(value[:19], '%Y-%m-%dT%H:%M:%S')
    except ValueError:
        return None
    return t.replace(tzinfo=dt.timezone.utc).timestamp()


def utc(ts):
    return dt.datetime.fromtimestamp(ts, dt.timezone.utc).strftime('%Y-%m-%d %H:%MZ')


def age(seconds):
    s = max(0, int(seconds))
    if s < 3600:
        return '%dm' % (s // 60)
    if s < 86400:
        return '%dh%02dm' % (s // 3600, s % 3600 // 60)
    return '%dd%02dh' % (s // 86400, s % 86400 // 3600)


def systemd_props(h, unit, *props):
    cmd = ['systemctl', 'show', unit]
    for p in props:
        cmd += ['-p', p]
    rc, out = h.run(cmd)
    if rc != 0:
        return None
    vals = {}
    for line in out.splitlines():
        k, sep, v = line.partition('=')
        if sep:
            vals[k] = v.strip()
    return vals


def section_api(h, r):
    r.head('API')
    for name in CONTAINERS:
        rc, out = h.run(['docker', 'inspect', name, '--format', INSPECT])
        if rc != 0 or not out.strip():
            r.warn('container %s not found (docker rc=%d)' % (name, rc))
            continue
        image, state, health, restarts, started = (out.strip().split('|') + [''] * 5)[:5]
        r.line('%s state=%s health=%s restarts=%s started=%s' % (
            name, state, health or '-', restarts, started[:16].replace('T', ' ') + 'Z'))
        if state != 'running':
            r.warn('%s state=%s' % (name, state))
        if health and health != 'healthy':
            r.warn('%s health=%s' % (name, health))
        if restarts not in ('0', ''):
            r.warn('%s restarted %s times' % (name, restarts))
    for path in ('/health/live', '/health/ready'):
        status, _, ms = h.http(path)
        r.line('%s %s %dms' % (path, status if status is not None else 'error', ms))
        if status != 200:
            r.warn('%s answered %s' % (path, status if status is not None else 'no connection'))
    status, body, _ = h.http('/api/dashboard')
    snap = None
    if status == 200:
        try:
            snap = parse_time(json.loads(body)['summary']['snapshotAt'])
        except (ValueError, KeyError, TypeError):
            snap = None
    if snap is None:
        r.warn('snapshotAt not available from /api/dashboard (status %s)' % status)
    else:
        a = h.now() - snap
        r.line('snapshot=%s age=%s' % (utc(snap), age(a)))
        if a > SNAPSHOT_MAX_AGE:
            r.warn('published snapshot is %s old' % age(a))


def section_images(h, r):
    r.head('Images')
    rc, out = h.run(['docker', 'images', '--format', '{{.Repository}}:{{.Tag}}'])
    loaded = set(out.split()) if rc == 0 else None
    if loaded is None:
        r.warn('docker images failed')
    for name, path in IMAGE_ENVS.items():
        want = ''
        try:
            for line in h.read(path).splitlines():
                key, _, value = line.partition('=')
                if key.strip() == IMAGE_KEYS[name]:
                    want = value.strip().strip('"\'')
        except OSError:
            r.warn('%s image.env unreadable (run with sudo)' % name)
            continue
        if not want:
            r.warn('%s image.env has no %s' % (name, IMAGE_KEYS[name]))
            continue
        r.line('%s image=%s' % (name, want))
        if loaded is not None and want not in loaded:
            r.warn('%s image %s is not loaded' % (name, want))


def section_timers(h, r):
    r.head('Timers')
    for name in TIMERS:
        t = systemd_props(h, name + '.timer', 'ActiveState', 'LastTriggerUSec', 'NextElapseUSecRealtime')
        s = systemd_props(h, name + '.service', 'ActiveState', 'Result', 'ExecMainStatus')
        if t is None or s is None:
            r.warn('%s: systemctl show failed' % name)
            continue
        r.line('%s timer=%s last=%s next=%s service=%s result=%s exit=%s' % (
            name, t.get('ActiveState', '?'), t.get('LastTriggerUSec') or '-', t.get('NextElapseUSecRealtime') or '-',
            s.get('ActiveState', '?'), s.get('Result', '?'), s.get('ExecMainStatus', '?')))
        if t.get('ActiveState') != 'active':
            r.warn('%s.timer is %s' % (name, t.get('ActiveState', 'unknown')))
        if s.get('Result') not in ('success', None):
            r.warn('%s.service result=%s' % (name, s.get('Result')))


def read_runs(h):
    try:
        names = [n for n in h.listdir(RUNS_DIR) if RUN_NAME.match(n)]
    except OSError:
        return None
    runs = []
    for n in names:
        try:
            v = json.loads(h.read(RUNS_DIR + '/' + n))
        except (OSError, ValueError):
            continue
        if isinstance(v, dict) and v.get('kind') == 'daily' and parse_time(v.get('startedAt')):
            runs.append(v)
    return sorted(runs, key=lambda v: parse_time(v['startedAt']), reverse=True)


def run_line(v):
    start, fin = parse_time(v.get('startedAt')), parse_time(v.get('finishedAt'))
    took = age(fin - start) if start and fin else '-'
    stores = v.get('stores') if isinstance(v.get('stores'), dict) else {}
    parts = ['daily %s %s exit=%s' % (utc(start), v.get('status'), v.get('exitCode'))]
    if 'published' in v:
        parts.append('published=%s' % str(v.get('published')).lower())
    parts.append('took=%s' % took)
    parts.append(' '.join('%s=%s' % (k, stores[k]) for k in sorted(stores)))
    if v.get('stale'):
        parts.append('stale=%s' % ','.join(v['stale']))
    if v.get('retention') is not None:
        parts.append('retention=%s' % v.get('retention'))
    return ' '.join(p for p in parts if p)


def section_sync(h, r):
    r.head('Sync')
    runs = read_runs(h)
    if runs is None:
        r.warn('run files unreadable in %s' % RUNS_DIR)
        return
    for v in runs[:SHOWN_RUNS]:
        r.line(run_line(v))
    if not runs:
        r.warn('no daily run file')
        return
    last = runs[0]
    started = parse_time(last.get('startedAt'))
    code = last.get('exitCode')
    if last.get('status') == 'running':
        if h.now() - started > RUN_STUCK:
            r.warn('daily run started %s is still running after %s' % (utc(started), age(h.now() - started)))
    elif code != 0:
        r.warn('last daily exit=%s (%s)' % (code, SYNC_EXIT.get(code, 'failed')))
    if h.now() - started > DAILY_MAX_AGE:
        r.warn('no daily run for %s' % age(h.now() - started))


def section_arbuz(h, r):
    r.head('Arbuz')
    stopped = h.mtime(ARBUZ_STOP) is not None
    m = h.mtime(ARBUZ_FILE)
    if m is None:
        r.warn('arbuz.json not found')
    else:
        a = h.now() - m
        r.line('arbuz.json updated %s age=%s' % (utc(m), age(a)))
        if a > ARBUZ_MAX_AGE:
            r.warn('arbuz.json is %s old' % age(a))
    r.line('access-stop=%s' % ('present' if stopped else 'absent'))
    if stopped:
        r.warn('arbuz access-stop mark is present: the scrape is stopped until the Owner removes it')


def section_backup(h, r):
    r.head('Backup')
    try:
        s = json.loads(h.read(BACKUP_STATUS))
        if s['version'] != 1:
            raise ValueError
        success, failed, missing = s['lastSuccessAt'], s['lastFailureAt'], s['missing']
        counts = '/'.join('%d' % s['counts'][layer] for layer in ('daily', 'weekly', 'monthly'))
        done, broke = parse_time(success), parse_time(failed)
        if (success is not None and done is None) or (failed is not None and broke is None) or not isinstance(missing, int):
            raise ValueError
    except (OSError, ValueError, KeyError, TypeError):
        r.warn('backup status unreadable (%s)' % BACKUP_STATUS)
        return
    when = '-' if done is None else '%s (%s ago)' % (utc(done), age(h.now() - done))
    r.line('last=%s file=%s counts=%s missing=%d' % (when, s.get('lastFile') or '-', counts, missing))
    newer = broke is not None and (done is None or broke > done)
    if missing > 0:
        r.warn('backup: %d copies missing in B2' % missing)
    if newer:
        r.warn('backup failed: %s' % s.get('lastFailure'))
    if done is None:
        if not newer:
            r.warn('backup has never succeeded')
    elif h.now() - done > BACKUP_MAX_AGE:
        r.warn('backup has not succeeded for %s' % age(h.now() - done))
    elif done > h.now():
        r.warn('backup success time is in the future (%s)' % utc(done))


def section_monitor(h, r):
    r.head('Monitor')
    try:
        s = json.loads(h.read(MONITOR_STATE))
        phase, failures, last, queue = s['phase'], s.get('failures'), s.get('lastUTC'), s.get('queue', [])
        if not isinstance(queue, list):
            raise ValueError
    except (OSError, ValueError, KeyError, TypeError):
        r.warn('monitor state unreadable (%s)' % MONITOR_STATE)
    else:
        when = '-' if last is None else '%s (%s ago)' % (utc(last / 1000), age(h.now() - last / 1000))
        r.line('phase=%s failures=%s last=%s queued=%d' % (phase, failures, when, len(queue)))
        if phase != 'OK':
            r.warn('monitor phase=%s' % phase)
        if queue:
            r.warn('monitor has %d undelivered alert(s)' % len(queue))
        if last is None or h.now() - last / 1000 > MONITOR_MAX_AGE:
            r.warn('monitor has not run for %s' % ('ever' if last is None else age(h.now() - last / 1000)))
    # The monitor prints one JSON line per run; systemd adds Started/Finished lines around it.
    rc, out = h.run(['journalctl', '-u', 'shymkent-monitor.service', '-n', '20', '-o', 'cat', '--no-pager'])
    lines = [l.strip() for l in out.splitlines() if l.strip().startswith('{')] if rc == 0 else []
    if lines:
        r.line('last output: ' + lines[-1][:200])


def section_host(h, r):
    r.head('Host')
    try:
        up = float(h.read('/proc/uptime').split()[0])
        load = ' '.join(h.read('/proc/loadavg').split()[:3])
        mem = {}
        for line in h.read('/proc/meminfo').splitlines():
            k, _, v = line.partition(':')
            mem[k] = int(v.split()[0]) if v.split() else 0
        r.line('uptime=%s load=%s mem_available=%dM/%dM' % (
            age(up), load, mem.get('MemAvailable', 0) // 1024, mem.get('MemTotal', 0) // 1024))
    except (OSError, ValueError, IndexError):
        r.warn('/proc unreadable')
    rc, out = h.run(['df', '-P', '-h', '/', '/var/lib/docker'])
    seen = set()
    for line in out.splitlines()[1:] if rc in (0, 1) else []:
        f = line.split()
        if len(f) < 6 or f[0] in seen:
            continue
        seen.add(f[0])
        r.line('disk %s used=%s size=%s avail=%s' % (f[5], f[4], f[1], f[3]))
        try:
            if int(f[4].rstrip('%')) >= DISK_WARN_PCT:
                r.warn('disk %s is %s full' % (f[5], f[4]))
        except ValueError:
            pass
    if not seen:
        r.warn('df failed')
    if h.exists(REBOOT_FLAG):
        r.warn('reboot required')


SECTIONS = (section_api, section_images, section_timers, section_sync, section_arbuz, section_backup,
            section_monitor, section_host)


def build(h):
    r = Report()
    r.line('SHYMKENT_STATUS host=%s at=%s' % (h.hostname(), utc(h.now())))
    if h.euid() != 0:
        r.warn('not root: run with sudo, some sections will be incomplete')
    for section in SECTIONS:
        try:
            section(h, r)
        except Exception as e:  # one broken section must not hide the others
            r.warn('%s crashed: %s' % (section.__name__, type(e).__name__))
    r.line('')
    if r.warns:
        r.line('== Warnings')
        for w in list(r.warns):
            r.line('- ' + w)
        r.line('RESULT=WARN n=%d' % len(r.warns))
    else:
        r.line('RESULT=OK')
    return r


def main(argv, host=None):
    if argv:
        print('usage: sudo python3 -I -B /usr/local/sbin/shymkent-status', file=sys.stderr)
        return 2
    r = build(host or Host())
    print('\n'.join(r.lines))
    return 1 if r.warns else 0


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))
