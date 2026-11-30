import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';

// Site favicons as a logo fallback: reads <link rel="icon"/"apple-touch-icon">, the web manifest and the usual
// /favicon.* paths of a service, picks the best candidate, caches it. Only catalog URLs are ever fetched.

const MAX_HTML = 1024 * 1024;
const MAX_ICON = 512 * 1024;
const MISS_TTL_MS = 60 * 60 * 1000;
const IMAGE_EXT = /\.(png|svg|ico|jpe?g|gif|webp|avif)(\?.*)?$/i;
const DOMAIN_RE = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+(:\d{1,5})?$/i;

export function isDomain(value) {
  return DOMAIN_RE.test(String(value || '')) && /\.[a-z]{2,}(:\d+)?$/i.test(String(value));
}

export function isImageUrl(value) {
  const text = String(value || '');
  if (text.startsWith('/')) return true;
  if (!/^https?:\/\//i.test(text)) return false;
  try { return IMAGE_EXT.test(new URL(text).pathname); } catch { return false; }
}

// Which site a service's favicon comes from: `icon: latex.example.org` or `icon: https://site/` point elsewhere,
// anything else uses the service URL itself.
export function faviconSite(service) {
  const icon = String(service.icon || '');
  if (isDomain(icon)) return `https://${icon}`;
  if (/^https?:\/\//i.test(icon) && !isImageUrl(icon)) return icon;
  return service.url;
}

export function iconRevision(service) {
  return crypto.createHash('sha1').update(`${faviconSite(service) || ''}|${service.icon || ''}`).digest('hex').slice(0, 10);
}

/* ------------------------------------------------------------- parsing */

function parseAttributes(tag) {
  const attrs = {};
  const re = /([a-zA-Z_:][-a-zA-Z0-9_:.]*)\s*(?:=\s*("([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g;
  let match;
  while ((match = re.exec(tag))) attrs[match[1].toLowerCase()] = match[3] ?? match[4] ?? match[5] ?? '';
  return attrs;
}

// <link> tags whose quoted attributes may contain '>' (inline SVG data URIs do).
export function extractLinkTags(html) {
  const tags = [];
  const lower = html.toLowerCase();
  let i = 0;
  while ((i = lower.indexOf('<link', i)) !== -1) {
    let j = i + 5;
    let quote = null;
    for (; j < html.length; j += 1) {
      const ch = html[j];
      if (quote) { if (ch === quote) quote = null; }
      else if (ch === '"' || ch === "'") quote = ch;
      else if (ch === '>') break;
    }
    tags.push(parseAttributes(html.slice(i + 5, j)));
    i = j + 1;
  }
  return tags;
}

function largestSize(sizes = '') {
  if (/any/i.test(sizes)) return 512;
  return Math.max(0, ...String(sizes).split(/\s+/).map((s) => Number(s.split(/x/i)[0]) || 0));
}

export function iconCandidates(html, baseUrl) {
  const out = [];
  let manifest = null;
  for (const link of extractLinkTags(html)) {
    const rel = String(link.rel || '').toLowerCase().split(/\s+/);
    if (!link.href) continue;
    let href;
    try { href = link.href.startsWith('data:') ? link.href : new URL(link.href, baseUrl).toString(); } catch { continue; }
    if (rel.includes('manifest')) { manifest = href; continue; }
    if (rel.includes('mask-icon')) continue; // monochrome Safari pin, looks wrong as a logo
    const apple = rel.includes('apple-touch-icon') || rel.includes('apple-touch-icon-precomposed');
    if (!apple && !rel.includes('icon')) continue;
    const type = String(link.type || '').toLowerCase();
    const svg = type.includes('svg') || /^data:image\/svg/i.test(href) || /\.svg(\?|$)/i.test(href);
    const size = largestSize(link.sizes);
    const score = svg ? 1000 : apple ? 500 + (size || 180) : /\.ico(\?|$)|icon$/i.test(href) && !size ? 16 : size || 24;
    out.push({ href, score });
  }
  return { icons: out.sort((a, b) => b.score - a.score), manifest };
}

export function manifestCandidates(json, manifestUrl) {
  const icons = Array.isArray(json?.icons) ? json.icons : [];
  return icons
    .filter((icon) => icon?.src && !/monochrome/.test(icon.purpose || ''))
    .map((icon) => {
      let href;
      try { href = new URL(icon.src, manifestUrl).toString(); } catch { return null; }
      const svg = /svg/.test(icon.type || '') || /\.svg(\?|$)/i.test(href);
      return { href, score: svg ? 900 : 400 + Math.min(largestSize(icon.sizes), 512) };
    })
    .filter(Boolean);
}

export function decodeDataUri(uri) {
  const match = /^data:([^;,]*)(;base64)?,(.*)$/is.exec(uri);
  if (!match) return null;
  const type = (match[1] || 'text/plain').toLowerCase();
  let body;
  try { body = match[2] ? Buffer.from(match[3], 'base64') : Buffer.from(decodeURIComponent(match[3]), 'utf8'); } catch { return null; }
  return { body, type };
}

// Content sniffing: never trust a login page that answers 200 with HTML.
export function sniffImage(body, declared = '') {
  if (!body?.length || body.length > MAX_ICON) return null;
  const head = body.subarray(0, 512).toString('latin1');
  if (body[0] === 0x89 && head.startsWith('\x89PNG')) return 'image/png';
  if (body[0] === 0 && body[1] === 0 && body[2] === 1 && body[3] === 0) return 'image/x-icon';
  if (body[0] === 0xff && body[1] === 0xd8) return 'image/jpeg';
  if (head.startsWith('GIF8')) return 'image/gif';
  if (head.startsWith('RIFF') && head.slice(8, 12) === 'WEBP') return 'image/webp';
  if (/<svg[\s>]/i.test(body.subarray(0, 4096).toString('utf8')) && !/<html[\s>]/i.test(head)) return 'image/svg+xml';
  return /^image\/(avif)/.test(declared) ? declared : null;
}

/* ------------------------------------------------------------- fetching */

// Plain GET with redirects, size cap and timeout; self-signed certificates are accepted because LAN admin UIs use them.
export function fetchRaw(url, { maxBytes = MAX_HTML, timeoutMs = 5000, redirects = 5 } = {}) {
  return new Promise((resolve, reject) => {
    let target;
    try { target = new URL(url); } catch { return reject(new Error('bad url')); }
    if (!['http:', 'https:'].includes(target.protocol)) return reject(new Error('unsupported protocol'));
    const lib = target.protocol === 'https:' ? https : http;
    const req = lib.get(target, {
      rejectUnauthorized: false,
      timeout: timeoutMs,
      headers: { 'User-Agent': 'Mozilla/5.0 (xp-server-dashboard favicon fetcher)', Accept: '*/*' },
    }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && redirects > 0) {
        res.resume();
        return resolve(fetchRaw(new URL(res.headers.location, target).toString(), { maxBytes, timeoutMs, redirects: redirects - 1 }));
      }
      const chunks = [];
      let size = 0;
      res.on('data', (chunk) => {
        size += chunk.length;
        if (size > maxBytes) { req.destroy(); return; }
        chunks.push(chunk);
      });
      res.on('end', () => resolve({ status: res.statusCode, type: String(res.headers['content-type'] || ''), body: Buffer.concat(chunks), url: target.toString() }));
      res.on('error', reject);
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
  });
}

export function createFaviconStore({ cacheDir, fetchImpl = fetchRaw, normalizeSvg = (body) => body } = {}) {
  const memory = new Map();
  const misses = new Map();
  const inflight = new Map();
  const keyFor = (site) => crypto.createHash('sha1').update(site).digest('hex').slice(0, 16);

  async function readCached(key) {
    if (!cacheDir) return null;
    for (const [ext, type] of [['svg', 'image/svg+xml'], ['png', 'image/png'], ['ico', 'image/x-icon'], ['jpg', 'image/jpeg'], ['gif', 'image/gif'], ['webp', 'image/webp']]) {
      try { return { body: await fs.readFile(path.join(cacheDir, `site-${key}.${ext}`)), type }; } catch {}
    }
    return null;
  }

  async function writeCached(key, icon) {
    if (!cacheDir) return;
    const ext = { 'image/svg+xml': 'svg', 'image/png': 'png', 'image/x-icon': 'ico', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp' }[icon.type];
    if (!ext) return;
    try {
      await fs.mkdir(cacheDir, { recursive: true });
      const target = path.join(cacheDir, `site-${key}.${ext}`);
      await fs.writeFile(`${target}.tmp`, icon.body);
      await fs.rename(`${target}.tmp`, target);
    } catch {}
  }

  async function loadCandidate(href) {
    if (href.startsWith('data:')) {
      const data = decodeDataUri(href);
      const type = data && sniffImage(data.body, data.type);
      return type ? { body: data.body, type } : null;
    }
    try {
      const res = await fetchImpl(href, { maxBytes: MAX_ICON });
      if (res.status !== 200) return null;
      const type = sniffImage(res.body, res.type);
      return type ? { body: res.body, type } : null;
    } catch { return null; }
  }

  async function discover(site) {
    const candidates = [];
    let base = site;
    try {
      const page = await fetchImpl(site, { maxBytes: MAX_HTML });
      base = page.url || site;
      const { icons, manifest } = iconCandidates(page.body.toString('utf8'), base);
      candidates.push(...icons);
      if (manifest) {
        try {
          const res = await fetchImpl(manifest, { maxBytes: 256 * 1024 });
          if (res.status === 200) candidates.push(...manifestCandidates(JSON.parse(res.body.toString('utf8')), manifest));
        } catch {}
      }
    } catch {}
    const origin = new URL(base).origin;
    candidates.push({ href: `${origin}/apple-touch-icon.png`, score: 3 }, { href: `${origin}/favicon.svg`, score: 2 }, { href: `${origin}/favicon.ico`, score: 1 });
    candidates.sort((a, b) => b.score - a.score);
    const seen = new Set();
    for (const candidate of candidates) {
      if (seen.has(candidate.href)) continue;
      seen.add(candidate.href);
      const icon = await loadCandidate(candidate.href);
      if (icon) return icon.type === 'image/svg+xml' ? { ...icon, body: normalizeSvg(icon.body) } : icon;
    }
    return null;
  }

  async function get(site) {
    if (!site || !/^https?:\/\//i.test(site)) return null;
    const key = keyFor(site);
    if (memory.has(key)) return memory.get(key);
    const miss = misses.get(key);
    if (miss && Date.now() - miss < MISS_TTL_MS) return null;
    if (!inflight.has(key)) {
      inflight.set(key, (async () => {
        let icon = await readCached(key);
        if (!icon) {
          icon = await discover(site);
          if (icon) await writeCached(key, icon);
        }
        if (icon) memory.set(key, icon);
        else misses.set(key, Date.now());
        return icon;
      })().finally(() => inflight.delete(key)));
    }
    return inflight.get(key);
  }

  return { get };
}
