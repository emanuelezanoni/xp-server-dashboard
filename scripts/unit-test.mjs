import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { ConfigStore, normalizeIcon, normalizeService } from '../src/config-store.js';
import { parseDockerHost, summarizeContainer, resolveSharedNetworks, matchContainer, suggestService, imageBase, createDockerClient } from '../src/docker.js';
import { createIconStore, resolveSlug, normalizeSvg } from '../src/icons.js';
import { findProxiedService } from '../src/proxy-router.js';
import { createAuth, trustProxySetting } from '../src/auth.js';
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

assert.equal(trustProxySetting(''), false);
assert.equal(trustProxySetting('false'), false);
assert.equal(trustProxySetting('true'), true);
assert.equal(trustProxySetting('uniquelocal'), 'uniquelocal');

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

// Icons: built-ins, slugs and safe URLs pass; anything that could break out of an attribute does not.
assert.equal(normalizeIcon('media'), 'media');
assert.equal(normalizeIcon('adguard-home'), 'adguard-home');
assert.equal(normalizeIcon('https://example.com/a.png'), 'https://example.com/a.png');
assert.equal(normalizeIcon('/assets/clippy.png'), '/assets/clippy.png');
assert.equal(normalizeIcon('javascript:alert(1)'), 'window');
assert.equal(normalizeIcon('/a/../b.png'), 'window');
assert.equal(normalizeIcon('x" onerror="y'), 'window');
assert.equal(normalizeIcon(''), 'window');
assert.equal(normalizeService({ id: 'a', name: 'A', url: 'http://x', container: 'immich_server' }).container, 'immich_server');
assert.throws(() => normalizeService({ id: 'a', name: 'A', url: 'http://x', container: '../etc' }), /container/);
assert.equal(resolveSlug('adguard'), 'adguard-home');
assert.equal(normalizeSvg(Buffer.from('<svg xmlns="x" width="578" height="579" viewBox="0 0 578 579"><rect width="5" height="5"/></svg>')).toString(), '<svg xmlns="x" viewBox="0 0 578 579"><rect width="5" height="5"/></svg>', 'root size stripped, children untouched');
assert.equal(normalizeSvg(Buffer.from('<svg width="10" height="10"></svg>')).toString(), '<svg width="10" height="10"></svg>', 'no viewBox: leave as is');
assert.equal(resolveSlug('../etc'), null);

// Icon store: first good source wins, is cached on disk, invalid slugs never hit the network.
const iconTmp = await mkdtemp(path.join(tmpdir(), 'xp-dashboard-icons-'));
try {
  const calls = [];
  const fakeFetch = async (url) => {
    calls.push(url);
    if (url.includes('/svg/jellyfin.svg')) return new Response('<svg xmlns="http://www.w3.org/2000/svg"></svg>', { status: 200 });
    return new Response('nope', { status: 404 });
  };
  const iconStore = createIconStore({ cacheDir: iconTmp, fetchImpl: fakeFetch });
  const icon = await iconStore.get('jellyfin');
  assert.equal(icon.type, 'image/svg+xml');
  assert.equal(calls.length, 1);
  assert.deepEqual(await readdir(iconTmp), ['jellyfin.svg']);
  assert.equal(await iconStore.get('missing'), null);
  const missCalls = calls.length;
  assert.equal(await iconStore.get('missing'), null, 'misses are remembered');
  assert.equal(calls.length, missCalls, 'remembered miss must not refetch');
  assert.equal((await iconStore.get('../x')).error, 'invalid');
  const offline = createIconStore({ cacheDir: iconTmp, remote: false, fetchImpl: () => { throw new Error('no network'); } });
  assert.equal((await offline.get('jellyfin')).type, 'image/svg+xml', 'disk cache works offline');
} finally {
  await rm(iconTmp, { recursive: true, force: true });
}

// Docker: host parsing, container summaries, service matching, suggestions.
assert.deepEqual(parseDockerHost('tcp://docker-proxy:2375'), { host: 'docker-proxy', port: 2375 });
assert.deepEqual(parseDockerHost('unix:///var/run/docker.sock'), { socketPath: '/var/run/docker.sock' });
assert.equal(parseDockerHost(''), null);
assert.throws(() => parseDockerHost('https://x'), /Unsupported/);
assert.equal(imageBase('lscr.io/linuxserver/sonarr:latest'), 'sonarr');
assert.equal(imageBase('ghcr.io/immich-app/immich-server:release@sha256:abc'), 'immich-server');
const rawContainers = [
  { Id: 'a'.repeat(64), Names: ['/sonarr'], Image: 'lscr.io/linuxserver/sonarr:latest', State: 'running', Status: 'Up 2 days', Ports: [{ PrivatePort: 8989, PublicPort: 8989, Type: 'tcp', IP: '0.0.0.0' }, { PrivatePort: 8989, PublicPort: 8989, Type: 'tcp', IP: '::' }], Labels: {} },
  { Id: 'b', Names: ['/immich_redis'], Image: 'redis:7', State: 'running', Status: 'Up 2 days (healthy)', Ports: [], Labels: {} },
  { Id: 'c', Names: ['/immich_server'], Image: 'ghcr.io/immich-app/immich-server:release', State: 'running', Status: 'Up 2 days (healthy)', Ports: [{ PrivatePort: 2283, PublicPort: 2283, Type: 'tcp' }], Labels: {} },
  { Id: 'd', Names: ['/portainer'], Image: 'portainer/portainer-ce', State: 'exited', Status: 'Exited (0) 1 hour ago', Ports: [{ PrivatePort: 9443, PublicPort: 9443, Type: 'tcp' }], Labels: { 'xp.name': 'Portainer CE', 'xp.category': 'System' } },
  { Id: 'e', Names: ['/stack-web-1'], Image: 'nginx', State: 'running', Status: 'Up', Ports: [{ PrivatePort: 80, PublicPort: 8081, Type: 'tcp' }], Labels: { 'com.docker.compose.service': 'web', 'com.docker.compose.project': 'stack' } },
  { Id: 'g'.repeat(64), Names: ['/gluetun'], Image: 'qmcgaw/gluetun', State: 'running', Status: 'Up', Ports: [{ PrivatePort: 8080, PublicPort: 8080, Type: 'tcp' }], Labels: {}, HostConfig: { NetworkMode: 'bridge' } },
  { Id: 'h', Names: ['/qbittorrent'], Image: 'lscr.io/linuxserver/qbittorrent', State: 'running', Status: 'Up', Ports: [], Labels: {}, HostConfig: { NetworkMode: `container:${'g'.repeat(64)}` } },
  { Id: 'i', Names: ['/hostnet'], Image: 'x', State: 'running', Status: 'Up', Ports: [], Labels: {}, HostConfig: { NetworkMode: 'host' } },
  { Id: 'f', Names: ['/secret'], Image: 'x', State: 'running', Status: 'Up', Ports: [], Labels: { 'xp.hide': 'true' } },
];
const containers = resolveSharedNetworks(rawContainers.map(summarizeContainer));
const qbit = containers.find((c) => c.name === 'qbittorrent');
assert.equal(qbit.network.via, 'gluetun', 'network_mode container:<id> resolves to the carrier name');
assert.equal(qbit.ports[0].public, 8080, 'shared-network container borrows the carrier ports');
assert.equal(containers.find((c) => c.name === 'hostnet').network.kind, 'host');
assert.ok(!('fullId' in qbit), 'full ids are not exposed');
assert.equal(containers[0].ports.length, 1, 'IPv4/IPv6 duplicates collapse');
assert.equal(containers[0].id.length, 12);
assert.equal(containers[1].health, 'healthy');
assert.equal(matchContainer({ id: 'sonarr' }, containers).name, 'sonarr', 'exact name');
assert.equal(matchContainer({ id: 'immich' }, containers).name, 'immich_server', 'prefix prefers the container with ports');
assert.equal(matchContainer({ id: 'web' }, containers).name, 'stack-web-1', 'compose service');
assert.equal(matchContainer({ id: 'x', container: 'portainer' }, containers).name, 'portainer', 'explicit container');
assert.equal(matchContainer({ id: 'nothing' }, containers), null);
const portainer = suggestService(containers[3], '192.168.1.120');
assert.equal(portainer.url, 'https://192.168.1.120:9443', 'TLS ports get https');
assert.equal(portainer.name, 'Portainer CE');
assert.equal(portainer.category, 'System');
assert.equal(suggestService(containers[4], '10.0.0.2').url, 'http://10.0.0.2:8081');
assert.equal(suggestService(containers[4], '').url, null, 'no link host: the browser fills in its own');

// Docker client against a fake Engine API: only GETs, overview links services and flags new containers.
const methods = [];
const fakeEngine = http.createServer((req, res) => {
  methods.push(`${req.method} ${req.url}`);
  res.setHeader('content-type', 'application/json');
  if (req.url.startsWith('/containers/json')) return res.end(JSON.stringify(rawContainers));
  if (req.url === '/info') return res.end(JSON.stringify({ Name: 'box', ServerVersion: '27.0', NCPU: 4, MemTotal: 8e9, ContainersRunning: 5, ContainersStopped: 1, Images: 9 }));
  res.statusCode = 403;
  return res.end('{}');
});
await new Promise((resolve) => fakeEngine.listen(0, '127.0.0.1', resolve));
try {
  const client = createDockerClient({ dockerHost: `tcp://127.0.0.1:${fakeEngine.address().port}`, linkHost: 'box.lan' });
  const overview = await client.overview([{ id: 'sonarr' }, { id: 'immich' }]);
  assert.equal(overview.info.name, 'box');
  assert.equal(overview.byService.immich, 'immich_server');
  assert.deepEqual(overview.containers.find((c) => c.name === 'sonarr').services, ['sonarr']);
  assert.equal(overview.containers.find((c) => c.name === 'sonarr').suggestion, null, 'linked containers are not suggested');
  assert.ok(overview.containers.find((c) => c.name === 'stack-web-1').suggestion, 'unlinked container is suggested');
  assert.equal(overview.containers.find((c) => c.name === 'secret').suggestion, null, 'xp.hide suppresses suggestions');
  assert.equal(overview.containers.find((c) => c.name === 'immich_redis').suggestion, null, 'containers without ports are not suggested');
  const states = await client.serviceStates([{ id: 'immich' }, { id: 'portainer' }]);
  assert.equal(states.immich.health, 'healthy');
  assert.equal(states.portainer.state, 'exited');
  assert.ok(methods.every((line) => line.startsWith('GET ')), 'docker client must only issue GET requests');
  const offline = createDockerClient({ dockerHost: 'tcp://127.0.0.1:1', timeoutMs: 500 });
  assert.match((await offline.state()).error, /ECONNREFUSED|connect/i);
  assert.equal(createDockerClient({ dockerHost: '' }).enabled, false);
} finally {
  fakeEngine.close();
}

console.log('unit-test ok');
