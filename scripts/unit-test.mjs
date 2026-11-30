import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { ConfigStore } from '../src/config-store.js';
import { findProxiedService } from '../src/proxy-router.js';
import { createAuth } from '../src/auth.js';
import { createStatusMonitor } from '../src/status.js';

// Proxy matching: segment boundary + longest prefix wins.
const services = [
  { id: 'a', proxy: true, path: '/proxy/a/' },
  { id: 'ab', proxy: true, path: '/proxy/a/b/' },
  { id: 'off', proxy: false, path: '/proxy/off/' },
];
assert.equal(findProxiedService(services, '/proxy/a/x').id, 'a');
assert.equal(findProxiedService(services, '/proxy/a/b/x').id, 'ab', 'longest path must win');
assert.equal(findProxiedService(services, '/proxy/a').id, 'a', 'bare path matches for redirect');
assert.equal(findProxiedService(services, '/proxy/ax/y'), null, 'must not match across segment boundary');
assert.equal(findProxiedService(services, '/proxy/off/x'), null, 'non-proxied services never match');

// Auth: lockout after repeated failures, constant-time compare accepts only exact credentials.
const auth = createAuth({ username: 'u', password: 'p' });
const bad = `Basic ${Buffer.from('u:nope').toString('base64')}`;
const good = `Basic ${Buffer.from('u:p').toString('base64')}`;
const upgradeReq = (authorization) => ({ headers: { authorization }, socket: { remoteAddress: '203.0.113.9' } });
assert.equal(auth.checkUpgrade(upgradeReq(good)), true);
for (let i = 0; i < 10; i += 1) assert.equal(auth.checkUpgrade(upgradeReq(bad)), false);
assert.equal(auth.checkUpgrade(upgradeReq(good)), false, 'locked out client is rejected even with valid credentials');
assert.equal(createAuth({}).checkUpgrade(upgradeReq(undefined)), true, 'no auth configured means open (writes stay locked)');
assert.equal(createAuth({}).writesEnabled, false);

// Backups: only the newest BACKUP_KEEP survive, and the config stays writable.
const tmp = await mkdtemp(path.join(tmpdir(), 'xp-dashboard-unit-'));
try {
  const configPath = path.join(tmp, 'services.yaml');
  await writeFile(configPath, 'services: []\n');
  const store = new ConfigStore({ configPath, backupKeep: 3 });
  await store.prepare();
  assert.equal(store.writable, true);
  await store.load();
  for (let i = 0; i < 6; i += 1) {
    await store.save({ title: `T${i}`, services: [] }, { reason: `n${i}` });
    await new Promise((resolve) => setTimeout(resolve, 1100));
  }
  const kept = await readdir(path.join(tmp, 'backups'));
  assert.equal(kept.length, 3, 'backup rotation should keep exactly BACKUP_KEEP files');

  // Missing catalog is seeded from the example file.
  const seeded = path.join(tmp, 'nested', 'fresh.yaml');
  const seed = new ConfigStore({ configPath: seeded, seedPath: configPath });
  await seed.prepare();
  await seed.load();
  assert.equal(seed.get().services.length, 0);

  // Missing catalog without seed is a clear error.
  await assert.rejects(() => new ConfigStore({ configPath: path.join(tmp, 'none.yaml') }).prepare(), /Config file not found/);
} finally {
  await rm(tmp, { recursive: true, force: true });
}

// Status monitor: 2xx/4xx = up, 5xx/refused = down.
const upstream = http.createServer((req, res) => { res.statusCode = req.url === '/broken' ? 503 : req.url === '/locked' ? 401 : 200; res.end('x'); });
await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));
const base = `http://127.0.0.1:${upstream.address().port}`;
const monitorServices = [
  { id: 'ok', url: base, statusPath: null },
  { id: 'locked', url: base, statusPath: '/locked' },
  { id: 'broken', url: base, statusPath: '/broken' },
  { id: 'dead', url: 'http://127.0.0.1:1', statusPath: null },
];
const monitor = createStatusMonitor({ get: () => ({ services: monitorServices }) }, { timeoutMs: 1000 });
assert.equal(monitor.snapshot().status.ok.state, 'unknown', 'before first probe state is unknown');
await monitor.refresh();
const { status } = monitor.snapshot();
assert.deepEqual([status.ok.state, status.locked.state, status.broken.state, status.dead.state], ['up', 'up', 'down', 'down']);
upstream.close();

// A TLS certificate error means a server answered: self-signed admin UIs count as up; other errors stay down.
const realFetch = globalThis.fetch;
try {
  const failWith = (code) => async () => { throw Object.assign(new TypeError('fetch failed'), { cause: { code } }); };
  globalThis.fetch = failWith('DEPTH_ZERO_SELF_SIGNED_CERT');
  assert.equal((await monitor.probe({ url: 'https://self-signed.invalid' })).state, 'up');
  globalThis.fetch = failWith('ECONNREFUSED');
  assert.equal((await monitor.probe({ url: 'https://refused.invalid' })).state, 'down');
} finally {
  globalThis.fetch = realFetch;
}

console.log('unit-test ok');
