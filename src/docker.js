import http from 'node:http';

// Read-only Docker Engine client. Only GET requests are ever issued; in production it talks to a
// docker-socket-proxy that additionally refuses every non-GET call (POST=0), so the dashboard never holds the socket.

const HIDDEN_LABEL = 'xp.hide';
const LABEL_PREFIX = 'xp.';
const HTTPS_PORTS = new Set([443, 8443, 9443]);

export function parseDockerHost(value) {
  const raw = String(value || '').trim();
  if (!raw) return null;
  if (raw.startsWith('unix://')) return { socketPath: raw.slice('unix://'.length) };
  if (raw.startsWith('/')) return { socketPath: raw };
  let url;
  try { url = new URL(raw.replace(/^tcp:/, 'http:')); } catch { throw new Error(`Invalid DOCKER_HOST '${raw}'`); }
  if (url.protocol !== 'http:') throw new Error(`Unsupported DOCKER_HOST protocol '${url.protocol}' (use tcp:// or unix://)`);
  return { host: url.hostname, port: Number(url.port || 2375) };
}

export function imageBase(image = '') {
  const withoutDigest = String(image).split('@')[0];
  const last = withoutDigest.split('/').pop() || '';
  return last.split(':')[0].toLowerCase();
}

export function summarizeContainer(raw) {
  const labels = raw.Labels || {};
  const name = String((raw.Names || [])[0] || raw.Id || '').replace(/^\//, '');
  const status = String(raw.Status || '');
  const health = /\(healthy\)/.test(status) ? 'healthy' : /\(unhealthy\)/.test(status) ? 'unhealthy' : /\(health: starting\)/.test(status) ? 'starting' : null;
  const seen = new Set();
  const ports = [];
  for (const port of raw.Ports || []) {
    if (!port.PublicPort) continue;
    const key = `${port.PublicPort}/${port.Type}`;
    if (seen.has(key)) continue; // IPv4 and IPv6 bindings of the same port
    seen.add(key);
    ports.push({ public: port.PublicPort, private: port.PrivatePort, type: port.Type || 'tcp' });
  }
  ports.sort((a, b) => a.public - b.public);
  const xp = {};
  for (const [key, value] of Object.entries(labels)) {
    if (key.startsWith(LABEL_PREFIX)) xp[key.slice(LABEL_PREFIX.length)] = String(value);
  }
  return {
    id: String(raw.Id || '').slice(0, 12),
    fullId: String(raw.Id || ''),
    name,
    image: String(raw.Image || ''),
    imageBase: imageBase(raw.Image),
    state: String(raw.State || 'unknown'),
    status,
    health,
    created: raw.Created ? raw.Created * 1000 : null,
    ports,
    // "container:<id>" (e.g. qBittorrent behind gluetun) or "host": ports live elsewhere.
    networkMode: String(raw.HostConfig?.NetworkMode || ''),
    project: labels['com.docker.compose.project'] || null,
    composeService: labels['com.docker.compose.service'] || null,
    hidden: labels[HIDDEN_LABEL] === 'true',
    labels: xp,
  };
}

// Service -> container: explicit `container:` wins; otherwise exact name, compose service, image name,
// and finally a `<id>_*` / `<id>-*` prefix (preferring containers that publish ports, e.g. immich_server over immich_redis).
export function matchContainer(service, containers) {
  if (service.container) return containers.find((item) => item.name === service.container) || null;
  const id = service.id;
  const exact = containers.find((item) => item.name === id)
    || containers.find((item) => item.composeService === id)
    || containers.find((item) => item.labels.service === id)
    || containers.find((item) => item.imageBase === id);
  if (exact) return exact;
  const prefixed = containers.filter((item) => item.name.startsWith(`${id}_`) || item.name.startsWith(`${id}-`));
  prefixed.sort((a, b) => (b.ports.length > 0) - (a.ports.length > 0) || a.name.length - b.name.length);
  return prefixed[0] || null;
}

export function suggestService(container, linkHost) {
  const { labels } = container;
  const base = container.composeService || container.name;
  const id = (labels.service || base).toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48) || 'service';
  const port = container.ports.find((item) => item.type === 'tcp');
  let url = labels.url || null;
  if (!url && port && linkHost) {
    const scheme = HTTPS_PORTS.has(port.private) || HTTPS_PORTS.has(port.public) ? 'https' : 'http';
    url = `${scheme}://${linkHost}:${port.public}`;
  }
  return {
    id,
    name: labels.name || prettify(base),
    description: labels.description || '',
    url,
    port: port ? port.public : null,
    icon: labels.icon || container.imageBase.replace(/[^a-z0-9-]/g, '-') || 'window',
    category: labels.category || 'Docker',
    container: container.name,
  };
}

// Containers sharing another container's network (network_mode: service:gluetun) publish nothing themselves:
// borrow the host's ports and remember who carries them, so links still work.
export function resolveSharedNetworks(containers) {
  const byId = new Map(containers.map((item) => [item.fullId, item]));
  const byName = new Map(containers.map((item) => [item.name, item]));
  return containers.map(({ fullId, ...container }) => {
    const mode = container.networkMode;
    if (mode === 'host') return { ...container, network: { kind: 'host' } };
    if (!mode.startsWith('container:')) return container;
    const ref = mode.slice('container:'.length);
    const carrier = byId.get(ref) || byName.get(ref) || [...byId.values()].find((item) => item.fullId.startsWith(ref));
    if (!carrier) return { ...container, network: { kind: 'container', via: ref.slice(0, 12) } };
    return { ...container, ports: container.ports.length ? container.ports : carrier.ports, network: { kind: 'container', via: carrier.name } };
  });
}

function prettify(value) {
  return String(value).replace(/[-_]+/g, ' ').replace(/\b\w/g, (char) => char.toUpperCase()).trim();
}

export function createDockerClient({ dockerHost = process.env.DOCKER_HOST, linkHost = process.env.DOCKER_LINK_HOST || '', cacheMs = 5000, timeoutMs = 3000 } = {}) {
  let target = null;
  let configError = null;
  try { target = parseDockerHost(dockerHost); } catch (error) { configError = error.message; }
  const enabled = Boolean(target);
  let cache = null;
  let inflight = null;

  function request(pathname) {
    return new Promise((resolve, reject) => {
      const options = target.socketPath
        ? { socketPath: target.socketPath, path: pathname }
        : { host: target.host, port: target.port, path: pathname };
      const req = http.request({ ...options, method: 'GET', headers: { Accept: 'application/json' }, timeout: timeoutMs }, (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          body += chunk;
          if (body.length > 8 * 1024 * 1024) req.destroy(new Error('Docker response too large'));
        });
        res.on('end', () => {
          if (res.statusCode >= 400) return reject(new Error(`Docker API ${pathname.split('?')[0]} answered ${res.statusCode}`));
          try { resolve(JSON.parse(body)); } catch { reject(new Error('Docker API returned invalid JSON')); }
        });
      });
      req.on('timeout', () => req.destroy(new Error('Docker API timed out')));
      req.on('error', reject);
      req.end();
    });
  }

  async function fetchState() {
    const [rawContainers, info] = await Promise.all([
      request('/containers/json?all=1'),
      request('/info').catch(() => null),
    ]);
    const containers = resolveSharedNetworks(rawContainers.map(summarizeContainer)).sort((a, b) => a.name.localeCompare(b.name));
    return {
      containers,
      info: info ? {
        name: info.Name || null,
        serverVersion: info.ServerVersion || null,
        os: info.OperatingSystem || null,
        cpus: info.NCPU || null,
        memory: info.MemTotal || null,
        running: info.ContainersRunning ?? null,
        stopped: info.ContainersStopped ?? null,
        images: info.Images ?? null,
      } : null,
      fetchedAt: Date.now(),
    };
  }

  async function state({ fresh = false } = {}) {
    if (!enabled) return { enabled: false, error: configError, containers: [], info: null };
    if (!fresh && cache && Date.now() - cache.fetchedAt < cacheMs) return cache;
    if (!inflight) {
      inflight = fetchState()
        .then((result) => { cache = { enabled: true, error: null, ...result }; return cache; })
        .catch((error) => ({ enabled: true, error: error.message, containers: cache?.containers || [], info: cache?.info || null, stale: Boolean(cache) }))
        .finally(() => { inflight = null; });
    }
    return inflight;
  }

  // Joins the catalog with live containers: who runs what, and which containers are not on the dashboard yet.
  async function overview(services) {
    const current = await state();
    const linked = new Map();
    const byService = {};
    for (const service of services) {
      const container = matchContainer(service, current.containers);
      if (!container) continue;
      byService[service.id] = container.name;
      if (!linked.has(container.name)) linked.set(container.name, []);
      linked.get(container.name).push(service.id);
    }
    const containers = current.containers.map((container) => ({
      ...container,
      services: linked.get(container.name) || [],
      // Only containers with something to open (a published TCP port or an xp.url label) are worth adopting.
      suggestion: linked.has(container.name) || container.hidden || !(container.labels.url || container.ports.some((port) => port.type === 'tcp'))
        ? null
        : suggestService(container, linkHost),
    }));
    return { enabled: current.enabled, error: current.error || null, stale: Boolean(current.stale), info: current.info, linkHost: linkHost || null, containers, byService };
  }

  // Compact per-service container state for status dots.
  async function serviceStates(services) {
    if (!enabled) return {};
    const current = await state();
    const out = {};
    for (const service of services) {
      const container = matchContainer(service, current.containers);
      if (container) out[service.id] = { name: container.name, state: container.state, health: container.health, status: container.status };
    }
    return out;
  }

  return { enabled, state, overview, serviceStates };
}
