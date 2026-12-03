import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { ConfigStore, normalizeIcon, normalizeService, publicService } from '../src/config-store.js';
import { parseDockerHost, summarizeContainer, resolveSharedNetworks, matchContainer, suggestService, imageBase, createDockerClient, guessCategory } from '../src/docker.js';
import { createIconStore, resolveSlug, normalizeSvg } from '../src/icons.js';
import { iconCandidates, manifestCandidates, decodeDataUri, sniffImage, faviconSite, isDomain, createFaviconStore } from '../src/favicons.js';
import { findProxiedService } from '../src/proxy-router.js';
import { createAuth, trustProxySetting } from '../src/auth.js';
import { createStatusMonitor } from '../src/status.js';
import { parsePortSpec, parseHttpResponse, identify, looksLikeWebUi, parseCaddyfile, createCaddyIndex, catalogPorts, scanPorts, probeHttp, createHostScanner } from '../src/hostscan.js';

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
// Local services (on the viewer's device) are never probed by the server.
{
  const mine = normalizeService({ id: 'st', name: 'Syncthing', url: 'http://127.0.0.1:8384', local: true, proxy: true });
  assert.equal(mine.local, true);
  assert.equal(mine.proxy, false, 'local services are never proxied');
  assert.equal(normalizeService({ id: 'native', name: 'Native', url: 'http://127.0.0.1:9000' }).local, false, 'loopback alone is not local (native installs)');
  assert.equal(normalizeService({ id: 'lan', name: 'NAS', url: 'http://192.168.1.5', local: true }).local, true);
  assert.equal(normalizeService({ id: 'srv', name: 'Srv', url: 'http://100.111.1.120:8989' }).local, false);
  assert.equal(publicService(mine).url, 'http://127.0.0.1:8384', 'browser needs local URLs to probe them');
  assert.equal(publicService(normalizeService({ id: 'srv', name: 'Srv', url: 'http://100.111.1.120:8989' })).url, undefined, 'server URLs stay private');
}
assert.equal((await monitor.probe({ id: 'mine', url: 'http://192.0.2.1:8384', local: true })).state, 'local');
// Bookmarks: sites that are not on this server. Never probed, proxied or tied to a container; the URL is public.
{
  const fav = normalizeService({ id: 'docs', name: 'Docs', url: 'https://docs.example.org', bookmark: true, proxy: true, local: true, container: 'x', statusPath: '/health' });
  assert.equal(fav.bookmark, true);
  assert.equal(fav.proxy, false, 'bookmarks are never proxied');
  assert.equal(fav.local, false, 'a bookmark is not a local app');
  assert.equal(fav.container, null);
  assert.equal(fav.statusPath, null);
  assert.equal(fav.category, '', 'no folder by default');
  assert.equal(normalizeService({ id: 'f2', name: 'F2', url: 'https://x.org', bookmark: true, category: 'Uni' }).category, 'Uni');
  assert.equal(normalizeService({ id: 'srv2', name: 'Srv', url: 'http://10.0.0.2' }).bookmark, false);
  assert.equal(normalizeService({ id: 'srv3', name: 'Srv', url: 'http://10.0.0.2' }).category, 'Services', 'server default category unchanged');
  assert.equal(publicService(fav).url, 'https://docs.example.org', 'bookmarks link straight to the site');
  assert.equal((await monitor.probe(fav)).state, 'bookmark', 'bookmarks are never probed');
}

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

// Icons: forced emoji, slugs and safe URLs pass; legacy glyph names and anything unsafe become automatic ('').
assert.equal(normalizeIcon('media'), '');
assert.equal(normalizeIcon('emoji:media'), 'emoji:media');
assert.equal(normalizeIcon('emoji:<b>'), '');
assert.equal(normalizeIcon('adguard-home'), 'adguard-home');
assert.equal(normalizeIcon('https://example.com/a.png'), 'https://example.com/a.png');
assert.equal(normalizeIcon('/assets/clippy.png'), '/assets/clippy.png');
assert.equal(normalizeIcon('javascript:alert(1)'), '');
assert.equal(normalizeIcon('/a/../b.png'), '');
assert.equal(normalizeIcon('x" onerror="y'), '');
assert.equal(normalizeIcon(''), '');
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
// Categories: label wins; a known app joins the category its siblings already use; unknown apps get none (never "Docker").
const catalog = [{ id: 'jellyfin', category: 'Media' }, { id: 'sonarr', category: 'Servarr' }, { id: 'radarr', category: 'Servarr' }, { id: 'odd', icon: 'lidarr', category: 'Elsewhere' }];
const fake = (image, labels = {}) => ({ imageBase: imageBase(image), name: imageBase(image), composeService: null, labels });
assert.equal(guessCategory(fake('ghcr.io/seerr-team/seerr:latest'), catalog), 'Media', 'seerr files with jellyfin');
assert.equal(guessCategory(fake('lscr.io/linuxserver/prowlarr'), catalog), 'Servarr', 'majority category of the family');
assert.equal(guessCategory(fake('lscr.io/linuxserver/prowlarr'), []), 'Downloads', 'family name when the catalog has no sibling');
assert.equal(guessCategory(fake('portainer/portainer-ce'), catalog), 'System');
assert.equal(guessCategory(fake('nginx'), catalog), '', 'unknown app: no category');
assert.equal(guessCategory(fake('nginx', { category: 'Web' }), catalog), 'Web', 'xp.category label wins');
assert.equal(suggestService(containers[4], '10.0.0.2').category, '', 'adopted unknown apps are never filed under Docker');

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
  // A container that publishes nothing but sits behind Caddy (reverse_proxy immich_redis:6379 here) is adoptable via its subdomain.
  const viaCaddy = await client.overview([{ id: 'sonarr' }, { id: 'immich' }], { publicUrlFor: (c) => (c.name === 'immich_redis' ? 'https://cache.example.net' : null) });
  const redis = viaCaddy.containers.find((c) => c.name === 'immich_redis');
  assert.equal(redis.publicUrl, 'https://cache.example.net');
  assert.equal(redis.suggestion?.url, 'https://cache.example.net', 'Caddy-only container is suggested with its subdomain');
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

// Favicons: inline SVG data URIs with '>' inside, rel variants, mask-icon skipped, best candidate first.
const page = `<head><link rel="mask-icon" href="/pin.svg"><link rel="shortcut icon" href="/favicon.ico">
<link rel="apple-touch-icon" sizes="180x180" href="apple.png"><link rel="manifest" href="/site.webmanifest">
<link rel="icon" href="data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 1 1'><rect fill='%23111'/></svg>" /></head>`;
const found = iconCandidates(page, 'https://app.example.org/sub/');
assert.ok(found.icons[0].href.startsWith('data:image/svg+xml,<svg'), 'inline svg wins');
assert.equal(found.icons[1].href, 'https://app.example.org/sub/apple.png', 'relative href resolved against the page');
assert.ok(!found.icons.some((icon) => icon.href.endsWith('/pin.svg')), 'mask-icon ignored');
assert.equal(found.manifest, 'https://app.example.org/site.webmanifest');
assert.equal(manifestCandidates({ icons: [{ src: 'i/192.png', sizes: '192x192' }, { src: 'i/512.png', sizes: '512x512' }] }, 'https://a.org/m.json').sort((a, b) => b.score - a.score)[0].href, 'https://a.org/i/512.png');
const svgData = decodeDataUri(found.icons[0].href);
assert.equal(sniffImage(svgData.body, svgData.type), 'image/svg+xml');
assert.equal(sniffImage(Buffer.from('<!doctype html><html><body><svg></svg></body></html>')), null, 'HTML login pages are not icons');
assert.equal(sniffImage(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a])), 'image/png');
assert.equal(sniffImage(Buffer.from([0, 0, 1, 0, 1, 0])), 'image/x-icon');
assert.ok(isDomain('latex.clippy.ipv64.net') && !isDomain('sonarr') && !isDomain('http://x.org'));
assert.equal(normalizeIcon('latex.clippy.ipv64.net'), 'latex.clippy.ipv64.net');
assert.equal(normalizeIcon('favicon'), 'favicon');
assert.equal(faviconSite({ url: 'http://10.0.0.1:3000', icon: 'latex.example.org' }), 'https://latex.example.org');
assert.equal(faviconSite({ url: 'http://10.0.0.1:3000', icon: 'https://site.example.org/app' }), 'https://site.example.org/app');
assert.equal(faviconSite({ url: 'http://10.0.0.1:3000', icon: 'https://cdn.example.org/logo.png' }), 'http://10.0.0.1:3000');
assert.equal(faviconSite({ url: 'http://10.0.0.1:3000', icon: 'media' }), 'http://10.0.0.1:3000');

const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
const site = http.createServer((req, res) => {
  if (req.url === '/') { res.setHeader('content-type', 'text/html'); return res.end('<link rel="icon" type="image/png" sizes="32x32" href="/fav32.png"><link rel="apple-touch-icon" href="/broken.png">'); }
  if (req.url === '/broken.png') { res.setHeader('content-type', 'text/html'); return res.end('<html>login</html>'); }
  if (req.url === '/fav32.png') { res.setHeader('content-type', 'image/png'); return res.end(pngBytes); }
  if (req.url === '/moved') { res.statusCode = 302; res.setHeader('location', '/'); return res.end(); }
  res.statusCode = 404; return res.end();
});
await new Promise((resolve) => site.listen(0, '127.0.0.1', resolve));
const favTmp = await mkdtemp(path.join(tmpdir(), 'xp-dashboard-fav-'));
try {
  const favStore = createFaviconStore({ cacheDir: favTmp });
  const siteBase = `http://127.0.0.1:${site.address().port}`;
  const fav = await favStore.get(`${siteBase}/moved`);
  assert.equal(fav?.type, 'image/png', 'follows redirects, skips HTML posing as an icon, falls to the next candidate');
  assert.deepEqual(fav.body, pngBytes);
  assert.equal((await readdir(favTmp)).filter((name) => name.startsWith('site-')).length, 1, 'favicon cached on disk');
  assert.equal(await favStore.get('file:///etc/passwd'), null, 'only http(s)');
  assert.equal(await createFaviconStore({}).get('http://127.0.0.1:1'), null, 'unreachable site is a clean miss');
} finally {
  site.close();
  await rm(favTmp, { recursive: true, force: true });
}

// Host discovery: port specs, HTTP parsing, app identification, Caddyfile, scanning a fake host.
assert.deepEqual(parsePortSpec('80, 443,8000-8002'), [80, 443, 8000, 8001, 8002]);
assert.equal(parsePortSpec('1-65535').length, 65535);
assert.throws(() => parsePortSpec('0-5'), /Invalid/);
assert.throws(() => parsePortSpec('abc'), /Invalid/);
const webminPage = parseHttpResponse(Buffer.from('HTTP/1.0 200 Document follows\r\nServer: MiniServ\r\n\r\n<html><head><title>Login to Webmin</title></head></html>'));
assert.equal(webminPage.status, 200);
assert.equal(webminPage.server, 'MiniServ');
assert.equal(identify(webminPage).slug, 'webmin');
const cockpitPage = parseHttpResponse(Buffer.from('HTTP/1.1 200 OK\r\nSet-Cookie: cockpit=deleted; PATH=/\r\n\r\n<title>Loading...</title>'));
assert.equal(identify(cockpitPage).slug, 'cockpit', 'cockpit says only "Loading..." but sets its cookie');
assert.equal(parseHttpResponse(Buffer.from('SSH-2.0-OpenSSH_9.9\r\n')), null, 'non-HTTP banners are ignored');
assert.equal(looksLikeWebUi(parseHttpResponse(Buffer.from('HTTP/1.1 400 Bad Request\r\n\r\n<title>400 Bad Request</title>'))), false, 'APIs answering 400 at / are skipped');
assert.equal(looksLikeWebUi(parseHttpResponse(Buffer.from('HTTP/1.1 401 Unauthorized\r\n\r\n'))), true, 'a protected UI still counts');
const caddyText = `{
	auto_https off
}
(common) {
	encode gzip
}
# AdGuard
adguard.example.net {
	handle /dns-query* {
		reverse_proxy https://192.168.1.120:4430
	}
	handle {
		reverse_proxy http://192.168.1.120:3000
	}
}
https://app.example.net {
	reverse_proxy seerr:5055 {
		header_up X-Real-IP {remote_host}
	}
}
share.example.net {
	respond "closed" 403
}
webmin.example.net {
	reverse_proxy https://192.168.1.120:10000 {
		transport http {
			tls_insecure_skip_verify
		}
	}
}
`;
const sites = parseCaddyfile(caddyText);
assert.deepEqual(sites.map((site) => site.host), ['adguard.example.net', 'app.example.net', 'webmin.example.net'], 'global block, snippets and respond-only sites skipped');
assert.deepEqual(sites[0].upstreams.map((u) => `${u.scheme}:${u.port}`), ['https:4430', 'http:3000']);
assert.deepEqual(sites[1].upstreams[0], { scheme: 'http', host: 'seerr', port: 5055 });
const caddyIndex = createCaddyIndex(sites, ['192.168.1.120']);
assert.equal(caddyIndex.forHostPort(3000), 'https://adguard.example.net');
assert.equal(caddyIndex.forHostPort(9999), null);
assert.equal(caddyIndex.forContainer({ name: 'seerr', composeService: 'seerr', ports: [{ public: 5055, private: 5055 }] }), 'https://app.example.net');
assert.equal(caddyIndex.forContainer({ name: 'seerr', composeService: 'seerr', ports: [] }), 'https://app.example.net', 'no published port: matched by upstream name');
assert.equal(caddyIndex.forContainer({ name: 'other', composeService: 'seerr-db', ports: [] }), null);
assert.deepEqual(caddyIndex.portsForUrl('https://adguard.example.net/'), [4430, 3000]);
const taken = catalogPorts([{ id: 'adguard', url: 'https://adguard.example.net' }, { id: 'webmin', url: 'http://100.111.1.120:10000' }], caddyIndex);
assert.deepEqual(taken.get(3000), ['adguard']);
assert.deepEqual(taken.get(10000), ['webmin']);

// Fake host: one web UI that redirects to its login page, one non-HTTP port, one closed port.
const fakeUi = http.createServer((req, res) => {
  if (req.url === '/') { res.writeHead(302, { Location: '/login.html' }); return res.end(); }
  res.setHeader('content-type', 'text/html');
  return res.end('<html><head><title>Login to Webmin</title></head></html>');
});
const fakeTcp = (await import('node:net')).createServer((socket) => { socket.on('error', () => {}); socket.end('SSH-2.0-fake\r\n'); });
await new Promise((resolve) => fakeUi.listen(0, '127.0.0.1', resolve));
await new Promise((resolve) => fakeTcp.listen(0, '127.0.0.1', resolve));
try {
  const uiPort = fakeUi.address().port;
  const tcpPort = fakeTcp.address().port;
  const open = await scanPorts('127.0.0.1', [uiPort, tcpPort, 1], { timeoutMs: 300 });
  assert.deepEqual(open, [uiPort, tcpPort].sort((a, b) => a - b), 'connect scan finds listening ports only');
  const probed = await probeHttp('127.0.0.1', uiPort, { timeoutMs: 1500 });
  assert.equal(probed.scheme, 'http', 'TLS attempt fails cleanly, plain HTTP answers');
  assert.equal(probed.title, 'Login to Webmin', 'same-server redirect followed for the title');
  assert.equal(await probeHttp('127.0.0.1', tcpPort, { timeoutMs: 800 }), null, 'non-HTTP service is not a web UI');
  const scanTmp = await mkdtemp(path.join(tmpdir(), 'xp-caddy-'));
  const caddyPath = path.join(scanTmp, 'Caddyfile');
  await writeFile(caddyPath, `webmin.example.net {\n\treverse_proxy https://127.0.0.1:${uiPort}\n}\n`);
  const scanner = createHostScanner({ target: '127.0.0.1', linkHost: 'box.lan', ports: `${uiPort},${tcpPort},1`, caddyfile: caddyPath, enabled: true, connectTimeoutMs: 300, probeTimeoutMs: 1500 });
  const fresh = await scanner.overview([], { fresh: true });
  assert.equal(fresh.error, null);
  assert.equal(fresh.services.length, 1, 'only the web UI is listed');
  assert.equal(fresh.services[0].name, 'Webmin');
  assert.equal(fresh.services[0].suggestion.url, 'https://webmin.example.net', 'Caddy subdomain preferred over host:port');
  assert.equal(fresh.services[0].suggestion.category, 'System');
  const linkedScan = await scanner.overview([{ id: 'webmin', url: 'https://webmin.example.net' }]);
  assert.deepEqual(linkedScan.services[0].services, ['webmin'], 'already on the dashboard: linked, no suggestion');
  assert.equal(linkedScan.services[0].suggestion, null);
  const hidden = await scanner.overview([], { containerPorts: new Set([uiPort]) });
  assert.equal(hidden.services.length, 0, 'container-published ports belong to the Docker rows');
  const plain = createHostScanner({ target: '127.0.0.1', linkHost: 'box.lan', ports: String(uiPort), enabled: true, probeTimeoutMs: 1500 });
  assert.equal((await plain.overview([])).services[0].suggestion.url, `http://box.lan:${uiPort}`, 'no Caddy: link host and port');
  assert.equal(createHostScanner({ target: '', enabled: true }).enabled, false, 'no target: scanning off');
  await rm(scanTmp, { recursive: true, force: true });
} finally {
  fakeUi.close();
  fakeTcp.close();
}

console.log('unit-test ok');
