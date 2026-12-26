import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import morgan from 'morgan';
import { ConfigStore, normalizeService, resolveDefaultConfigPath, resolveExampleConfigPath } from './config-store.js';
import { createAuth, trustProxySetting } from './auth.js';
import { createConfigBackedProxy } from './proxy-router.js';
import { createStatusMonitor } from './status.js';
import { createDockerClient } from './docker.js';
import { createHostScanner } from './hostscan.js';
import { createIconStore, normalizeSvg } from './icons.js';
import { createFaviconStore, faviconSite, isDomain } from './favicons.js';
import { createCodexBar } from './codexbar.js';
import { createAiMonitor } from './ai-monitor.js';
import { createBackupMonitor } from './backup.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();
const port = Number(process.env.PORT || 8080);
const configPath = process.env.SERVICES_CONFIG || resolveDefaultConfigPath(__dirname);
const host = process.env.HOST || '127.0.0.1';
const configStore = new ConfigStore({
  configPath,
  backupDir: process.env.CONFIG_BACKUP_DIR,
  backupKeep: Number(process.env.BACKUP_KEEP) || 50,
  seedPath: resolveExampleConfigPath(__dirname),
});
const auth = createAuth({
  username: process.env.AUTH_USERNAME || '',
  password: process.env.AUTH_PASSWORD || '',
  allowUnauthenticatedWrites: process.env.ALLOW_UNAUTHENTICATED_WRITES === 'true',
});

await configStore.prepare();
await configStore.load();
const status = createStatusMonitor(configStore, { enabled: process.env.STATUS_CHECKS !== 'false' });
const docker = createDockerClient();
const hostScan = createHostScanner();
const icons = createIconStore({
  cacheDir: process.env.ICON_CACHE_DIR || path.join(path.dirname(configStore.configPath), 'icons'),
  remote: process.env.ICON_REMOTE !== 'false',
});
const favicons = createFaviconStore({
  cacheDir: process.env.ICON_CACHE_DIR || path.join(path.dirname(configStore.configPath), 'icons'),
  normalizeSvg,
});
// AI subscription usage via the bundled CodexBar CLI; its config (with provider secrets) sits next to the catalog.
const codexbar = createCodexBar({
  configPath: process.env.CODEXBAR_CONFIG ?? (process.env.CODEXBAR === 'false' ? '' : path.join(path.dirname(configStore.configPath), 'codexbar', 'config.json')),
});
await codexbar.prepare().catch((error) => console.warn(`CodexBar unavailable: ${error.message}`));
// History for the Performance graphs and events for notifications, kept next to the CodexBar config.
const aiMonitor = createAiMonitor({
  codexbar,
  file: codexbar.enabled ? path.join(path.dirname(process.env.CODEXBAR_CONFIG || path.join(path.dirname(configStore.configPath), 'codexbar', 'config.json')), 'monitor.json') : '',
});
if (codexbar.enabled) await aiMonitor.start().catch((error) => console.warn(`AI monitor unavailable: ${error.message}`));
// Daily backup: reads the report folder of the backup job (read-only mount), remembers past days next to the catalog.
const backup = createBackupMonitor({
  dir: process.env.BACKUP_REPORT_DIR || '',
  maxAgeHours: process.env.BACKUP_MAX_AGE_HOURS || 26,
  historyFile: path.join(path.dirname(configStore.configPath), 'backup-history.json'),
});
// Bookmarks are plain links to sites elsewhere: never matched to containers or host ports.
const serverServices = () => configStore.get().services.filter((service) => !service.bookmark);
const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8'));
const build = String(process.env.BUILD_SHA || '').slice(0, 12) || 'dev';
const version = { version: pkg.version, build, startedAt: Date.now() };
// Asset URLs carry the build id so a new image is never hidden behind a cached app.js.
const buildTag = encodeURIComponent(build === 'dev' ? String(version.startedAt) : build);
const indexHtml = fs.readFileSync(path.join(__dirname, 'public', 'index.html'), 'utf8').replaceAll('__BUILD__', buildTag);
const gadgetHtml = fs.readFileSync(path.join(__dirname, 'public', 'gadget.html'), 'utf8').replaceAll('__BUILD__', buildTag);
const capabilities = () => ({
  authEnabled: auth.enabled,
  writesEnabled: auth.writesEnabled && configStore.writable,
  configWritable: configStore.writable,
  dockerEnabled: docker.enabled && auth.writesEnabled,
  hostScanEnabled: hostScan.enabled && auth.writesEnabled,
  aiUsageEnabled: Boolean(codexbar.available) && auth.writesEnabled,
  codexbarVersion: codexbar.version || null,
  backupEnabled: backup.enabled,
  ...version,
});

app.disable('x-powered-by');
if (trustProxySetting()) app.set('trust proxy', trustProxySetting());
app.use(morgan(process.env.NODE_ENV === 'production' ? 'combined' : 'tiny'));
app.use(express.json({ limit: '64kb' }));
app.use((_req, res, next) => {
  res.set({
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'Cache-Control': 'no-store',
  });
  next();
});
app.use(auth.middleware);
app.use(auth.sameOrigin);

app.get('/api/config', (_req, res) => {
  res.json({ ...configStore.safeConfig(), ...capabilities() });
});

app.get('/api/status', async (_req, res) => {
  const snapshot = status.snapshot();
  const containers = await docker.serviceStates(serverServices()).catch(() => ({}));
  for (const [id, container] of Object.entries(containers)) {
    if (snapshot.status[id]) snapshot.status[id] = { ...snapshot.status[id], container: { state: container.state, health: container.health } };
  }
  res.json(snapshot);
});

app.post('/api/status/refresh', async (_req, res) => {
  await status.refresh().catch(() => {});
  res.json({ ok: true });
});

app.get('/api/backup', async (req, res) => {
  if (req.query.fresh === '1') await backup.refresh().catch(() => {});
  res.json(backup.snapshot());
});

const iconHeaders = (type) => ({
  'Content-Type': type,
  'Cache-Control': 'public, max-age=604800',
  // Third-party SVGs are images, never documents: no scripts even if opened directly.
  'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; sandbox",
});

// Favicon of a catalog service (its URL, or the site named in `icon:`). Never fetches arbitrary URLs.
app.get('/icons/site/:id', async (req, res) => {
  const service = configStore.get().services.find((item) => item.id === req.params.id);
  if (!service) return res.status(404).type('text/plain').send('Unknown service');
  const site = faviconSite(service);
  // A local service's URL points at the viewer's device; from here it would hit the dashboard host itself.
  if (service.local && site === service.url) return res.status(404).set('Cache-Control', 'public, max-age=600').type('text/plain').send('Local service: no favicon');
  const icon = await favicons.get(site).catch(() => null);
  if (!icon) return res.status(404).set('Cache-Control', 'public, max-age=600').type('text/plain').send('No favicon');
  res.set(iconHeaders(icon.type));
  return res.send(icon.body);
});

app.get('/icons/:slug', async (req, res) => {
  const icon = await icons.get(req.params.slug.replace(/\.(svg|png)$/, ''));
  if (icon?.error) return res.status(400).type('text/plain').send('Invalid icon slug');
  if (!icon) return res.status(404).set('Cache-Control', 'public, max-age=600').type('text/plain').send('No icon');
  res.set(iconHeaders(icon.type));
  return res.send(icon.body);
});

app.use('/api/admin', auth.requireAdmin);

// Live containers (read-only, via docker-socket-proxy). Admin-only: names/images/ports describe the whole host.
app.get('/api/admin/docker', async (req, res) => {
  if (!docker.enabled) return res.json({ enabled: false, containers: [], byService: {} });
  if (req.query.fresh === '1') await docker.state({ fresh: true });
  // A container fronted by Caddy is adopted with its HTTPS subdomain rather than host:port.
  const { index: caddy } = await hostScan.caddyIndex();
  return res.json(await docker.overview(serverServices(), { publicUrlFor: (container) => caddy.forContainer(container) }));
});

// Web UIs listening directly on the host (not in containers): port scan of the configured host + Caddyfile.
app.get('/api/admin/host', async (req, res) => {
  if (!hostScan.enabled) return res.json({ enabled: false, services: [] });
  const containerPorts = new Set();
  if (docker.enabled) {
    const current = await docker.state().catch(() => ({ containers: [] }));
    for (const container of current.containers || []) for (const port of container.ports) containerPorts.add(port.public);
  }
  return res.json(await hostScan.overview(serverServices(), { containerPorts, fresh: req.query.fresh === '1' }));
});

// Preview of a favicon before the service is saved. Admin-only: admins can already point services anywhere.
app.get('/api/admin/favicon', async (req, res) => {
  const raw = String(req.query.site || '').trim();
  const site = isDomain(raw) ? `https://${raw.toLowerCase()}` : /^https?:\/\/[^\s]+$/i.test(raw) && raw.length <= 600 ? raw : null;
  if (!site) return res.status(400).type('text/plain').send('Give a domain or an http(s) URL');
  const icon = await favicons.get(site).catch(() => null);
  if (!icon) return res.status(404).set('Cache-Control', 'private, max-age=300').type('text/plain').send('No favicon');
  res.set({ ...iconHeaders(icon.type), 'Cache-Control': 'private, max-age=3600' });
  return res.send(icon.body);
});

// The raw log names host paths and containers: admin-only, unlike the summary above.
app.get('/api/admin/backup/log', async (_req, res) => {
  try {
    res.json({ log: await backup.log() });
  } catch (error) {
    res.status(502).json({ ok: false, error: `Log not readable: ${error.code || error.message}` });
  }
});

app.get('/api/admin/config', (_req, res) => {
  res.json({ ...configStore.safeConfig({ includeAdmin: true }), ...capabilities() });
});

app.post('/api/admin/config', async (req, res) => {
  try {
    const saved = await configStore.save(req.body, { reason: 'admin-config' });
    if (status.snapshot().enabled) status.refresh().catch(() => {});
    res.json({ ok: true, config: { ...configStore.safeConfig({ includeAdmin: true }), services: saved.services } });
  } catch (error) {
    res.status(400).json({ ok: false, error: error.message });
  }
});

app.post('/api/admin/services', async (req, res) => {
  try {
    const service = normalizeService(req.body);
    const current = configStore.get();
    await configStore.save({ ...current, services: [...current.services, service] }, { reason: `add-${service.id}` });
    if (status.snapshot().enabled) status.refresh().catch(() => {});
    res.status(201).json({ ok: true, service });
  } catch (error) {
    res.status(400).json({ ok: false, error: error.message });
  }
});

app.put('/api/admin/services/:id', async (req, res) => {
  try {
    const service = normalizeService({ ...req.body, id: req.params.id });
    const current = configStore.get();
    const index = current.services.findIndex((item) => item.id === req.params.id);
    if (index === -1) return res.status(404).json({ ok: false, error: 'Unknown service' });
    const services = current.services.slice();
    services[index] = service;
    await configStore.save({ ...current, services }, { reason: `edit-${service.id}` });
    if (status.snapshot().enabled) status.refresh().catch(() => {});
    res.json({ ok: true, service });
  } catch (error) {
    res.status(400).json({ ok: false, error: error.message });
  }
});

app.delete('/api/admin/services/:id', async (req, res) => {
  try {
    const current = configStore.get();
    const services = current.services.filter((item) => item.id !== req.params.id);
    if (services.length === current.services.length) return res.status(404).json({ ok: false, error: 'Unknown service' });
    await configStore.save({ ...current, services }, { reason: `delete-${req.params.id}` });
    res.json({ ok: true });
  } catch (error) {
    res.status(400).json({ ok: false, error: error.message });
  }
});

app.post('/api/admin/services/reorder', async (req, res) => {
  try {
    const ids = Array.isArray(req.body?.ids) ? req.body.ids.map(String) : [];
    const current = configStore.get();
    const byId = new Map(current.services.map((service) => [service.id, service]));
    if (ids.length !== byId.size || ids.some((id) => !byId.has(id))) throw new Error('Reorder ids must contain every service exactly once');
    await configStore.save({ ...current, services: ids.map((id) => byId.get(id)) }, { reason: 'reorder-services' });
    res.json({ ok: true });
  } catch (error) {
    res.status(400).json({ ok: false, error: error.message });
  }
});

// AI usage window (CodexBar). Admin-only: it shows account emails and drives provider logins.
const aiRoute = (handler) => async (req, res) => {
  try {
    const result = await handler(req, res);
    if (!res.headersSent) res.json(result ?? { ok: true });
  } catch (error) {
    res.status(error.status || 500).json({ ok: false, error: error.message });
  }
};
app.get('/api/admin/ai/usage', aiRoute(async (req) => ({ ...(await codexbar.snapshot({ fresh: req.query.fresh === '1' })), lastEventId: aiMonitor.lastEventId })));
app.get('/api/admin/ai/history', aiRoute((req) => aiMonitor.history({ hours: req.query.hours })));
app.get('/api/admin/ai/events', aiRoute((req) => aiMonitor.events({ after: req.query.after, limit: req.query.limit })));
app.get('/api/admin/ai/providers', aiRoute(async (req) => ({ version: codexbar.version, providers: await codexbar.providers({ fresh: req.query.fresh === '1' }) })));
app.post('/api/admin/ai/providers/:id/enabled', aiRoute((req) => codexbar.setEnabled(req.params.id, Boolean(req.body?.enabled))));
app.post('/api/admin/ai/providers/:id/source', aiRoute((req) => codexbar.setSource(req.params.id, String(req.body?.source || 'auto'))));
app.post('/api/admin/ai/providers/:id/api-key', aiRoute((req) => codexbar.setApiKey(req.params.id, req.body?.value)));
app.post('/api/admin/ai/providers/:id/cookie', aiRoute((req) => codexbar.setCookie(req.params.id, req.body?.value)));
app.post('/api/admin/ai/providers/:id/clear', aiRoute((req) => codexbar.clearCredential(req.params.id, String(req.body?.which || 'all'))));
app.post('/api/admin/ai/providers/:id/accounts', aiRoute((req) => codexbar.addAccount(req.params.id, req.body || {})));
app.put('/api/admin/ai/providers/:id/accounts/:account', aiRoute((req) => codexbar.updateAccount(req.params.id, req.params.account, req.body || {})));
app.delete('/api/admin/ai/providers/:id/accounts/:account', aiRoute((req) => codexbar.removeAccount(req.params.id, req.params.account)));
app.post('/api/admin/ai/providers/:id/login', aiRoute((req) => (req.body?.value != null ? codexbar.stdinLogin(req.params.id, req.body.value) : codexbar.startDeviceLogin(req.params.id))));
app.post('/api/admin/ai/providers/:id/signin', aiRoute((req) => codexbar.startOfficialLogin(req.params.id, req.body?.label)));
app.post('/api/admin/ai/login/:key/code', aiRoute((req) => codexbar.submitLoginCode(req.params.key, req.body?.code)));
app.put('/api/admin/ai/signins/:account', aiRoute((req) => codexbar.renameLoginAccount(req.params.account, req.body?.label)));
app.delete('/api/admin/ai/signins/:account', aiRoute((req) => codexbar.removeLoginAccount(req.params.account)));
app.get('/api/admin/ai/login/:key', aiRoute((req, res) => codexbar.loginState(req.params.key) || res.status(404).json({ ok: false, error: 'Login expired' })));
app.delete('/api/admin/ai/login/:key', aiRoute((req) => ({ ok: codexbar.cancelLogin(req.params.key) })));

app.post('/api/reload', auth.requireAdmin, async (_req, res) => {
  try {
    await configStore.prepare();
    await configStore.load();
    if (status.snapshot().enabled) status.refresh().catch(() => {});
    res.json({ ok: true, services: configStore.get().services.length, note: 'Dashboard config reloaded. Proxy routes are config-backed and update immediately.' });
  } catch (error) {
    res.status(500).json({ ok: false, error: error.message });
  }
});
app.get('/api/reload', (_req, res) => res.status(405).json({ ok: false, error: 'Use POST /api/reload' }));

app.get('/api/health', (_req, res) => res.json({ ok: true }));

app.get('/go/:id', (req, res) => {
  const service = configStore.get().services.find((item) => item.id === req.params.id);
  if (!service) return res.status(404).send('Unknown service');
  if (service.proxy) return res.redirect(service.path);
  return res.redirect(service.url);
});

const proxy = createConfigBackedProxy(configStore);
app.use(proxy);

const sendIndex = (_req, res) => res.type('html').send(indexHtml);
app.get(['/', '/index.html', '/index'], sendIndex);
// Stand-alone AI usage gadget: a small page meant to live in its own window (or be installed as an app).
app.get(['/gadget', '/gadget.html'], (_req, res) => res.type('html').send(gadgetHtml));
// The service worker only exists to show notifications and focus the dashboard on click; it never caches.
app.get('/sw.js', (_req, res) => res.type('application/javascript').set('Service-Worker-Allowed', '/').sendFile(path.join(__dirname, 'public', 'sw.js')));

app.use(express.static(path.join(__dirname, 'public'), {
  index: false,
  extensions: ['html'],
  maxAge: process.env.NODE_ENV === 'production' ? '1h' : 0,
}));

app.use((_req, res) => {
  res.status(404).sendFile(path.join(__dirname, 'public', '404.html'));
});

const server = app.listen(port, host, () => {
  console.log(`XP Server Dashboard listening on ${host}:${port}`);
  console.log(`Loaded ${configStore.get().services.length} services from ${configPath}`);
  console.log(docker.enabled ? `Docker discovery via ${process.env.DOCKER_HOST}` : 'Docker discovery off (set DOCKER_HOST to a docker-socket-proxy)');
  console.log(auth.enabled ? 'Basic auth enabled; admin API enabled' : 'Basic auth disabled; admin API locked unless ALLOW_UNAUTHENTICATED_WRITES=true');
  if (!configStore.writable) console.warn(`Config ${configPath} is not writable by this process; live editing is disabled.`);
  console.log(backup.enabled ? `Backup status from ${process.env.BACKUP_REPORT_DIR}` : 'Backup status off (set BACKUP_REPORT_DIR to the folder with the backup report)');
  status.start();
  backup.start();
});

// WebSocket upgrades bypass Express middleware, so authenticate them here before proxying.
server.on('upgrade', (req, socket, head) => {
  if (!auth.checkUpgrade(req)) {
    socket.write('HTTP/1.1 401 Unauthorized\r\nWWW-Authenticate: Basic realm="XP Server Dashboard"\r\nConnection: close\r\n\r\n');
    return socket.destroy();
  }
  return proxy.upgrade(req, socket, head);
});

// Flush the AI history on shutdown (docker stop sends SIGTERM).
for (const signal of ['SIGTERM', 'SIGINT']) {
  process.once(signal, () => {
    aiMonitor.stop().catch(() => {}).finally(() => process.exit(0));
    setTimeout(() => process.exit(0), 3000).unref();
  });
}
