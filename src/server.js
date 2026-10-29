import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import morgan from 'morgan';
import { ConfigStore, normalizeService, resolveDefaultConfigPath, resolveExampleConfigPath } from './config-store.js';
import { createAuth } from './auth.js';
import { createConfigBackedProxy } from './proxy-router.js';
import { createStatusMonitor } from './status.js';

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
const capabilities = () => ({ authEnabled: auth.enabled, writesEnabled: auth.writesEnabled && configStore.writable, configWritable: configStore.writable });

app.disable('x-powered-by');
if (process.env.TRUST_PROXY === 'true') app.set('trust proxy', true);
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

app.get('/api/status', (_req, res) => res.json(status.snapshot()));

app.use('/api/admin', auth.requireAdmin);

app.get('/api/admin/config', (_req, res) => {
  res.json({ ...configStore.safeConfig({ includeAdmin: true }), ...capabilities() });
});

app.post('/api/admin/config', async (req, res) => {
  try {
    const saved = await configStore.save(req.body, { reason: 'admin-config' });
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

app.post('/api/reload', auth.requireAdmin, async (_req, res) => {
  try {
    await configStore.prepare();
await configStore.load();
const status = createStatusMonitor(configStore, { enabled: process.env.STATUS_CHECKS !== 'false' });
const capabilities = () => ({ authEnabled: auth.enabled, writesEnabled: auth.writesEnabled && configStore.writable, configWritable: configStore.writable });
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

app.use(express.static(path.join(__dirname, 'public'), {
  extensions: ['html'],
  maxAge: process.env.NODE_ENV === 'production' ? '1h' : 0,
}));

app.use((_req, res) => {
  res.status(404).sendFile(path.join(__dirname, 'public', '404.html'));
});

const server = app.listen(port, host, () => {
  console.log(`XP Server Dashboard listening on ${host}:${port}`);
  console.log(`Loaded ${configStore.get().services.length} services from ${configPath}`);
  console.log(auth.enabled ? 'Basic auth enabled; admin API enabled' : 'Basic auth disabled; admin API locked unless ALLOW_UNAUTHENTICATED_WRITES=true');
  if (!configStore.writable) console.warn(`Config ${configPath} is not writable by this process; live editing is disabled.`);
  status.start();
});

// WebSocket upgrades bypass Express middleware, so authenticate them here before proxying.
server.on('upgrade', (req, socket, head) => {
  if (!auth.checkUpgrade(req)) {
    socket.write('HTTP/1.1 401 Unauthorized\r\nWWW-Authenticate: Basic realm="XP Server Dashboard"\r\nConnection: close\r\n\r\n');
    return socket.destroy();
  }
  return proxy.upgrade(req, socket, head);
});
