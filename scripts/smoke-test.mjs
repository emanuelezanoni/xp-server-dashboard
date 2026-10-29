import { spawn } from 'node:child_process';
import { mkdtemp, writeFile, rm, readFile, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import http from 'node:http';
import yaml from 'js-yaml';

const root = path.resolve(import.meta.dirname, '..');
const tmp = await mkdtemp(path.join(tmpdir(), 'xp-dashboard-smoke-'));
const configPath = path.join(tmp, 'services.yaml');
const backupDir = path.join(tmp, 'backups');
const port = String(19080 + Math.floor(Math.random() * 1000));
const upstreamPort = String(21080 + Math.floor(Math.random() * 1000));

const upstream = http.createServer((req, res) => {
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ ok: true, url: req.url, dashboard: req.headers['x-xp-dashboard'] }));
});
await new Promise((resolve) => upstream.listen(Number(upstreamPort), '127.0.0.1', resolve));

await writeFile(configPath, `title: Smoke Dashboard\nsubtitle: Test config\nservices:\n  - id: docs\n    name: Docs\n    url: http://127.0.0.1:65535\n    category: Test\n    proxy: false\n`);

const child = spawn(process.execPath, ['src/server.js'], {
  cwd: root,
  env: {
    ...process.env,
    PORT: port,
    SERVICES_CONFIG: configPath,
    CONFIG_BACKUP_DIR: backupDir,
    NODE_ENV: 'test',
    AUTH_USERNAME: 'smoke',
    AUTH_PASSWORD: 'secret',
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});

let output = '';
child.stdout.on('data', (chunk) => { output += chunk; });
child.stderr.on('data', (chunk) => { output += chunk; });

const base = `http://127.0.0.1:${port}`;
const authHeader = `Basic ${Buffer.from('smoke:secret').toString('base64')}`;

async function waitForServer() {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`${base}/api/health`);
      if (response.ok) return;
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`server did not become healthy. Output:\n${output}`);
}

async function expect(condition, message) {
  if (!condition) throw new Error(message);
}

async function api(url, options = {}) {
  const response = await fetch(`${base}${url}`, { headers: { 'Content-Type': 'application/json', authorization: authHeader, ...(options.headers || {}) }, ...options });
  const body = (response.headers.get('content-type') || '').includes('application/json') ? await response.json() : await response.text();
  if (!response.ok) throw new Error(typeof body === 'string' ? body : body.error || `HTTP ${response.status}`);
  return body;
}

try {
  await waitForServer();

  const health = await fetch(`${base}/api/health`).then((r) => r.json());
  await expect(health.ok === true, 'health endpoint did not return ok:true');

  const unauthorized = await fetch(`${base}/api/config`);
  await expect(unauthorized.status === 401, 'auth did not protect api/config');

  const unauthorizedWrite = await fetch(`${base}/api/admin/services`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: 'nope', name: 'Nope', url: 'http://127.0.0.1:1' }),
  });
  await expect(unauthorizedWrite.status === 401, 'auth did not protect write API');

  const cfg = await api('/api/config');
  await expect(cfg.title === 'Smoke Dashboard', 'config title mismatch');
  await expect(cfg.services?.length === 1, 'service list length mismatch');
  await expect(!('url' in cfg.services[0]), 'api/config leaked upstream url');
  await expect(cfg.writesEnabled === true, 'writes should be enabled when auth is configured');

  const redirect = await fetch(`${base}/go/docs`, { redirect: 'manual', headers: { authorization: authHeader } });
  await expect(redirect.status === 302, 'launcher did not redirect');
  await expect(redirect.headers.get('location') === 'http://127.0.0.1:65535', 'launcher redirect target mismatch');

  await api('/api/admin/services', {
    method: 'POST',
    body: JSON.stringify({ id: 'new-app', name: 'New App', url: `http://127.0.0.1:${upstreamPort}`, proxy: false, category: 'Test', icon: 'window' }),
  });
  let admin = await api('/api/admin/config');
  await expect(admin.services.length === 2, 'add service failed');
  await expect(admin.services.some((service) => service.url === `http://127.0.0.1:${upstreamPort}`), 'admin config should include url');

  await api('/api/admin/services/new-app', {
    method: 'PUT',
    body: JSON.stringify({ name: 'Renamed App', url: `http://127.0.0.1:${upstreamPort}`, proxy: true, path: '/proxy/new-app/', category: 'Test', icon: 'chart', accent: '#123abc' }),
  });
  admin = await api('/api/admin/config');
  await expect(admin.services.find((service) => service.id === 'new-app')?.proxy === true, 'edit service failed');

  const proxied = await fetch(`${base}/proxy/new-app/ping`, { headers: { authorization: authHeader } }).then((r) => r.json());
  await expect(proxied.ok === true && proxied.url === '/ping' && proxied.dashboard === 'xp-server-dashboard', 'dynamic proxy route failed');

  await api('/api/admin/services/reorder', { method: 'POST', body: JSON.stringify({ ids: ['new-app', 'docs'] }) });
  admin = await api('/api/admin/config');
  await expect(admin.services[0].id === 'new-app', 'reorder failed');

  const bad = await fetch(`${base}/api/admin/services`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', authorization: authHeader },
    body: JSON.stringify({ id: 'bad', name: 'Bad', url: 'file:///etc/passwd' }),
  });
  await expect(bad.status === 400, 'invalid URL write should fail');

  const duplicatePath = await fetch(`${base}/api/admin/services`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', authorization: authHeader },
    body: JSON.stringify({ id: 'dupe', name: 'Dupe', url: `http://127.0.0.1:${upstreamPort}`, proxy: true, path: '/proxy/new-app/' }),
  });
  await expect(duplicatePath.status === 400, 'duplicate proxy paths should fail atomically');
  admin = await api('/api/admin/config');
  await expect(admin.services.length === 2, 'failed duplicate write should not mutate config');

  await api('/api/admin/services/new-app', { method: 'DELETE' });
  admin = await api('/api/admin/config');
  await expect(admin.services.length === 1 && admin.services[0].id === 'docs', 'delete service failed');

  const persisted = yaml.load(await readFile(configPath, 'utf8'));
  await expect(persisted.services.length === 1 && persisted.services[0].id === 'docs', 'YAML persistence mismatch');
  const backups = await readdir(backupDir);
  await expect(backups.length >= 4, 'expected write backups to be created');

  console.log('smoke-test ok');
} finally {
  child.kill('SIGTERM');
  upstream.close();
  await rm(tmp, { recursive: true, force: true });
}
