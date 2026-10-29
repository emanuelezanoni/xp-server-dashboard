import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import morgan from 'morgan';
import { ConfigStore, normalizeService, resolveDefaultConfigPath } from './config-store.js';
import { createAuth } from './auth.js';
import { createConfigBackedProxy } from './proxy-router.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();
const port = Number(process.env.PORT || 8080);
const configPath = process.env.SERVICES_CONFIG || resolveDefaultConfigPath(__dirname);
const configStore = new ConfigStore({ configPath, backupDir: process.env.CONFIG_BACKUP_DIR });
const auth = createAuth({
  username: process.env.AUTH_USERNAME || '',
  password: process.env.AUTH_PASSWORD || '',
  allowUnauthenticatedWrites: process.env.ALLOW_UNAUTHENTICATED_WRITES === 'true',
});

await configStore.load();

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

app.get('/api/config', (_req, res) => {
  res.json({ ...configStore.safeConfig(), authEnabled: auth.enabled, writesEnabled: auth.enabled || process.env.ALLOW_UNAUTHENTICATED_WRITES === 'true' });
});

app.get('/api/admin/config', (_req, res) => {
  res.json({ ...configStore.safeConfig({ includeAdmin: true }), authEnabled: auth.enabled, writesEnabled: auth.enabled || process.env.ALLOW_UNAUTHENTICATED_WRITES === 'true' });
});

app.post('/api/admin/config', auth.requireWrite, async (req, res) => {
  try {
    const saved = await configStore.save(req.body, { reason: 'admin-config' });
    res.json({ ok: true, config: { ...configStore.safeConfig({ includeAdmin: true }), services: saved.services } });
  } catch (error) {
    res.status(400).json({ ok: false, error: error.message });
  }
});

app.post('/api/admin/services', auth.requireWrite, async (req, res) => {
  try {
    const service = normalizeService(req.body);
    const current = configStore.get();
    await configStore.save({ ...current, services: [...current.services, service] }, { reason: `add-${service.id}` });
    res.status(201).json({ ok: true, service });
  } catch (error) {
    res.status(400).json({ ok: false, error: error.message });
  }
});

app.put('/api/admin/services/:id', auth.requireWrite, async (req, res) => {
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

app.delete('/api/admin/services/:id', auth.requireWrite, async (req, res) => {
  const current = configStore.get();
  const services = current.services.filter((item) => item.id !== req.params.id);
  if (services.length === current.services.length) return res.status(404).json({ ok: false, error: 'Unknown service' });
  await configStore.save({ ...current, services }, { reason: `delete-${req.params.id}` });
  res.json({ ok: true });
});

app.post('/api/admin/services/reorder', auth.requireWrite, async (req, res) => {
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

app.post('/api/reload', async (_req, res) => {
  try {
    await configStore.load();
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

app.use(createConfigBackedProxy(configStore));

app.use(express.static(path.join(__dirname, 'public'), {
  extensions: ['html'],
  maxAge: process.env.NODE_ENV === 'production' ? '1h' : 0,
}));

app.use((_req, res) => {
  res.status(404).sendFile(path.join(__dirname, 'public', '404.html'));
});

app.listen(port, '0.0.0.0', () => {
  console.log(`XP Server Dashboard listening on :${port}`);
  console.log(`Loaded ${configStore.get().services.length} services from ${configPath}`);
  console.log(auth.enabled ? 'Basic auth enabled; admin writes enabled' : 'Basic auth disabled; admin writes locked unless ALLOW_UNAUTHENTICATED_WRITES=true');
});
