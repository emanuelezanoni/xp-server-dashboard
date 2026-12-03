import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import path from 'node:path';
import yaml from 'js-yaml';
import { isDomain, iconRevision } from './favicons.js';

const RESERVED_PATH_PREFIXES = ['/api', '/assets', '/icons', '/go'];
// Icon field: '' = automatic (logo named like the id, then the site's favicon, then a default emoji),
// a dashboard-icons slug ("jellyfin"), "favicon" / a domain / a site URL (favicon of that site),
// an image URL or /path, or "emoji:<key>" to force one of these built-in glyphs.
export const ICONS = new Set(['crab', 'folder', 'chart', 'document', 'window', 'home', 'media', 'terminal', 'lock', 'clip', 'globe', 'music', 'photo', 'download', 'shield', 'bell', 'tasks', 'mail', 'cloud', 'game']);

export function resolveDefaultConfigPath(baseDir) {
  const local = path.join(baseDir, '..', 'config', 'services.local.yaml');
  return fsSync.existsSync(local) ? local : path.join(baseDir, '..', 'config', 'services.example.yaml');
}

export function resolveExampleConfigPath(baseDir) {
  return process.env.EXAMPLE_CONFIG || path.join(baseDir, '..', 'config', 'services.example.yaml');
}

export class ConfigStore {
  constructor({ configPath, backupDir = null, backupKeep = 50, seedPath = null }) {
    this.configPath = path.resolve(configPath);
    this.backupDir = backupDir ? path.resolve(backupDir) : path.join(path.dirname(this.configPath), 'backups');
    this.backupKeep = Number.isInteger(backupKeep) && backupKeep > 0 ? backupKeep : 50;
    this.seedPath = seedPath ? path.resolve(seedPath) : null;
    this.current = null;
    this.writable = false;
  }

  // Seeds a missing catalog from the example file and reports whether the config directory is writable.
  async prepare() {
    const dir = path.dirname(this.configPath);
    if (!fsSync.existsSync(this.configPath)) {
      if (!this.seedPath || !fsSync.existsSync(this.seedPath)) {
        throw new Error(`Config file not found: ${this.configPath}`);
      }
      try {
        await fs.mkdir(dir, { recursive: true });
        await fs.copyFile(this.seedPath, this.configPath);
      } catch (error) {
        throw new Error(`Config file ${this.configPath} is missing and could not be created from the example (${error.code || error.message}). Check that the directory is writable by uid ${process.getuid?.() ?? '?'}.`);
      }
    }
    try {
      await fs.access(dir, fsSync.constants.W_OK);
      await fs.access(this.configPath, fsSync.constants.W_OK);
      this.writable = true;
    } catch {
      this.writable = false;
    }
    return { writable: this.writable };
  }

  async load() {
    const raw = await fs.readFile(this.configPath, 'utf8');
    const parsed = yaml.load(raw) || {};
    this.current = normalizeConfig(parsed);
    return this.current;
  }

  get() {
    if (!this.current) throw new Error('Config has not been loaded');
    return this.current;
  }

  safeConfig({ includeAdmin = false } = {}) {
    const cfg = this.get();
    return {
      title: cfg.title,
      subtitle: cfg.subtitle,
      theme: cfg.theme,
      services: cfg.services.map((service) => includeAdmin ? { ...service, iconRev: iconRevision(service) } : publicService(service)),
    };
  }

  async save(nextConfig, { reason = 'api-write' } = {}) {
    if (!this.writable) throw new Error('Config is read-only: the config directory or file is not writable by the dashboard process.');
    const normalized = normalizeConfig(nextConfig);
    await this.backup({ reason });
    const serialized = yaml.dump(denormalizeConfig(normalized), { lineWidth: 120, noRefs: true, sortKeys: false });
    await atomicWrite(this.configPath, serialized);
    this.current = normalized;
    return this.current;
  }

  async backup({ reason = 'manual' } = {}) {
    const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
    const safeReason = String(reason).replace(/[^a-z0-9-]/gi, '-').slice(0, 40) || 'backup';
    await fs.mkdir(this.backupDir, { recursive: true });
    const ext = path.extname(this.configPath) || '.yaml';
    const base = path.basename(this.configPath, ext);
    const target = path.join(this.backupDir, `${base}.backup-${stamp}-${safeReason}${ext}`);
    await fs.copyFile(this.configPath, target);
    await this.pruneBackups(`${base}.backup-`, ext);
    return target;
  }

  async pruneBackups(prefix, ext) {
    const names = (await fs.readdir(this.backupDir)).filter((name) => name.startsWith(prefix) && name.endsWith(ext)).sort();
    const stale = names.slice(0, Math.max(0, names.length - this.backupKeep));
    await Promise.all(stale.map((name) => fs.rm(path.join(this.backupDir, name), { force: true })));
    return stale;
  }
}

// iconRev changes when the favicon source changes, so browsers drop a cached /icons/site/<id>.
export function publicService({ url, ...service }) {
  // Server URLs stay private. A local service's URL points at the viewer's own device and the browser needs it to
  // check it; a bookmark is a public site anyway, and links straight to it.
  return { ...service, ...(service.local || service.bookmark ? { url } : {}), iconRev: iconRevision({ ...service, url }) };
}

export function normalizeConfig(parsed) {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('Config root must be an object');
  const services = Array.isArray(parsed.services) ? parsed.services.map(normalizeService) : [];
  ensureUniqueIds(services);
  ensureUniqueProxyPaths(services);
  return {
    title: stringOr(parsed.title, 'XP Server Dashboard', 80),
    subtitle: stringOr(parsed.subtitle, 'Local services, one ridiculous desktop.', 160),
    theme: normalizeTheme(parsed.theme),
    services,
  };
}

export function normalizeService(service) {
  if (!service || typeof service !== 'object' || Array.isArray(service)) throw new Error('Each service must be an object');
  const id = requiredString(service.id, 'id', 48);
  if (!/^[a-z0-9][a-z0-9-]*$/.test(id)) throw new Error(`Invalid service id '${id}': use lowercase letters, numbers, and dashes`);
  const name = requiredString(service.name, `name for ${id}`, 80);
  const url = normalizeTargetUrl(requiredString(service.url, `url for ${id}`, 600), id);
  // Local = runs on the device the dashboard is opened from (http://localhost:8384): the browser opens and checks it,
  // the server never probes or proxies it. Explicit only: a native (non-Docker) install may list its own 127.0.0.1 apps.
  // Bookmark = a website that is not part of this server (docs, webmail, a shop): listed under Favorites, never probed,
  // proxied or matched to a container.
  const bookmark = Boolean(service.bookmark);
  const local = Boolean(service.local) && !bookmark;
  const proxy = Boolean(service.proxy) && !local && !bookmark;
  const path = normalizeProxyPath(service.path || `/proxy/${id}/`, id);
  return {
    id,
    name,
    description: stringOr(service.description, '', 180),
    url,
    icon: normalizeIcon(service.icon),
    // For bookmarks the category is an optional folder inside Favorites.
    category: stringOr(service.category, bookmark ? '' : 'Services', 60),
    container: bookmark ? null : normalizeContainer(service.container, id),
    bookmark,
    local,
    proxy,
    path,
    statusPath: service.statusPath && !bookmark ? normalizeStatusPath(service.statusPath, id) : null,
    accent: normalizeAccent(service.accent),
  };
}

function denormalizeConfig(config) {
  return {
    title: config.title,
    subtitle: config.subtitle,
    theme: config.theme,
    services: config.services.map((service) => Object.fromEntries(Object.entries(service).filter(([key, value]) => value !== null && value !== '' && !((key === 'local' || key === 'bookmark') && !value)))),
  };
}

function normalizeTheme(theme) {
  return theme && typeof theme === 'object' && !Array.isArray(theme)
    ? {
        wallpaper: stringOr(theme.wallpaper, 'bliss', 40),
        clippy: theme.clippy !== false,
        clippyImage: stringOr(theme.clippyImage, '/assets/clippy.png', 180),
        startTitle: stringOr(theme.startTitle, 'Administrator', 80),
        startSubtitle: stringOr(theme.startSubtitle, 'Local services', 120),
        startAvatar: stringOr(theme.startAvatar, '🦞', 12),
        startHint: stringOr(theme.startHint, 'Click a shortcut to open the service. Proxied apps stay under this dashboard URL when enabled.', 240),
        startButton: stringOr(theme.startButton, 'start', 40),
        taskTitle: stringOr(theme.taskTitle, 'XP Server Dashboard', 80),
        sort: theme.sort === 'manual' ? 'manual' : 'name',
      }
    : {};
}

export function normalizeIcon(value) {
  const icon = String(value ?? '').trim();
  if (!icon) return '';
  // Bare glyph names ("media", "window") were only ever a last-resort fallback: they mean "automatic".
  if (ICONS.has(icon)) return '';
  if (icon.startsWith('emoji:')) return ICONS.has(icon.slice(6)) ? icon : '';
  if (/^[a-z0-9][a-z0-9-]{0,63}$/.test(icon)) return icon;
  if (icon === 'favicon') return icon;
  if (isDomain(icon)) return icon.toLowerCase(); // favicon of that site
  if (icon.length <= 300 && !icon.includes('..') && !/[\s"'<>`\\]/.test(icon)) {
    if (/^\/[a-zA-Z0-9/_.-]+$/.test(icon)) return icon;
    try {
      const url = new URL(icon);
      if (['http:', 'https:'].includes(url.protocol)) return url.toString();
    } catch {}
  }
  return '';
}

function normalizeContainer(value, id) {
  const name = String(value ?? '').trim();
  if (!name) return null;
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(name)) throw new Error(`Invalid container name for '${id}'`);
  return name;
}

function requiredString(value, field, max) {
  const out = String(value || '').trim();
  if (!out) throw new Error(`Missing required field: ${field}`);
  if (out.length > max) throw new Error(`${field} is too long`);
  return out;
}

function stringOr(value, fallback, max) {
  const out = String(value ?? '').trim() || fallback;
  if (out.length > max) throw new Error(`Value '${out.slice(0, 20)}...' is too long`);
  return out;
}

function normalizeTargetUrl(value, id) {
  let target;
  try { target = new URL(value); } catch { throw new Error(`Invalid URL for service '${id}'`); }
  if (!['http:', 'https:'].includes(target.protocol)) throw new Error(`Service '${id}' must use http/https`);
  target.hash = '';
  target.username = '';
  target.password = '';
  return target.toString().replace(/\/$/, '');
}

function normalizeProxyPath(rawPath, id) {
  const proxyPath = String(rawPath || '').trim();
  if (!proxyPath.startsWith('/')) throw new Error(`Proxy path for '${id}' must start with /`);
  if (proxyPath === '/' || proxyPath.includes('..') || proxyPath.includes('\\')) throw new Error(`Unsafe proxy path for '${id}'`);
  if (RESERVED_PATH_PREFIXES.some((prefix) => proxyPath === prefix || proxyPath.startsWith(`${prefix}/`))) {
    throw new Error(`Proxy path for '${id}' uses reserved prefix '${proxyPath}'`);
  }
  return proxyPath.endsWith('/') ? proxyPath : `${proxyPath}/`;
}

function normalizeStatusPath(rawPath, id) {
  const statusPath = String(rawPath || '').trim();
  if (!statusPath.startsWith('/') || statusPath.includes('..') || statusPath.includes('\\')) throw new Error(`Unsafe statusPath for '${id}'`);
  return statusPath;
}

function normalizeAccent(value) {
  const accent = String(value || '').trim();
  return /^#[0-9a-f]{6}$/i.test(accent) ? accent : null;
}

function ensureUniqueIds(services) {
  const seen = new Set();
  for (const service of services) {
    if (seen.has(service.id)) throw new Error(`Duplicate service id: ${service.id}`);
    seen.add(service.id);
  }
}

function ensureUniqueProxyPaths(services) {
  const seen = new Set();
  for (const service of services.filter((item) => item.proxy)) {
    if (seen.has(service.path)) throw new Error(`Duplicate proxy path: ${service.path}`);
    seen.add(service.path);
  }
}

async function atomicWrite(filePath, data) {
  const dir = path.dirname(filePath);
  const tmp = path.join(dir, `.${path.basename(filePath)}.${process.pid}.${Date.now()}.tmp`);
  await fs.writeFile(tmp, data, 'utf8');
  await fs.rename(tmp, filePath);
}
