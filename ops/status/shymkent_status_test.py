import io
import json
import re
import unittest
from contextlib import redirect_stdout

import shymkent_status as s

NOW = s.parse_time('2026-12-13T11:00:00Z')
IMG = {'sync': 'shymkent-sync:20261209-5c1eef1175f6', 'arbuz': 'shymkent-arbuz:20261210-aa11bb22cc33',
       'monitor': 'shymkent-monitor:20261213-0123456789ab', 'rclone': 'shymkent-rclone:1.0.0'}
KEYS = {'sync': 'SYNC_IMAGE', 'arbuz': 'ARBUZ_IMAGE', 'monitor': 'MONITOR_IMAGE', 'rclone': 'RCLONE_IMAGE'}
SECRET_FRAGMENTS = ('telegram.env', 'sync.env', 'b2.env', '/etc/shymkent/secrets')
BACKUP_NAME = 'shymkent-20261213T033000Z-0000000a.dump.gpg'


def backup_status(**over):
    status = {'version': 1, 'lastSuccessAt': '2026-12-13T03:30:00Z', 'lastFile': BACKUP_NAME, 'lastBytes': 22000000,
              'lastFailureAt': None, 'lastFailure': None, 'counts': {'daily': 14, 'weekly': 8, 'monthly': 12},
              'missing': 0, 'ledger': {'daily': [], 'weekly': [], 'monthly': []}}
    status.update(over)
    return json.dumps(status)


def run_file(start, exit_code=0, status='finished', kind='daily'):
    return json.dumps({
        'version': 1, 'kind': kind, 'startedAt': start,
        'finishedAt': None if status == 'running' else start[:14] + '03:05Z',
        'status': status, 'exitCode': None if status == 'running' else exit_code, 'published': exit_code != 1,
        'stores': {'MAGNUM': 0, 'GRAMAD': 0, 'FMART': 0, 'ARBUZ': 0}, 'stale': [], 'retention': 'ok',
        'skippedUnmapped': {'ARBUZ': 61}})


class FakeHost:
    """A healthy server; tests change single fields to break one thing."""

    def __init__(self):
        self.files = {
            s.IMAGE_ENVS[k]: '%s=%s\n' % (KEYS[k], IMG[k]) for k in IMG}
        self.files.update({
            s.RUNS_DIR + '/daily-20261213T040003Z.json': run_file('2026-12-13T04:00:03Z'),
            s.RUNS_DIR + '/daily-20261213T100009Z.json': run_file('2026-12-13T10:00:09Z'),
            s.RUNS_DIR + '/daily-20261212T100004Z.json': run_file('2026-12-12T10:00:04Z'),
            s.RUNS_DIR + '/daily-20261212T040004Z.json': run_file('2026-12-12T04:00:04Z'),
            s.RUNS_DIR + '/daily-20261211T100004Z.json': run_file('2026-12-11T10:00:04Z'),
            s.RUNS_DIR + '/notes.txt': 'ignored',
            s.BACKUP_STATUS: backup_status(),
            s.MONITOR_STATE: json.dumps({'version': 2, 'phase': 'OK', 'failures': 0,
                                         'lastUTC': int((NOW - 120) * 1000), 'queue': []}),
            '/proc/uptime': '864000.5 100.0\n',
            '/proc/loadavg': '0.12 0.20 0.18 1/200 999\n',
            '/proc/meminfo': 'MemTotal:        4028000 kB\nMemAvailable:    2014000 kB\n',
        })
        self.inspect = {c: '%s|running|healthy|0|2026-12-09T13:41:02.123456789Z\n' % c for c in s.CONTAINERS}
        self.inspect['shymkent-postgres'] = 'postgres:16|running||0|2026-12-01T08:00:00Z\n'
        self.images = list(IMG.values()) + ['shymkent-api:x']
        self.http_status = {'/health/live': 200, '/health/ready': 200, '/api/dashboard': 200}
        self.snapshot = '2026-12-13T10:03:12.000Z'
        self.mtimes = {s.ARBUZ_FILE: NOW - 8 * 3600}
        self.df = ('Filesystem Size Used Avail Use% Mounted on\n'
                   '/dev/vda1 40G 18G 22G 45% /\n/dev/vda1 40G 18G 22G 45% /\n')
        self.timer_state = {t: 'active' for t in s.TIMERS}
        self.service_result = {t: 'success' for t in s.TIMERS}
        self.root = True
        self.reboot = False
        self.read_paths = []
        self.commands = []

    def run(self, cmd, timeout=15):
        self.commands.append(cmd)
        if cmd[:2] == ['docker', 'inspect']:
            out = self.inspect.get(cmd[2], '')
            return (0, out) if out else (1, '')
        if cmd[:2] == ['docker', 'images']:
            return 0, '\n'.join(self.images) + '\n'
        if cmd[:2] == ['systemctl', 'show']:
            name = re.sub(r'\.(timer|service)$', '', cmd[2])
            if cmd[2].endswith('.timer'):
                return 0, ('ActiveState=%s\nLastTriggerUSec=Sun 2026-12-13 10:00:00 UTC\n'
                           'NextElapseUSecRealtime=Mon 2026-12-14 04:00:00 UTC\n' % self.timer_state[name])
            return 0, 'ActiveState=inactive\nResult=%s\nExecMainStatus=0\n' % self.service_result[name]
        if cmd[0] == 'journalctl' and 'shymkent-monitor.service' in cmd:
            return 0, ('Starting shymkent-monitor.service - Shymkent Market API monitor...\n'
                       '{"outcome":"OK","reason":"probe_complete","queued":0}\n'
                       'Finished shymkent-monitor.service.\n')
        if cmd[0] == 'df':
            return 0, self.df
        return 127, ''

    def read(self, path):
        self.read_paths.append(path)
        if path not in self.files:
            raise FileNotFoundError(path)
        return self.files[path]

    def listdir(self, path):
        prefix = path + '/'
        names = [p[len(prefix):] for p in self.files if p.startswith(prefix)]
        if not names:
            raise FileNotFoundError(path)
        return names

    def exists(self, path):
        return (self.reboot and path == s.REBOOT_FLAG) or path in self.mtimes and path == s.ARBUZ_STOP

    def mtime(self, path):
        return self.mtimes.get(path)

    def http(self, path, timeout=5):
        status = self.http_status[path]
        if status is None:
            return None, 'ConnectionRefusedError', 0
        dashboard = {'summary': {'canonicalProducts': 9000, 'stores': 4, 'matchedAcrossStores': 800,
                                 'snapshotAt': self.snapshot}, 'priceSpreads': [], 'locations': [], 'baskets': []}
        body = json.dumps(dashboard).encode() if path == '/api/dashboard' else b'{"status":"ok"}'
        return status, body, 7

    def now(self):
        return NOW

    def euid(self):
        return 0 if self.root else 1000

    def hostname(self):
        return 'shymkent-host'


def report(host):
    out = io.StringIO()
    with redirect_stdout(out):
        code = s.main([], host)
    return code, out.getvalue()


def warnings(text):
    return [l[2:] for l in text.splitlines() if l.startswith('! ')]


class StatusTests(unittest.TestCase):
    def one_warning(self, host, pattern):
        code, text = report(host)
        w = warnings(text)
        self.assertEqual(code, 1, text)
        self.assertEqual(len(w), 1, text)
        self.assertRegex(w[0], pattern)
        self.assertTrue(text.rstrip().endswith('RESULT=WARN n=1'), text)

    def test_healthy_server_is_ok(self):
        code, text = report(FakeHost())
        self.assertEqual(code, 0, text)
        self.assertEqual(warnings(text), [])
        self.assertTrue(text.rstrip().endswith('RESULT=OK'))
        for head in ('== API', '== Images', '== Timers', '== Sync', '== Arbuz', '== Backup', '== Monitor', '== Host'):
            self.assertIn(head, text)

    def test_unhealthy_container(self):
        h = FakeHost()
        h.inspect['shymkent-app-api-1'] = 'img|running|unhealthy|0|2026-12-09T13:41:02Z\n'
        self.one_warning(h, 'shymkent-app-api-1 health=unhealthy')

    def test_container_restarts_and_missing(self):
        h = FakeHost()
        h.inspect['shymkent-app-frontend-1'] = 'img|running|healthy|3|2026-12-09T13:41:02Z\n'
        self.one_warning(h, 'shymkent-app-frontend-1 restarted 3 times')
        h = FakeHost()
        h.inspect['shymkent-postgres'] = ''
        self.one_warning(h, 'container shymkent-postgres not found')

    def test_ready_503(self):
        h = FakeHost()
        h.http_status['/health/ready'] = 503
        self.one_warning(h, '/health/ready answered 503')

    def test_old_snapshot(self):
        h = FakeHost()
        h.snapshot = '2026-12-12T14:00:00.000Z'
        self.one_warning(h, 'published snapshot is 21h00m old')

    def test_snapshot_just_inside_limit_is_ok(self):
        h = FakeHost()
        h.snapshot = '2026-12-12T15:50:00.000Z'  # 19h10m: the 10:00 to 05:00 UTC gap plus a run
        self.assertEqual(report(h)[0], 0)

    def test_image_tag_not_loaded(self):
        h = FakeHost()
        h.images = [i for i in h.images if i != IMG['monitor']]
        self.one_warning(h, 'monitor image shymkent-monitor:20261213-0123456789ab is not loaded')

    def test_image_env_unreadable(self):
        h = FakeHost()
        del h.files[s.IMAGE_ENVS['arbuz']]
        self.one_warning(h, 'arbuz image.env unreadable')

    def test_timer_not_active(self):
        h = FakeHost()
        h.timer_state['shymkent-arbuz'] = 'inactive'
        self.one_warning(h, 'shymkent-arbuz.timer is inactive')

    def test_last_run_code_3(self):
        h = FakeHost()
        h.files[s.RUNS_DIR + '/daily-20261213T100009Z.json'] = run_file('2026-12-13T10:00:09Z', exit_code=3)
        self.one_warning(h, 'last daily exit=3')

    def test_no_run_for_20_hours(self):
        h = FakeHost()
        for k in list(h.files):
            if k.startswith(s.RUNS_DIR + '/daily-20261213T1'):
                del h.files[k]
        h.files[s.RUNS_DIR + '/daily-20261213T040003Z.json'] = run_file('2026-12-12T14:00:00Z')
        self.one_warning(h, 'no daily run for 21h00m')

    def test_sync_gap_of_19_hours_is_normal(self):
        h = FakeHost()
        h.files = {k: v for k, v in h.files.items() if not k.startswith(s.RUNS_DIR + '/')}
        h.files[s.RUNS_DIR + '/daily-20261212T100000Z.json'] = run_file('2026-12-12T15:50:00Z')
        self.assertEqual(report(h)[0], 0)

    def test_stuck_run(self):
        h = FakeHost()
        h.files[s.RUNS_DIR + '/daily-20261213T100009Z.json'] = run_file('2026-12-13T10:20:00Z', status='running')
        self.one_warning(h, 'still running after 40m')

    def test_only_four_runs_shown(self):
        _, text = report(FakeHost())
        self.assertEqual(len([l for l in text.splitlines() if l.startswith('daily ')]), 4)

    def test_arbuz_stop_mark(self):
        h = FakeHost()
        h.mtimes[s.ARBUZ_STOP] = NOW - 100
        self.one_warning(h, 'access-stop')

    def test_arbuz_old_file(self):
        h = FakeHost()
        h.mtimes[s.ARBUZ_FILE] = NOW - 27 * 3600
        self.one_warning(h, 'arbuz.json is 1d03h old')

    def test_arbuz_missing_file(self):
        h = FakeHost()
        h.mtimes = {}
        self.one_warning(h, 'arbuz.json not found')

    def backup(self, **over):
        h = FakeHost()
        h.files[s.BACKUP_STATUS] = backup_status(**over)
        return h

    def test_backup_line(self):
        _, text = report(FakeHost())
        self.assertIn('last=2026-12-13 03:30Z (7h30m ago) file=%s counts=14/8/12 missing=0' % BACKUP_NAME, text)

    def test_backup_still_accumulating_is_ok(self):
        self.assertEqual(report(self.backup(counts={'daily': 1, 'weekly': 1, 'monthly': 1}))[0], 0)

    def test_backup_copies_missing(self):
        self.one_warning(self.backup(missing=2), 'backup: 2 copies missing in B2')

    def test_backup_too_old(self):
        self.one_warning(self.backup(lastSuccessAt='2026-12-12T03:30:00Z'), 'backup has not succeeded for 1d07h')

    def test_backup_failure_after_success(self):
        self.one_warning(self.backup(lastFailureAt='2026-12-13T03:31:00Z', lastFailure='upload'), 'backup failed: upload')

    def test_backup_old_failure_is_history(self):
        self.assertEqual(report(self.backup(lastFailureAt='2026-12-12T03:31:00Z', lastFailure='upload'))[0], 0)

    def test_backup_never_succeeded(self):
        self.one_warning(self.backup(lastSuccessAt=None, lastFile=None), 'backup has never succeeded')
        self.one_warning(self.backup(lastSuccessAt=None, lastFile=None, lastFailureAt='2026-12-13T03:31:00Z',
                                     lastFailure='dump'), 'backup failed: dump')

    def test_backup_success_from_the_future(self):
        self.one_warning(self.backup(lastSuccessAt='2026-12-14T03:30:00Z'), 'backup success time is in the future')

    def test_backup_status_unreadable(self):
        h = FakeHost()
        del h.files[s.BACKUP_STATUS]
        self.one_warning(h, 'backup status unreadable')
        for broken in ('{', '[]', json.dumps({'version': 1}), backup_status(counts=None), backup_status(missing='0'),
                       backup_status(lastSuccessAt='yesterday')):
            h = FakeHost()
            h.files[s.BACKUP_STATUS] = broken
            self.one_warning(h, 'backup status unreadable')

    def test_monitor_not_run_for_15_minutes(self):
        h = FakeHost()
        h.files[s.MONITOR_STATE] = json.dumps({'version': 2, 'phase': 'OK', 'failures': 0,
                                               'lastUTC': int((NOW - 1000) * 1000), 'queue': []})
        self.one_warning(h, 'monitor has not run for 16m')

    def test_monitor_queue_not_empty(self):
        h = FakeHost()
        h.files[s.MONITOR_STATE] = json.dumps({'version': 2, 'phase': 'OK', 'failures': 0,
                                               'lastUTC': int((NOW - 60) * 1000),
                                               'queue': [{'id': 'a' * 32, 'type': 'incident_opened', 'atUTC': 1, 'attempts': 1}]})
        self.one_warning(h, 'monitor has 1 undelivered alert')

    def test_disk_90_percent(self):
        h = FakeHost()
        h.df = 'Filesystem Size Used Avail Use% Mounted on\n/dev/vda1 40G 36G 4G 90% /\n'
        self.one_warning(h, 'disk / is 90% full')

    def test_one_broken_section_does_not_hide_the_others(self):
        h = FakeHost()
        h.http = lambda *a, **k: (_ for _ in ()).throw(RuntimeError('boom'))
        code, text = report(h)
        self.assertEqual(code, 1)
        self.assertEqual(len(warnings(text)), 1)
        self.assertIn('section_api crashed: RuntimeError', warnings(text)[0])
        self.assertIn('== Monitor', text)
        self.assertIn('== Host', text)

    def test_not_root_is_a_warning(self):
        h = FakeHost()
        h.root = False
        self.one_warning(h, 'not root')

    def test_usage(self):
        self.assertEqual(s.main(['--x'], FakeHost()), 2)

    def test_never_reads_secret_files(self):
        h = FakeHost()
        report(h)
        paths = h.read_paths + [' '.join(c) for c in h.commands]
        for p in paths:
            for frag in SECRET_FRAGMENTS:
                self.assertNotIn(frag, p)
        # the real host refuses these paths even if a section asked for them
        real = s.Host()
        for frag in SECRET_FRAGMENTS:
            with self.assertRaises(PermissionError):
                real.read('/etc/shymkent/monitor/' + frag.split('/')[-1] if frag.endswith('.env') else frag + '/x')

    def test_constants_match_the_design(self):
        self.assertEqual(s.API, 'http://127.0.0.1:18080')
        self.assertEqual(s.CONTAINERS, ('shymkent-app-api-1', 'shymkent-app-frontend-1', 'shymkent-postgres'))
        self.assertEqual(s.TIMERS, ('shymkent-sync', 'shymkent-arbuz', 'shymkent-backup', 'shymkent-monitor',
                                    'shymkent-report'))
        self.assertEqual(s.IMAGE_ENVS['rclone'], '/etc/shymkent/backup/backup.env')
        self.assertEqual(s.IMAGE_KEYS['rclone'], 'RCLONE_IMAGE')
        self.assertIn('b2.env', s.FORBIDDEN)
        self.assertEqual(s.BACKUP_STATUS, '/var/lib/shymkent/backup/state/status.json')
        self.assertEqual(s.BACKUP_MAX_AGE, 26 * 3600)
        names = [f.__name__ for f in s.SECTIONS]
        self.assertEqual(names[names.index('section_arbuz') + 1], 'section_backup')
        self.assertEqual((s.SNAPSHOT_MAX_AGE, s.DAILY_MAX_AGE, s.ARBUZ_MAX_AGE, s.MONITOR_MAX_AGE, s.DISK_WARN_PCT),
                         (20 * 3600, 20 * 3600, 26 * 3600, 15 * 60, 85))


if __name__ == '__main__':
    unittest.main()
