// Shared helpers for the VPS operator tests. Disposable infrastructure only: every
// container is created here with a random name and removed strictly by that name.
import { randomBytes } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

export const repoRoot = resolve(import.meta.dirname, '../../..');
export const vpsDir = import.meta.dirname;
export const hasDocker = spawnSync('docker', ['version', '--format', '{{.Server.Version}}'], { stdio: 'ignore' }).status === 0;

// Windows-hosted shells cannot honour chmod; tests that depend on file modes skip there
// (they run unchanged in a Linux environment).
export function modesWork() {
  const dir = mkdtempSync(join(tmpdir(), 'shymkent-mode-probe-'));
  try {
    const file = join(dir, 'f');
    writeFileSync(file, 'x');
    chmodSync(file, 0o600);
    return (statSync(file).mode & 0o777) === 0o600;
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

export const skipReason = !hasDocker ? 'docker is not available' : (!modesWork() ? 'file modes are not honoured on this host' : false);

const docker = (args, options = {}) => spawnSync('docker', args, { encoding: 'utf8', ...options });

export async function withDisposablePg(fn) {
  const name = `shymkent-vps-test-${randomBytes(6).toString('hex')}`;
  const run = docker(['run', '-d', '--name', name, '--label', 'shymkent.vps-test=1',
    '-e', 'POSTGRES_PASSWORD=test-only-not-a-secret', '-e', 'POSTGRES_DB=shymkent', 'postgres:17-alpine']);
  if (run.status !== 0) throw new Error(`disposable PG failed to start: ${run.stderr}`);
  try {
    // The image's init server is socket-only; wait for the final server on TCP.
    let ready = false;
    for (let i = 0; i < 60 && !ready; i += 1) {
      ready = docker(['exec', name, 'psql', '-X', '-h', '127.0.0.1', '-U', 'postgres', '-d', 'shymkent', '-qAt', '-c', 'SELECT 1']).stdout?.trim() === '1';
      if (!ready) await new Promise((r) => setTimeout(r, 1000));
    }
    if (!ready) throw new Error('disposable PG did not become ready');
    const psql = (sql, { db = 'shymkent', user = 'postgres', check = true } = {}) => {
      const result = docker(['exec', '-i', name, 'psql', '-X', '-U', user, '-d', db, '-v', 'ON_ERROR_STOP=1', '-qAt'], { input: sql });
      if (check && result.status !== 0) throw new Error(`psql failed: ${result.stderr}`);
      return result;
    };
    return await fn({ name, psql });
  } finally {
    docker(['rm', '-f', '-v', name], { stdio: 'ignore' });
  }
}

// A 0700 directory with the three 0600 login password files, outside the repository.
export function makeSecrets() {
  const base = mkdtempSync(join(tmpdir(), 'shymkent-secrets-'));
  const dir = join(base, 'secrets');
  mkdirSync(dir, { mode: 0o700 });
  chmodSync(dir, 0o700);
  const file = (name, content) => { writeFileSync(join(dir, name), content, { mode: 0o600 }); chmodSync(join(dir, name), 0o600); };
  for (const name of ['api_password', 'ingest_password', 'retention_password']) file(name, randomBytes(24).toString('base64url') + '\n');
  return { dir, file, cleanup: () => rmSync(base, { recursive: true, force: true }) };
}

export function runScript(script, env = {}) {
  return spawnSync('bash', [join(vpsDir, script)], {
    env: { ...process.env, ...env }, encoding: 'utf8',
  });
}
