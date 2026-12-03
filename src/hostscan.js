import fs from 'node:fs/promises';
import net from 'node:net';
import tls from 'node:tls';
import { appFamily } from './docker.js';

// Host discovery: web UIs listening directly on the host (Webmin, Cockpit, AdGuard Home installed natively, ...)
// that the Docker view cannot see. TCP connect scan of ONE configured host, then a plain GET / on open ports
// to name what answers. Optionally reads the Caddyfile (read-only mount) to prefer the HTTPS subdomain over host:port.

// Never probed: not web UIs, and an HTTP request would only add noise to their logs.
const NOT_WEB = new Set([21, 22, 23, 25, 53, 110, 111, 135, 139, 143, 445, 465, 587, 631, 853, 993, 995, 2049, 2375, 2376, 3306, 3389, 5432, 5900, 6379, 6881, 11211, 22000, 27017, 51820]);

// title/body/server patterns -> app. First match wins.
const KNOWN_APPS = [
  { test: (p) => /\bwebmin\b/i.test(p.title), app: { slug: 'webmin', name: 'Webmin', description: 'Server management' } },
  { test: (p) => /\busermin\b/i.test(p.title), app: { slug: 'usermin', name: 'Usermin', description: 'User account tools' } },
  { test: (p) => /\bcockpit\b/i.test(p.setCookie) || /cockpit/i.test(p.title) || /\bcockpit\b/i.test(p.body.slice(0, 4096)), app: { slug: 'cockpit', name: 'Cockpit', description: 'Server admin console' } },
  { test: (p) => /adguard/i.test(p.title) || /adguard/i.test(p.body.slice(0, 8192)), app: { slug: 'adguard-home', name: 'AdGuard Home', description: 'DNS and ad blocking' } },
  { test: (p) => /pi-hole/i.test(p.title), app: { slug: 'pi-hole', name: 'Pi-hole', description: 'DNS and ad blocking' } },
  { test: (p) => /syncthing/i.test(p.title) || /syncthing/i.test(p.body.slice(0, 8192)), app: { slug: 'syncthing', name: 'Syncthing', description: 'File sync' } },
  { test: (p) => /qbittorrent/i.test(p.title), app: { slug: 'qbittorrent', name: 'qBittorrent', description: 'Torrent client' } },
  { test: (p) => /portainer/i.test(p.title), app: { slug: 'portainer', name: 'Portainer', description: 'Docker containers' } },
  { test: (p) => /netdata/i.test(p.title), app: { slug: 'netdata', name: 'Netdata', description: 'Live system metrics' } },
  { test: (p) => /proxmox/i.test(p.title), app: { slug: 'proxmox', name: 'Proxmox VE', description: 'Virtualization' } },
  { test: (p) => /home assistant/i.test(p.title), app: { slug: 'home-assistant', name: 'Home Assistant', description: 'Home automation' } },
  { test: (p) => /grafana/i.test(p.title), app: { slug: 'grafana', name: 'Grafana', description: 'Dashboards and metrics' } },
  { test: (p) => /uptime kuma/i.test(p.title), app: { slug: 'uptime-kuma', name: 'Uptime Kuma', description: 'Uptime monitoring' } },
  { test: (p) => /jellyfin/i.test(p.title), app: { slug: 'jellyfin', name: 'Jellyfin', description: 'Media server' } },
  { test: (p) => /plex/i.test(p.title), app: { slug: 'plex', name: 'Plex', description: 'Media server' } },
  { test: (p) => /\bcups\b/i.test(p.title), app: { slug: 'cups', name: 'CUPS', description: 'Printing' } },
];

const FAMILY_FOR_HOST_APPS = { webmin: 'System', usermin: 'System', cockpit: 'System', proxmox: 'System', cups: 'System', 'home-assistant': 'Home' };

export function parsePortSpec(spec = '1-65535') {
  const out = new Set();
  for (const part of String(spec).split(/[\s,]+/).filter(Boolean)) {
    const match = part.match(/^(\d{1,5})(?:-(\d{1,5}))?$/);
    if (!match) throw new Error(`Invalid port spec '${part}'`);
    const from = Number(match[1]);
    const to = Number(match[2] || match[1]);
    if (from < 1 || to > 65535 || from > to) throw new Error(`Invalid port range '${part}'`);
    for (let port = from; port <= to; port += 1) out.add(port);
  }
  return [...out].sort((a, b) => a - b);
}

function tcpOpen(host, port, timeoutMs) {
  return new Promise((resolve) => {
    const socket = net.connect({ host, port });
    const done = (open) => { socket.destroy(); resolve(open); };
    socket.setTimeout(timeoutMs, () => done(false));
    socket.once('connect', () => done(true));
    socket.on('error', () => done(false));
  });
}

export async function scanPorts(host, ports, { concurrency = 512, timeoutMs = 400 } = {}) {
  const open = [];
  let next = 0;
  async function worker() {
    while (next < ports.length) {
      const port = ports[next];
      next += 1;
      if (await tcpOpen(host, port, timeoutMs)) open.push(port);
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, ports.length) }, worker));
  return open.sort((a, b) => a - b);
}

export function parseHttpResponse(raw) {
  const text = raw.toString('latin1');
  const status = text.match(/^HTTP\/\d(?:\.\d)?\s+(\d{3})/);
  if (!status) return null;
  const split = text.indexOf('\r\n\r\n');
  const head = split === -1 ? text : text.slice(0, split);
  const body = split === -1 ? '' : raw.subarray(Buffer.byteLength(text.slice(0, split + 4), 'latin1')).toString('utf8');
  const header = (name) => (head.match(new RegExp(`^${name}:\\s*(.*)$`, 'im')) || [])[1]?.trim() || '';
  const title = (body.match(/<title[^>]*>([^<]{0,200})/i) || [])[1]?.replace(/\s+/g, ' ').trim() || '';
  return { status: Number(status[1]), server: header('server'), location: header('location'), setCookie: header('set-cookie'), title, body: body.slice(0, 16384) };
}

// One raw GET over TLS or plain TCP. Certificates are not verified: home-lab admin UIs are self-signed,
// and this only reads a login page title from the configured host.
function rawGet(host, port, pathname, { secure, timeoutMs }) {
  return new Promise((resolve) => {
    const chunks = [];
    let size = 0;
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(value);
    };
    const request = () => socket.write(`GET ${pathname} HTTP/1.1\r\nHost: ${host}:${port}\r\nUser-Agent: xp-server-dashboard\r\nAccept: text/html\r\nConnection: close\r\n\r\n`);
    const socket = secure
      ? tls.connect({ host, port, rejectUnauthorized: false, servername: net.isIP(host) ? undefined : host, ALPNProtocols: ['http/1.1'] }, request)
      : net.connect({ host, port }, request);
    socket.setTimeout(timeoutMs, () => finish(chunks.length ? parseHttpResponse(Buffer.concat(chunks)) : null));
    socket.on('data', (chunk) => {
      chunks.push(chunk);
      size += chunk.length;
      if (size > 65536) finish(parseHttpResponse(Buffer.concat(chunks)));
    });
    socket.once('end', () => finish(parseHttpResponse(Buffer.concat(chunks))));
    socket.once('close', () => finish(chunks.length ? parseHttpResponse(Buffer.concat(chunks)) : null));
    socket.on('error', () => finish(null));
  });
}

// TLS first (an HTTP request to a TLS port is just garbage), then plain HTTP. Follows one same-server redirect
// so "302 /login.html" still yields a page title.
export async function probeHttp(host, port, { timeoutMs = 2500 } = {}) {
  for (const secure of [true, false]) {
    let page = await rawGet(host, port, '/', { secure, timeoutMs });
    if (!page) continue;
    const scheme = secure ? 'https' : 'http';
    // Plain request answered with "go to https://same-port": it is a TLS service we failed to greet.
    if (!secure && /^https:/i.test(page.location)) continue;
    if (page.status >= 300 && page.status < 400 && page.location) {
      let next = null;
      try {
        const target = new URL(page.location, `${scheme}://${host}:${port}/`);
        if (Number(target.port || (target.protocol === 'https:' ? 443 : 80)) === port) next = target.pathname + target.search;
      } catch { /* odd Location: keep the redirect page */ }
      if (next && next !== '/') {
        const followed = await rawGet(host, port, next, { secure, timeoutMs });
        if (followed) page = { ...followed, redirectedFrom: page.status, setCookie: page.setCookie || followed.setCookie };
      }
    }
    return { scheme, ...page };
  }
  return null;
}

export function identify(page) {
  const probe = { title: page.title || '', body: page.body || '', server: page.server || '', setCookie: page.setCookie || '' };
  return KNOWN_APPS.find((entry) => entry.test(probe))?.app || null;
}

// Error pages at "/" (an API answering 400/404) are not something to put on a dashboard.
export function looksLikeWebUi(page) {
  if (!page) return false;
  if (page.status >= 500) return false;
  if ([400, 404, 405, 426].includes(page.status) && !identify(page)) return false;
  return true;
}

/* ---------------------------------------------------------------- Caddyfile */

function parseUpstream(token) {
  const raw = String(token).trim();
  if (!raw || /^[@/*{]/.test(raw)) return null;
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `http://${raw}`;
  let url;
  try { url = new URL(withScheme); } catch { return null; }
  if (!/^https?:$/.test(url.protocol) || !url.hostname || url.hostname.includes('{')) return null;
  const scheme = url.protocol.slice(0, -1);
  return { scheme, host: url.hostname.replace(/^\[|\]$/g, '').toLowerCase(), port: Number(url.port || (scheme === 'https' ? 443 : 80)) };
}

// Minimal Caddyfile reader: top-level site blocks and their reverse_proxy upstreams. Snippets and the
// global options block are skipped; a site without reverse_proxy (respond/file_server only) is ignored.
export function parseCaddyfile(text) {
  const sites = [];
  let depth = 0;
  let current = null;
  for (const rawLine of String(text).split(/\r?\n/)) {
    const line = rawLine.replace(/(^|\s)#.*$/, '').trim();
    if (!line) continue;
    if (depth === 0 && line.endsWith('{')) {
      const label = line.slice(0, -1).trim();
      current = null;
      if (label && !label.startsWith('(')) {
        const hosts = label.split(/[\s,]+/).filter(Boolean).map((address) => {
          const plain = /^https?:\/\//i.test(address);
          const host = address.replace(/^https?:\/\//i, '').replace(/:\d+$/, '').replace(/\/.*$/, '').toLowerCase();
          return { host, scheme: /^http:\/\//i.test(address) ? 'http' : 'https', explicit: plain };
        }).filter((item) => item.host && !item.host.startsWith('*') && item.host.includes('.'));
        if (hosts.length) {
          current = { host: hosts[0].host, url: `${hosts[0].scheme}://${hosts[0].host}`, upstreams: [] };
          sites.push(current);
        }
      }
    } else if (current) {
      const match = line.match(/^reverse_proxy\s+(.*?)\s*\{?$/);
      if (match) {
        for (const token of match[1].split(/\s+/)) {
          const upstream = parseUpstream(token);
          if (upstream) current.upstreams.push(upstream);
        }
      }
    }
    for (const char of line) {
      if (char === '{') depth += 1;
      else if (char === '}') depth = Math.max(0, depth - 1);
    }
    if (depth === 0) current = null;
  }
  return sites.filter((site) => site.upstreams.length);
}

// Which public URL fronts a host port or a container? Prefers sites with a single upstream (the UI itself).
export function createCaddyIndex(sites, hostAddresses = []) {
  const local = new Set(['localhost', '127.0.0.1', '::1', 'host.docker.internal', ...hostAddresses.map((item) => String(item).toLowerCase())]);
  const byHostPort = new Map();
  const byContainer = new Map();
  const byUpstreamName = new Map();
  const bySite = new Map();
  for (const site of sites) {
    bySite.set(site.host, site);
    for (const upstream of site.upstreams) {
      const onHost = local.has(upstream.host);
      const map = onHost ? byHostPort : byContainer;
      const mapKey = onHost ? upstream.port : `${upstream.host}:${upstream.port}`;
      if (!map.has(mapKey)) map.set(mapKey, site.url);
      if (!onHost && !net.isIP(upstream.host) && !byUpstreamName.has(upstream.host)) byUpstreamName.set(upstream.host, site.url);
    }
  }
  return {
    sites,
    forHostPort: (port) => byHostPort.get(Number(port)) || null,
    // Container by name/compose service on its internal port, or by a published host port; failing that,
    // by name alone (reverse_proxy ledger:8000 for a container that publishes nothing).
    forContainer(container) {
      const names = [container.name, container.composeService].filter(Boolean).map((item) => item.toLowerCase());
      for (const port of container.ports || []) {
        for (const name of names) {
          const url = byContainer.get(`${name}:${port.private}`);
          if (url) return url;
        }
        const url = byHostPort.get(port.public);
        if (url) return url;
      }
      for (const name of names) {
        const url = byUpstreamName.get(name);
        if (url) return url;
      }
      return null;
    },
    // Host ports behind a public URL (https://adguard.example -> [3000]).
    portsForUrl(url) {
      let parsed;
      try { parsed = new URL(url); } catch { return []; }
      const site = bySite.get(parsed.hostname.toLowerCase());
      if (!site) return [];
      return site.upstreams.filter((upstream) => local.has(upstream.host)).map((upstream) => upstream.port);
    },
    isLocal: (host) => local.has(String(host).toLowerCase()),
  };
}

export async function loadCaddyIndex(caddyfile, hostAddresses) {
  if (!caddyfile) return { index: createCaddyIndex([], hostAddresses), error: null, enabled: false };
  try {
    return { index: createCaddyIndex(parseCaddyfile(await fs.readFile(caddyfile, 'utf8')), hostAddresses), error: null, enabled: true };
  } catch (error) {
    return { index: createCaddyIndex([], hostAddresses), error: `Caddyfile: ${error.code || error.message}`, enabled: true };
  }
}

/* ---------------------------------------------------------------- scanner */

function slugify(value) {
  return String(value).toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48);
}

function prettify(value) {
  return String(value).replace(/[-_]+/g, ' ').replace(/\b\w/g, (char) => char.toUpperCase()).trim();
}

// Catalog services that already point at a host port (directly, or through a Caddy site).
export function catalogPorts(services, caddy) {
  const out = new Map();
  for (const service of services) {
    let url;
    try { url = new URL(service.url); } catch { continue; }
    const ports = caddy.isLocal(url.hostname) || /^(\d{1,3}\.){3}\d{1,3}$/.test(url.hostname)
      ? [Number(url.port || (url.protocol === 'https:' ? 443 : 80))]
      : caddy.portsForUrl(service.url);
    for (const port of ports) {
      if (!out.has(port)) out.set(port, []);
      out.get(port).push(service.id);
    }
  }
  return out;
}

function serviceKeys(service) {
  return [service.id, service.icon, service.container].filter(Boolean).map((item) => String(item).toLowerCase().replace(/^(emoji:|https?:\/\/)/, ''));
}

export function createHostScanner({
  target = process.env.HOST_SCAN_TARGET || process.env.DOCKER_LINK_HOST || '',
  linkHost = process.env.DOCKER_LINK_HOST || '',
  ports = process.env.HOST_SCAN_PORTS || '1-65535',
  exclude = process.env.HOST_SCAN_EXCLUDE || '',
  hostAddresses = String(process.env.HOST_ADDRESSES || '').split(/[\s,]+/).filter(Boolean),
  caddyfile = process.env.CADDYFILE || '',
  enabled = process.env.HOST_SCAN !== 'false',
  cacheMs = 5 * 60 * 1000,
  connectTimeoutMs = 400,
  probeTimeoutMs = 2500,
} = {}) {
  const active = Boolean(enabled && target);
  let portList = [];
  let configError = null;
  try {
    const skip = new Set([...NOT_WEB, ...(exclude ? parsePortSpec(exclude) : [])]);
    portList = parsePortSpec(ports).filter((port) => !skip.has(port));
  } catch (error) { configError = error.message; }
  const addresses = [...new Set([target, linkHost, ...hostAddresses].filter(Boolean))];
  let cache = null;
  let inflight = null;

  async function scan() {
    const started = Date.now();
    const open = await scanPorts(target, portList, { timeoutMs: connectTimeoutMs });
    const probed = [];
    for (let i = 0; i < open.length; i += 16) {
      const batch = open.slice(i, i + 16);
      probed.push(...await Promise.all(batch.map(async (port) => ({ port, page: await probeHttp(target, port, { timeoutMs: probeTimeoutMs }).catch(() => null) }))));
    }
    return { scannedAt: Date.now(), ms: Date.now() - started, open, probed };
  }

  async function raw({ fresh = false } = {}) {
    if (!fresh && cache && Date.now() - cache.scannedAt < cacheMs) return cache;
    if (!inflight) {
      inflight = scan().then((result) => { cache = result; return result; }).finally(() => { inflight = null; });
    }
    return inflight;
  }

  // containerPorts: host ports published by containers (listed in the Docker view, not here).
  async function overview(services, { containerPorts = new Set(), fresh = false } = {}) {
    const { index: caddy, error: caddyError, enabled: caddyEnabled } = await loadCaddyIndex(caddyfile, addresses);
    const base = { enabled: active, target: target || null, caddy: { enabled: caddyEnabled, error: caddyError, sites: caddy.sites.length } };
    if (!active) return { ...base, error: target ? null : 'Set HOST_SCAN_TARGET (or DOCKER_LINK_HOST) to scan the host', services: [] };
    if (configError) return { ...base, error: configError, services: [] };
    let result;
    try { result = await raw({ fresh }); } catch (error) { return { ...base, error: error.message, services: [] }; }
    const taken = catalogPorts(services, caddy);
    const grouped = new Map();
    for (const { port, page } of result.probed) {
      if (containerPorts.has(port) || !looksLikeWebUi(page)) continue;
      const app = identify(page);
      const caddyUrl = caddy.forHostPort(port);
      const fromCaddy = caddyUrl ? new URL(caddyUrl).hostname.split('.')[0] : null;
      const key = app?.slug || (fromCaddy && appFamily(fromCaddy) ? fromCaddy : `port-${port}`);
      if (!grouped.has(key)) grouped.set(key, { key, app, fromCaddy, entries: [] });
      grouped.get(key).entries.push({ port, page, caddyUrl });
    }
    const out = [];
    for (const group of grouped.values()) {
      // The UI port: the one Caddy fronts, else the first one that is not a redirect to elsewhere.
      group.entries.sort((a, b) => Boolean(b.caddyUrl) - Boolean(a.caddyUrl) || a.port - b.port);
      const main = group.entries[0];
      const slug = group.app?.slug || (group.fromCaddy && !group.key.startsWith('port-') ? group.fromCaddy : null);
      // Named only by its Caddy subdomain ("adguard"): borrow the proper name from the known apps.
      if (!group.app && slug) group.app = KNOWN_APPS.map((entry) => entry.app).find((app) => app.slug === slug || app.slug.split('-')[0] === slug) || null;
      const linked = new Set(group.entries.flatMap((entry) => taken.get(entry.port) || []));
      if (slug) {
        const family = slug.split('-')[0];
        for (const service of services) {
          if (serviceKeys(service).some((key) => key === slug || key === family || key.split('-')[0] === family)) linked.add(service.id);
        }
      }
      const title = main.page.title && !/^(loading|login|sign in|log in)\b/i.test(main.page.title) ? main.page.title : '';
      const name = group.app?.name || (slug ? prettify(slug) : title || `Port ${main.port}`);
      const url = main.caddyUrl || `${main.page.scheme}://${linkHost || target}:${main.port}`;
      const id = slugify(slug || name) || `port-${main.port}`;
      const category = (slug && (FAMILY_FOR_HOST_APPS[slug] || guessFromCatalog(slug, services))) || '';
      out.push({
        key: group.key,
        name,
        app: slug,
        title: main.page.title || '',
        server: main.page.server || '',
        ports: group.entries.map((entry) => ({ port: entry.port, scheme: entry.page.scheme, status: entry.page.status, url: entry.caddyUrl || null })),
        url,
        services: [...linked],
        suggestion: linked.size ? null : { id, name, description: group.app?.description || '', url, icon: slug || '', category, port: main.port },
      });
    }
    out.sort((a, b) => Boolean(a.services.length) - Boolean(b.services.length) || a.ports[0].port - b.ports[0].port);
    return { ...base, error: null, scannedAt: result.scannedAt, ms: result.ms, scannedPorts: portList.length, openPorts: result.open.length, services: out };
  }

  return { enabled: active, overview, caddyIndex: () => loadCaddyIndex(caddyfile, addresses) };
}

function guessFromCatalog(slug, services) {
  const family = appFamily(slug);
  if (!family) return '';
  const counts = new Map();
  for (const service of services) {
    if (appFamily(service.id, service.icon, service.container) !== family) continue;
    counts.set(service.category || 'Services', (counts.get(service.category || 'Services') || 0) + 1);
  }
  return [...counts].sort((a, b) => b[1] - a[1])[0]?.[0] || family;
}
