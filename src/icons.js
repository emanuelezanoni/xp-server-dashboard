import fs from 'node:fs/promises';
import path from 'node:path';

// Service logos by slug (jellyfin, sonarr, adguard-home, ...) from the community dashboard-icons sets.
// Fetched server-side once, cached on disk, then served same-origin: the browser never talks to a CDN,
// and icons keep working when the internet does not.

export const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;

const DEFAULT_SOURCES = [
  { url: 'https://cdn.jsdelivr.net/gh/homarr-labs/dashboard-icons/svg/{slug}.svg', type: 'image/svg+xml', ext: 'svg' },
  { url: 'https://cdn.jsdelivr.net/gh/selfhst/icons@main/svg/{slug}.svg', type: 'image/svg+xml', ext: 'svg' },
  { url: 'https://cdn.jsdelivr.net/gh/homarr-labs/dashboard-icons/png/{slug}.png', type: 'image/png', ext: 'png' },
  { url: 'https://cdn.jsdelivr.net/gh/selfhst/icons@main/png/{slug}.png', type: 'image/png', ext: 'png' },
];

// Common ids that differ from the icon slug.
export const SLUG_ALIASES = {
  adguard: 'adguard-home',
  adguardhome: 'adguard-home',
  qbit: 'qbittorrent',
  ha: 'home-assistant',
  hass: 'home-assistant',
  pihole: 'pi-hole',
  npm: 'nginx-proxy-manager',
  seerr: 'jellyseerr',
  kuma: 'uptime-kuma',
  paperless: 'paperless-ngx',
  'immich-server': 'immich',
  'docker-socket-proxy': 'docker',
  'qbittorrent-nox': 'qbittorrent',
};

const MAX_BYTES = 512 * 1024;
const MISS_TTL_MS = 6 * 60 * 60 * 1000;

export function resolveSlug(value) {
  const slug = String(value || '').toLowerCase().trim();
  if (!SLUG_RE.test(slug)) return null;
  return SLUG_ALIASES[slug] || slug;
}

// Drops fixed width/height from the root <svg> when it has a viewBox, so every logo scales to its box.
export function normalizeSvg(buffer) {
  const text = buffer.toString('utf8');
  const match = text.match(/<svg\b[^>]*>/i);
  if (!match || !/\bviewBox\s*=/i.test(match[0])) return buffer;
  const root = match[0].replace(/\s(width|height)\s*=\s*("[^"]*"|'[^']*')/gi, '');
  return Buffer.from(text.replace(match[0], root), 'utf8');
}

export function createIconStore({ cacheDir, remote = true, sources = DEFAULT_SOURCES, fetchImpl = (...args) => fetch(...args), timeoutMs = 5000 } = {}) {
  const memory = new Map();
  const misses = new Map();
  const inflight = new Map();

  async function readCached(slug) {
    if (!cacheDir) return null;
    for (const [ext, type] of [['svg', 'image/svg+xml'], ['png', 'image/png']]) {
      try {
        const body = await fs.readFile(path.join(cacheDir, `${slug}.${ext}`));
        return { body: ext === 'svg' ? normalizeSvg(body) : body, type };
      } catch {}
    }
    return null;
  }

  async function writeCached(slug, ext, body) {
    if (!cacheDir) return;
    try {
      await fs.mkdir(cacheDir, { recursive: true });
      const target = path.join(cacheDir, `${slug}.${ext}`);
      const tmp = `${target}.${process.pid}.tmp`;
      await fs.writeFile(tmp, body);
      await fs.rename(tmp, target);
    } catch {
      // Read-only config dir: memory cache still works.
    }
  }

  async function download(slug) {
    for (const source of sources) {
      try {
        const response = await fetchImpl(source.url.replace('{slug}', slug), { signal: AbortSignal.timeout(timeoutMs), redirect: 'follow' });
        if (!response.ok) { response.body?.cancel?.().catch(() => {}); continue; }
        const body = Buffer.from(await response.arrayBuffer());
        if (!body.length || body.length > MAX_BYTES) continue;
        if (source.ext === 'svg' && !/<svg[\s>]/i.test(body.subarray(0, 4096).toString('utf8'))) continue;
        const clean = source.ext === 'svg' ? normalizeSvg(body) : body;
        await writeCached(slug, source.ext, clean);
        return { body: clean, type: source.type };
      } catch {}
    }
    return null;
  }

  async function get(rawSlug) {
    const slug = resolveSlug(rawSlug);
    if (!slug) return { error: 'invalid' };
    if (memory.has(slug)) return memory.get(slug);
    const miss = misses.get(slug);
    if (miss && Date.now() - miss < MISS_TTL_MS) return null;
    if (!inflight.has(slug)) {
      inflight.set(slug, (async () => {
        const icon = (await readCached(slug)) || (remote ? await download(slug) : null);
        if (icon) memory.set(slug, icon);
        else misses.set(slug, Date.now());
        return icon;
      })().finally(() => inflight.delete(slug)));
    }
    return inflight.get(slug);
  }

  return { get };
}
