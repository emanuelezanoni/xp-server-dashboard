// XP Server Dashboard front-end: one module, no framework, no build step.

const EMOJI = {
  crab: '🦞', folder: '📁', chart: '📊', document: '📄', window: '🪟', home: '🏠', media: '🎬', terminal: '💾', lock: '🔐',
  clip: '📎', globe: '🌐', music: '🎵', photo: '🖼️', download: '⬇️', shield: '🛡️', bell: '🔔', tasks: '✅', mail: '✉️', cloud: '☁️', game: '🎮',
};
const PREFS_KEY = 'xp-dashboard:prefs';
const defaults = { view: 'tiles', group: true, downFirst: false, clippy: true, wallpaper: null, sort: null, aiGadget: true, backupNotify: false };
const prefs = { ...defaults, ...safeJson(localStorage.getItem(PREFS_KEY)) };

const state = {
  config: null,
  services: [],
  status: {},
  localProbe: {},
  statusCheckedAt: null,
  category: 'All',
  query: '',
  admin: [],
  selectedId: null,
  writesEnabled: false,
  dockerEnabled: false,
  docker: null,
  dockerFilter: 'all',
  saving: false,
  failedIcons: new Set(),
  firstStatus: true,
  prefill: null,
};

const $ = (selector, root = document) => root.querySelector(selector);
const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];
const el = {
  title: $('#title'), grid: $('#serviceGrid'), places: $('#places'), search: $('#search'),
  healthBar: $('#healthBar'), healthText: $('#healthText'), lastCheck: $('#lastCheck'), dockerSummary: $('#dockerSummary'),
  authStatus: $('#authStatus'), writeStatus: $('#writeStatus'), sbObjects: $('#sbObjects'), sbOnline: $('#sbOnline'),
  clippy: $('#clippy'), clippyText: $('#clippyText'), clippyActions: $('#clippyActions'), clippyImage: $('#clippyImage'),
  startMenu: $('#startMenu'), startButton: $('#startButton'), taskButtons: $('#taskButtons'), clock: $('#clock'),
  trayHealth: $('#trayHealth'), trayDocker: $('#trayDocker'), balloon: $('#balloon'),
  form: $('#serviceForm'), adminList: $('#adminServiceList'), formStatus: $('#formStatus'), managerFilter: $('#managerFilter'),
  dockerRows: $('#dockerRows'), dockerInfo: $('#dockerInfo'), dockerSearch: $('#dockerSearch'),
};

/* ---------------------------------------------------------------- helpers */

function safeJson(text) { try { return JSON.parse(text) || {}; } catch { return {}; } }
function savePrefs() { localStorage.setItem(PREFS_KEY, JSON.stringify(prefs)); }
function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>'"`]/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', "'": '&#39;', '"': '&quot;', '`': '&#96;' }[char]));
}
const attr = escapeHtml;

async function api(url, options = {}) {
  const response = await fetch(url, { ...options, headers: { 'Content-Type': 'application/json', ...(options.headers || {}) } });
  const type = response.headers.get('content-type') || '';
  const body = type.includes('application/json') ? await response.json() : await response.text();
  if (!response.ok) throw new Error(typeof body === 'string' ? body : body.error || `HTTP ${response.status}`);
  return body;
}

function timeAgo(ts) {
  if (!ts) return 'never';
  const s = Math.max(0, Math.round((Date.now() - ts) / 1000));
  if (s < 10) return 'just now';
  if (s < 60) return `${s} s ago`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60);
  return h < 48 ? `${h} h ago` : `${Math.round(h / 24)} d ago`;
}

function bytes(n) {
  if (!n) return '';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  while (n >= 1024 && i < units.length - 1) { n /= 1024; i += 1; }
  return `${n.toFixed(i > 2 ? 1 : 0)} ${units[i]}`;
}

/* ---------------------------------------------------------------- icons */

// Icon field → sources tried in order until one loads, then an emoji:
//   ''  (automatic)               → logo named like the id, the service's favicon
//   slug ("sonarr")               → that logo, the service's favicon
//   "favicon" / domain / site URL → that site's favicon
//   image URL or /path            → the image
//   "emoji:<key>"                 → just the emoji
// Bare glyph names ("media") are legacy and mean automatic.
const IMAGE_EXT = /\.(png|svg|ico|jpe?g|gif|webp|avif)(\?.*)?$/i;
const isDomain = (value) => /^[a-z0-9-]+(\.[a-z0-9-]+)+(:\d+)?$/i.test(value) && /\.[a-z]{2,}(:\d+)?$/i.test(value);

const emojiKey = (icon) => (icon.startsWith('emoji:') ? icon.slice(6) : icon);

function iconMode(icon) {
  if (!icon || EMOJI[icon]) return 'auto';
  if (icon.startsWith('emoji:')) return 'emoji';
  if (icon.startsWith('/') || (/^https?:/i.test(icon) && IMAGE_EXT.test(icon))) return 'image';
  if (icon === 'favicon' || isDomain(icon) || /^https?:/i.test(icon)) return 'favicon';
  return 'logo';
}

function iconSources(service) {
  const icon = service.icon || '';
  const id = encodeURIComponent(service.id);
  const site = service.id && service.id !== 'new' ? `/icons/site/${id}?v=${encodeURIComponent(service.iconRev || '')}` : null;
  const emoji = EMOJI[emojiKey(icon)] || EMOJI.window;
  if (icon.startsWith('emoji:')) return { chain: [], emoji };
  if (icon.startsWith('/') || (/^https?:/i.test(icon) && IMAGE_EXT.test(icon))) return { chain: [icon], emoji };
  if (icon === 'favicon' || isDomain(icon) || /^https?:/i.test(icon)) return { chain: [site].filter(Boolean), emoji };
  const slug = EMOJI[icon] || !icon ? service.id : icon;
  return { chain: [`/icons/${encodeURIComponent(slug)}`, site].filter(Boolean), emoji };
}

function iconHtml(service, cls = 'svc-icon') {
  const { chain, emoji } = iconSources(service);
  const usable = chain.filter((src) => !state.failedIcons.has(src));
  if (!usable.length) return `<span class="${cls} emoji" aria-hidden="true">${emoji}</span>`;
  return `<span class="${cls}" aria-hidden="true"><img src="${attr(usable[0])}" alt="" loading="lazy" data-next="${attr(usable.slice(1).join(' '))}" data-emoji="${attr(emoji)}" /></span>`;
}

// One capturing listener walks the fallback chain of a broken logo and remembers every miss.
document.addEventListener('error', (event) => {
  const img = event.target;
  if (!(img instanceof HTMLImageElement) || !img.dataset.emoji) return;
  state.failedIcons.add(img.getAttribute('src'));
  const next = (img.dataset.next || '').split(' ').filter((src) => src && !state.failedIcons.has(src));
  if (next.length) {
    img.dataset.next = next.slice(1).join(' ');
    img.src = next[0];
    return;
  }
  const span = img.parentElement;
  span.classList.add('emoji');
  span.textContent = img.dataset.emoji;
}, true);

/* ---------------------------------------------------------------- status helpers */

// Favorites: links to sites that are not on this server. Never checked, never counted in the server's health.
const FAVORITES = '@favorites';
const isBookmark = (service) => Boolean(service?.bookmark);
const serverServices = () => state.services.filter((service) => !service.bookmark);
const bookmarkServices = () => state.services.filter(isBookmark);
const hostLabel = (url) => { try { return new URL(url).hostname.replace(/^www\./, ''); } catch { return ''; } };

function statusOf(id) {
  const entry = state.status[id] || {};
  if (entry.state === 'bookmark' || isBookmark(state.services.find((service) => service.id === id))) {
    return { level: 'bookmark', entry: { ...entry, bookmark: true }, container: null };
  }
  if (entry.state === 'local') {
    // Probed by this browser, never by the server: green if it answered, grey otherwise (never red).
    const probe = state.localProbe[id] || {};
    return { level: probe.state === 'up' ? 'up' : probe.state ? 'local' : 'unknown', entry: { ...entry, ...probe, local: true }, container: null };
  }
  const container = entry.container;
  let level = entry.state || 'unknown';
  if (container && container.state !== 'running') level = 'down';
  else if (container?.health === 'unhealthy' && level === 'up') level = 'warn';
  return { level, entry, container };
}

function statusLabel(id) {
  const { level, entry, container } = statusOf(id);
  const parts = [];
  if (entry.bookmark) return hostLabel(state.services.find((service) => service.id === id)?.url) || 'Bookmark';
  if (entry.local) parts.push(level === 'up' ? 'On this device' : level === 'local' ? 'This device · not answering' : 'This device · checking…');
  else if (level === 'up') parts.push(entry.ms != null ? `Online · ${entry.ms} ms` : 'Online');
  else if (level === 'warn') parts.push('Unhealthy');
  else if (level === 'down') parts.push(container && container.state !== 'running' ? `Container ${container.state}` : 'Offline');
  else parts.push('Checking…');
  return parts.join(' · ');
}

function statusTitle(id) {
  const { level, entry, container } = statusOf(id);
  const lines = [];
  if (entry.bookmark) return `Bookmark: ${state.services.find((service) => service.id === id)?.url || ''}\nNot on this server, so not checked.`;
  if (entry.local) return `Runs on the device you are browsing from: checked by this browser, not by the server.\n${level === 'up' ? 'Answered' : 'No answer (not running here, or the browser blocked the check)'}${entry.ms != null && level === 'up' ? ` · ${entry.ms} ms` : ''}`;
  if (entry.state) lines.push(`HTTP probe: ${entry.state}${entry.code ? ` (${entry.code})` : ''}${entry.error ? ` · ${entry.error}` : ''}${entry.ms != null ? ` · ${entry.ms} ms` : ''}`);
  if (container) lines.push(`Container: ${container.state}${container.health ? ` (${container.health})` : ''}`);
  if (entry.checkedAt) lines.push(`Checked ${timeAgo(entry.checkedAt)}`);
  return lines.join('\n') || 'Not checked yet';
}

/* ---------------------------------------------------------------- render: services */

// Arrange by name (default) or keep the catalog order set with ▲▼ in the Service Manager.
// Per-browser choice in View; the catalog default is theme.sort: name | manual.
function sortMode() {
  return prefs.sort || state.config?.theme?.sort || 'name';
}

const byName = (a, b) => a.localeCompare(b, undefined, { sensitivity: 'base', numeric: true });

function arranged(services) {
  return sortMode() === 'name' ? [...services].sort((a, b) => byName(a.name, b.name)) : services;
}

const statusRank = { down: 0, warn: 1, local: 2, unknown: 3, up: 4, bookmark: 5 };
const rankOf = (service) => statusRank[statusOf(service.id).level] ?? 3;

// `presorted`: the list is already in display order (visibleServices), keep it as is inside each group.
function arrangedGroups(services, presorted = false) {
  const groups = new Map();
  for (const service of presorted ? services : arranged(services)) {
    const key = service.category || 'Services';
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(service);
  }
  let list = [...groups];
  if (sortMode() === 'name') list.sort((a, b) => byName(a[0], b[0]));
  // Problems first + groups: groups with trouble float up (worst first), services inside are already ranked.
  if (presorted && prefs.downFirst) list = list.map((g, i) => [g, i, Math.min(...g[1].map(rankOf))]).sort((a, b) => (a[2] - b[2]) || a[1] - b[1]).map(([g]) => g);
  return list;
}

function visibleServices() {
  const q = state.query.trim().toLowerCase();
  let list = arranged(state.services.filter((service) => {
    if (state.category === 'All') return true;
    if (state.category === FAVORITES) return isBookmark(service);
    return !isBookmark(service) && (service.category || 'Services') === state.category;
  }));
  if (q) {
    const terms = q.split(/\s+/);
    list = list.filter((service) => {
      const hay = `${service.name} ${service.id} ${service.description || ''} ${service.category || ''} ${isBookmark(service) ? `favorites bookmark ${hostLabel(service.url)}` : ''}`.toLowerCase();
      return terms.every((term) => hay.includes(term));
    });
  }
  if (prefs.downFirst) list = list.map((service, i) => [service, i]).sort((a, b) => (rankOf(a[0]) - rankOf(b[0])) || a[1] - b[1]).map(([service]) => service);
  return list;
}

function serviceHref(service) {
  if (isBookmark(service) && service.url) return service.url;
  return service.proxy ? service.path : `/go/${encodeURIComponent(service.id)}`;
}

function tileHtml(service) {
  const { level } = statusOf(service.id);
  const target = service.proxy ? '' : ' target="_blank" rel="noreferrer"';
  return `
    <a class="tile" data-id="${attr(service.id)}" data-level="${attr(level)}" href="${attr(serviceHref(service))}"${target} style="--accent:${attr(service.accent || '#245edb')}">
      ${iconHtml(service)}
      <span class="tile-text">
        <span class="tile-name">${escapeHtml(service.name)}</span>
        <span class="tile-desc">${escapeHtml(service.description || service.category || '')}</span>
        <span class="tile-status" title="${attr(statusTitle(service.id))}"><i class="dot ${attr(level)}"></i><span>${escapeHtml(statusLabel(service.id))}</span></span>
      </span>
      ${service.proxy ? '<span class="tile-badge" title="Served under the dashboard URL">proxied</span>' : ''}
      ${service.local ? '<img class="local-badge" src="/assets/this-device.svg" alt="" title="Runs on this device, not on the server" />' : ''}
      <span class="tile-gear" data-edit="${attr(service.id)}" role="button" tabindex="-1" title="Settings (or right-click the tile)" aria-label="Settings for ${attr(service.name)}">⚙️</span>
    </a>`;
}

function detailsHtml(list) {
  return `
    <table class="details-table">
      <thead><tr><th>Name</th><th>Description</th><th>Category</th><th>Status</th><th>Latency</th><th>Type</th></tr></thead>
      <tbody>${list.map((service) => {
        const { level, entry } = statusOf(service.id);
        const target = service.proxy ? '' : ' target="_blank" rel="noreferrer"';
        return `<tr data-id="${attr(service.id)}" data-level="${attr(level)}">
          <td><a href="${attr(serviceHref(service))}"${target}>${iconHtml(service, 'svc-icon small')}${escapeHtml(service.name)}</a></td>
          <td>${escapeHtml(service.description || '')}</td>
          <td>${escapeHtml(isBookmark(service) ? ['Favorites', service.category].filter(Boolean).join(' › ') : service.category || 'Services')}</td>
          <td class="td-status" title="${attr(statusTitle(service.id))}"><i class="dot ${attr(level)}"></i>${escapeHtml(statusLabel(service.id).split(' · ')[0])}</td>
          <td class="td-ms">${entry.ms != null && level !== 'down' ? `${entry.ms} ms` : '—'}</td>
          <td>${isBookmark(service) ? 'Bookmark' : service.local ? 'This device' : service.proxy ? 'Proxied' : 'Link'}</td>
        </tr>`;
      }).join('')}</tbody>
    </table>`;
}

function renderServices() {
  const list = visibleServices();
  document.body.dataset.view = prefs.view;
  if (!list.length) {
    el.grid.innerHTML = state.query
      ? `<div class="empty-state"><span class="empty-icon">🔍</span><strong>No results for “${escapeHtml(state.query)}”.</strong><span>Clippy searched everywhere. Even behind the sofa.</span></div>`
      : state.category === FAVORITES
        ? '<div class="empty-state"><span class="empty-icon">⭐</span><strong>No favorites yet.</strong><span>Service Manager → New, tick “Bookmark”, paste any website. No status checks, just a link.</span></div>'
        : '<div class="empty-state"><span class="empty-icon">📭</span><strong>No shortcuts here.</strong><span>Add one from the Service Manager, or adopt one from Server Apps.</span></div>';
  } else if (prefs.view === 'details') {
    el.grid.innerHTML = detailsHtml(list);
  } else if (prefs.group && (state.category === 'All' || state.category === FAVORITES) && !state.query) {
    // Server groups first, then Favorites (one section per bookmark folder), always last.
    const group = (title, items, cls = '') => `
      <section class="group${cls}">
        <h2 class="group-title"><span>${title}</span><small>${items.length}</small></h2>
        <div class="tiles">${items.map(tileHtml).join('')}</div>
      </section>`;
    const favs = list.filter(isBookmark);
    const folders = new Map();
    for (const service of favs) {
      const key = service.category || '';
      if (!folders.has(key)) folders.set(key, []);
      folders.get(key).push(service);
    }
    const favGroups = [...folders].sort((a, b) => Boolean(a[0]) - Boolean(b[0]) || byName(a[0], b[0]));
    el.grid.innerHTML = arrangedGroups(list.filter((service) => !isBookmark(service)), true).map(([name, items]) => group(escapeHtml(name), items)).join('')
      + favGroups.map(([folder, items]) => group(`⭐ Favorites${folder ? ` <i class="fav-folder">› ${escapeHtml(folder)}</i>` : ''}`, items, ' favorites')).join('');
  } else {
    el.grid.innerHTML = `<div class="tiles">${list.map(tileHtml).join('')}</div>`;
  }
  el.sbObjects.textContent = `${list.length} object${list.length === 1 ? '' : 's'}${list.length !== state.services.length ? ` (of ${state.services.length})` : ''}`;
}

// Status ticks update the dots in place: no flicker, focus and hover survive.
function patchStatus() {
  if (prefs.downFirst) return renderServices();
  for (const node of $$('[data-id]', el.grid)) {
    const id = node.dataset.id;
    const { level, entry } = statusOf(id);
    node.dataset.level = level;
    const status = $('.tile-status, .td-status', node);
    if (!status) continue;
    status.title = statusTitle(id);
    $('.dot', status).className = `dot ${level}`;
    if (status.classList.contains('td-status')) {
      status.lastChild.textContent = statusLabel(id).split(' · ')[0];
      const ms = $('.td-ms', node);
      if (ms) ms.textContent = entry.ms != null && level !== 'down' ? `${entry.ms} ms` : '—';
    } else {
      $('span', status).textContent = statusLabel(id);
    }
  }
}

function renderPlaces() {
  const counts = new Map();
  for (const service of serverServices()) {
    const key = service.category || 'Services';
    counts.set(key, (counts.get(key) || 0) + 1);
  }
  const down = (key) => serverServices().filter((s) => (key === 'All' || (s.category || 'Services') === key) && statusOf(s.id).level === 'down').length;
  const favCount = bookmarkServices().length;
  const entries = [['All', state.services.length], ...[...counts].sort((a, b) => a[0].localeCompare(b[0])), [FAVORITES, favCount]];
  const label = (name) => (name === 'All' ? 'All services' : name === FAVORITES ? 'Favorites' : name);
  const glyph = (name) => (name === 'All' ? '🗂️' : name === FAVORITES ? '⭐' : '📁');
  el.places.innerHTML = entries.map(([name, count]) => {
    const d = name === FAVORITES ? 0 : down(name);
    return `<button type="button" class="tp-link place ${state.category === name ? 'active' : ''}${name === FAVORITES ? ' place-fav' : ''}" data-category="${attr(name)}">
      <span>${glyph(name)}</span>${escapeHtml(label(name))}
      <em>${d ? `<b class="down-count" title="${d} offline">${d}</b>` : ''}${count}</em>
    </button>`;
  }).join('');
  $('#smCategories').innerHTML = entries.slice(1).filter(([name, count]) => name !== FAVORITES || count).map(([name, count]) => `
    <button type="button" class="sm-item" data-category="${attr(name)}"><span>${glyph(name)}</span>${escapeHtml(label(name))} <em>${count}</em></button>`).join('');
}

function renderHealth() {
  // Server health: apps on the viewer's own device do not count.
  const ids = state.services.filter((s) => !s.local && !s.bookmark).map((s) => s.id);
  const levels = ids.map((id) => statusOf(id).level);
  const up = levels.filter((l) => l === 'up').length;
  const down = levels.filter((l) => l === 'down').length;
  const warn = levels.filter((l) => l === 'warn').length;
  const known = levels.filter((l) => l !== 'unknown').length;
  const pct = ids.length ? Math.round((up / ids.length) * 100) : 0;
  el.healthBar.style.width = `${known ? pct : 0}%`;
  el.healthBar.dataset.level = down ? 'down' : warn ? 'warn' : 'up';
  if (!known) {
    el.healthText.textContent = 'Checking services…';
  } else {
    el.healthText.textContent = `${up}/${ids.length} online${down ? ` · ${down} offline` : ''}${warn ? ` · ${warn} unhealthy` : ''}`;
  }
  el.lastCheck.textContent = state.statusCheckedAt ? `Last check: ${timeAgo(state.statusCheckedAt)}` : '';
  el.sbOnline.textContent = known ? `${up} online${down ? `, ${down} offline` : ''}` : '';
  el.trayHealth.textContent = !known ? '⚪' : down ? '🔴' : warn ? '🟡' : '🟢';
  el.trayHealth.title = el.healthText.textContent;
  document.title = `${down ? `(${down}) ` : ''}${state.config?.title || 'XP Server Dashboard'}`;
}

function renderStartMenu() {
  const pinned = serverServices().slice(0, 8);
  const item = (service) => `<a class="sm-item" data-id="${attr(service.id)}" href="${attr(serviceHref(service))}" ${service.proxy ? '' : 'target="_blank" rel="noreferrer"'}>${iconHtml(service, 'svc-icon small')}<span><strong>${escapeHtml(service.name)}</strong><small>${escapeHtml(service.description || '')}</small></span><i class="dot ${statusOf(service.id).level}"></i></a>`;
  $('#smPinned').innerHTML = pinned.map(item).join('');
  const favs = arranged(bookmarkServices());
  $('#smAll').innerHTML = arrangedGroups(serverServices()).map(([name, items]) => `<div class="sm-group-title">${escapeHtml(name)}</div>${items.map(item).join('')}`).join('')
    + (favs.length ? `<div class="sm-group-title">⭐ Favorites</div>${favs.map(item).join('')}` : '');
}

function renderAll() {
  renderPlaces();
  renderServices();
  renderHealth();
  renderStartMenu();
  renderMenuChecks();
}

/* ---------------------------------------------------------------- data loading */

async function loadConfig() {
  const config = await api('/api/config');
  state.config = config;
  state.services = config.services || [];
  state.writesEnabled = Boolean(config.writesEnabled);
  state.dockerEnabled = Boolean(config.dockerEnabled);
  state.hostScanEnabled = Boolean(config.hostScanEnabled);
  state.aiEnabled = Boolean(config.aiUsageEnabled);
  state.backupEnabled = Boolean(config.backupEnabled);
  const theme = config.theme || {};
  el.title.textContent = config.title;
  document.body.dataset.wallpaper = prefs.wallpaper || theme.wallpaper || 'bliss';
  el.clippyImage.src = theme.clippyImage || '/assets/clippy.png';
  $('#startAvatar').textContent = theme.startAvatar || '📎';
  $('#startTitle').textContent = theme.startTitle || 'Administrator';
  $('#startButtonLabel').textContent = theme.startButton || 'start';
  $('#win-main').dataset.title = theme.taskTitle || config.title;
  el.authStatus.textContent = config.authEnabled ? '🔒 Protected by sign-in' : '⚠️ No sign-in: keep this on a private network';
  el.writeStatus.textContent = state.writesEnabled
    ? '✏️ Live editing on (YAML backups on every save)'
    : config.configWritable === false ? '🔏 Config is read-only for the server' : '🔏 Editing locked until auth is configured';
  $('#aboutVersion').textContent = `Version ${config.version || '?'} · build ${config.build || 'dev'} · running since ${config.startedAt ? new Date(config.startedAt).toLocaleString() : '?'}`;
  $$('[data-docker]').forEach((node) => { node.hidden = !state.dockerEnabled && !state.hostScanEnabled; });
  $$('[data-admin]').forEach((node) => { node.disabled = !state.writesEnabled; });
  $$('[data-ai]').forEach((node) => { node.hidden = !state.aiEnabled; });
  $$('[data-backup]').forEach((node) => { node.hidden = !state.backupEnabled; });
  if (theme.clippy === false) prefs.clippy = false;
  el.clippy.hidden = !prefs.clippy;
  $('#categoryList').innerHTML = [...new Set(serverServices().map((s) => s.category || 'Services'))].map((c) => `<option value="${attr(c)}"></option>`).join('');
  $('#folderList').innerHTML = [...new Set(bookmarkServices().map((s) => s.category).filter(Boolean))].map((c) => `<option value="${attr(c)}"></option>`).join('');
  if (state.category !== FAVORITES && !serverServices().some((s) => (s.category || 'Services') === state.category)) state.category = 'All';
  renderAll();
  renderTaskButtons();
}

async function loadStatus() {
  try {
    const result = await api('/api/status');
    const previous = state.status;
    state.status = result.status || {};
    state.statusCheckedAt = result.checkedAt || Date.now();
    if (!state.firstStatus) notifyTransitions(previous, state.status);
    else if (result.checkedAt) {
      state.firstStatus = false;
      greetWithStatus();
    }
    patchStatus();
    renderPlaces();
    renderHealth();
    renderStartMenu();
  } catch {
    // Status is decorative; keep the last known dots.
  }
  probeLocalServices();
}

// Local services (this-device badge) run on this device, so the browser checks them itself. no-cors: any answer, even opaque,
// means something is listening; a network error means nothing answered or the browser refused the request
// (mixed content, local-network permission). Neither case is shown as red.
let localProbing = false;
async function probeLocalServices() {
  const locals = state.services.filter((service) => service.local && service.url);
  if (localProbing || !locals.length) return;
  localProbing = true;
  try {
    const results = await Promise.all(locals.map(async (service) => {
      const started = performance.now();
      try {
        await fetch(service.url, { mode: 'no-cors', cache: 'no-store', credentials: 'omit', redirect: 'follow', signal: AbortSignal.timeout(2500) });
        return [service.id, { state: 'up', ms: Math.round(performance.now() - started), checkedAt: Date.now() }];
      } catch (error) {
        return [service.id, { state: 'local', error: error?.name === 'TimeoutError' ? 'timeout' : 'no answer', checkedAt: Date.now() }];
      }
    }));
    let changed = false;
    for (const [id, result] of results) {
      if (state.localProbe[id]?.state !== result.state) changed = true;
      state.localProbe[id] = result;
    }
    patchStatus();
    if (changed) { renderPlaces(); renderStartMenu(); }
  } finally {
    localProbing = false;
  }
}

async function loadDocker(fresh = false) {
  if (!state.dockerEnabled) return null;
  try {
    state.docker = await api(`/api/admin/docker${fresh ? '?fresh=1' : ''}`);
  } catch (error) {
    state.docker = { enabled: true, error: error.message, containers: [] };
  }
  updateDiscoverySummary();
  $('#containerList').innerHTML = state.docker.containers.map((c) => `<option value="${attr(c.name)}">${attr(c.image)}</option>`).join('');
  if (isOpen('docker')) renderDocker();
  return state.docker;
}

// Web UIs running directly on the host (Webmin, Cockpit, ...): the server scans the host's ports.
async function loadHost(fresh = false) {
  if (!state.hostScanEnabled) return null;
  state.hostLoading = true;
  if (isOpen('docker')) renderDocker();
  try {
    state.host = await api(`/api/admin/host${fresh ? '?fresh=1' : ''}`);
  } catch (error) {
    state.host = { enabled: true, error: error.message, services: [] };
  } finally {
    state.hostLoading = false;
  }
  updateDiscoverySummary();
  if (isOpen('docker')) renderDocker();
  return state.host;
}

function updateDiscoverySummary() {
  const containers = state.docker?.containers || [];
  const running = containers.filter((c) => c.state === 'running').length;
  const unlisted = containers.filter((c) => c.suggestion && c.state === 'running' && (c.ports.length || c.publicUrl)).length
    + (state.host?.services || []).filter((h) => h.suggestion).length;
  const parts = [];
  if (state.docker) parts.push(state.docker.error ? `🐳 Docker: ${state.docker.error}` : `🐳 ${running}/${containers.length} containers running`);
  if (state.host?.services?.length) parts.push(`🖥️ ${state.host.services.length} host apps`);
  if (unlisted) parts.push(`${unlisted} not on the dashboard`);
  if (!parts.length) return;
  el.dockerSummary.hidden = false;
  el.dockerSummary.textContent = parts.join(' · ');
  el.trayDocker.hidden = false;
  el.trayDocker.title = el.dockerSummary.textContent;
}

/* ---------------------------------------------------------------- notifications + clippy */

function notifyTransitions(previous, next) {
  const changes = [];
  for (const service of state.services) {
    if (service.local || service.bookmark) continue;
    const before = previous[service.id]?.state;
    const after = next[service.id]?.state;
    if (before && after && before !== after && before !== 'unknown' && after !== 'unknown') changes.push([service, after]);
  }
  if (!changes.length) return;
  const downs = changes.filter(([, s]) => s === 'down').map(([service]) => service.name);
  const ups = changes.filter(([, s]) => s === 'up').map(([service]) => service.name);
  if (downs.length) balloon('Service offline', `${downs.join(', ')} stopped answering.`, 'down');
  else balloon('Service back online', `${ups.join(', ')} is reachable again.`, 'up');
  if (downs.length) clippySay(`It looks like ${downs[0]} just went down. Would you like help panicking?`, [['Show problems', 'show-problems']]);
}

let balloonTimer = null;
function balloon(title, text, level = 'info') {
  $('#balloonTitle').textContent = title;
  $('#balloonText').textContent = text;
  el.balloon.dataset.level = level;
  el.balloon.hidden = false;
  clearTimeout(balloonTimer);
  balloonTimer = setTimeout(() => { el.balloon.hidden = true; }, 9000);
}

const TIPS = [
  'Press / to search. Enter opens the first match. Your mouse can rest.',
  'View → Details gives you a table with latencies. Very corporate. Very XP.',
  'Service Manager → Icon: Automatic finds a logo or the website icon by itself. The line under it says which one it picked.',
  'Server Apps lists containers and host apps that are not on the dashboard yet. One click adopts them.',
  'Saving in the Service Manager makes a YAML backup first. Undo by archaeology.',
  'Right-click a shortcut (or long-press it, or hit its ⚙️) to jump straight to its settings.',
  'Problems first (View menu) floats offline services to the top.',
  'Favorites holds sites that are not on your server: Service Manager → New → tick Bookmark. No status checks, just links.',
  'It looks like you are hovering over a paperclip. Bold choice.',
];
let tipIndex = 0;

function clippySay(text, actions = []) {
  el.clippyText.textContent = text;
  el.clippyActions.innerHTML = actions.map(([label, cmd]) => `<button type="button" class="xp-button small" data-cmd="${attr(cmd)}">${escapeHtml(label)}</button>`).join('');
  el.clippy.classList.remove('wiggle');
  void el.clippy.offsetWidth;
  el.clippy.classList.add('wiggle');
}

function greetWithStatus() {
  const down = state.services.filter((s) => statusOf(s.id).level === 'down');
  if (down.length === 1) clippySay(`It looks like ${down[0].name} is not answering. Everything else is fine. Probably.`, [['Show it', 'show-problems']]);
  else if (down.length > 1) clippySay(`It looks like ${down.length} services are down. Would you like to see them?`, [['Show problems', 'show-problems']]);
  else if (state.services.some((s) => !s.local && !s.bookmark)) clippySay(`All ${state.services.filter((s) => !s.local && !s.bookmark).length} server services are up. Suspicious. Enjoy it while it lasts.`);
}

/* ---------------------------------------------------------------- window manager */

let zTop = 10;
const windows = () => $$('[data-window]');
const win = (id) => $(`[data-window="${id}"]`);
const isOpen = (id) => !win(id).hidden;

function openWindow(id) {
  const node = win(id);
  const wasHidden = node.hidden;
  node.hidden = false;
  node.classList.remove('minimized');
  node.dataset.open = 'true';
  if (wasHidden && node.classList.contains('floating') && !node.dataset.moved) centerWindow(node);
  focusWindow(id);
  renderTaskButtons();
}

function closeWindow(id) {
  const node = win(id);
  if (id === 'main') return minimizeWindow(id);
  if (id === 'manager' && !confirmDiscard()) return undefined;
  if (id === 'manager') setDirty(false);
  node.hidden = true;
  delete node.dataset.open;
  renderTaskButtons();
}

function minimizeWindow(id) {
  const node = win(id);
  node.classList.add('minimized');
  node.classList.remove('focused');
  renderTaskButtons();
}

function focusWindow(id) {
  windows().forEach((node) => node.classList.toggle('focused', node.dataset.window === id));
  win(id).style.zIndex = String(++zTop);
  renderTaskButtons();
}

function centerWindow(node) {
  node.style.left = '';
  node.style.top = '';
}

function renderTaskButtons() {
  el.taskButtons.innerHTML = windows()
    .filter((node) => node.dataset.window === 'main' || node.dataset.open)
    .map((node) => {
      const icon = node.dataset.icon || '';
      const iconHtml = icon.startsWith('/') ? `<img src="${attr(icon)}" alt="" />` : `<span>${escapeHtml(icon)}</span>`;
      const active = node.classList.contains('focused') && !node.classList.contains('minimized');
      return `<button type="button" class="task-button ${active ? 'active' : ''}" data-task="${attr(node.dataset.window)}">${iconHtml}<span class="task-label">${escapeHtml(node.dataset.title)}</span></button>`;
    }).join('');
}

el.taskButtons.addEventListener('click', (event) => {
  const button = event.target.closest('[data-task]');
  if (!button) return;
  const id = button.dataset.task;
  const node = win(id);
  if (node.classList.contains('minimized') || node.hidden) openWindow(id);
  else if (node.classList.contains('focused')) minimizeWindow(id);
  else focusWindow(id);
});

document.addEventListener('pointerdown', (event) => {
  const node = event.target.closest('[data-window]');
  if (node && !node.classList.contains('focused')) focusWindow(node.dataset.window);
}, true);

document.addEventListener('click', (event) => {
  const button = event.target.closest('[data-action]');
  if (!button) return;
  const id = button.closest('[data-window]')?.dataset.window;
  if (!id) return;
  const action = button.dataset.action;
  if (action === 'close') closeWindow(id);
  else if (action === 'minimize') minimizeWindow(id);
  else if (action === 'maximize') win(id).classList.toggle('maximized');
});

// Drag floating windows by their title bar (mouse/pen only; touch keeps scrolling).
document.addEventListener('pointerdown', (event) => {
  const bar = event.target.closest('.floating .titlebar');
  if (!bar || event.target.closest('button') || event.pointerType === 'touch' || window.innerWidth < 760) return;
  const node = bar.closest('.floating');
  const rect = node.getBoundingClientRect();
  const dx = event.clientX - rect.left;
  const dy = event.clientY - rect.top;
  node.style.left = `${rect.left}px`;
  node.style.top = `${rect.top}px`;
  node.dataset.moved = 'true';
  node.classList.add('dragging');
  const move = (e) => {
    node.style.left = `${Math.min(window.innerWidth - 80, Math.max(-rect.width + 120, e.clientX - dx))}px`;
    node.style.top = `${Math.min(window.innerHeight - 80, Math.max(0, e.clientY - dy))}px`;
  };
  const up = () => {
    node.classList.remove('dragging');
    window.removeEventListener('pointermove', move);
    window.removeEventListener('pointerup', up);
  };
  window.addEventListener('pointermove', move);
  window.addEventListener('pointerup', up);
});

$('#win-main .titlebar').addEventListener('dblclick', (event) => {
  if (!event.target.closest('button')) win('main').classList.toggle('maximized');
});

/* ---------------------------------------------------------------- menus + start menu */

function closeMenus() {
  $$('.menu.open').forEach((menu) => menu.classList.remove('open'));
}

document.addEventListener('click', (event) => {
  const label = event.target.closest('.menu-label');
  if (label) {
    const menu = label.parentElement;
    const wasOpen = menu.classList.contains('open');
    closeMenus();
    if (!wasOpen) menu.classList.add('open');
    return;
  }
  if (!event.target.closest('.menu-pop')) closeMenus();
  if (!el.startMenu.hidden && !event.target.closest('#startMenu') && !event.target.closest('#startButton')) toggleStart(false);
});

$('.menubar').addEventListener('mouseover', (event) => {
  const menu = event.target.closest('.menu');
  if (menu && $('.menu.open') && !menu.classList.contains('open')) { closeMenus(); menu.classList.add('open'); }
});

function renderMenuChecks() {
  $$('[data-check]').forEach((node) => {
    const [key, value] = node.dataset.check.split(':');
    const current = key === 'wallpaper' ? document.body.dataset.wallpaper : key === 'sort' ? sortMode() : prefs[key];
    node.classList.toggle('checked', value === undefined ? Boolean(current) : current === value);
  });
}

function toggleStart(force) {
  const open = force ?? el.startMenu.hidden;
  el.startMenu.hidden = !open;
  el.startButton.classList.toggle('pressed', open);
  if (open) {
    $('#smAll').hidden = true;
    $('#smPinned').hidden = false;
    $('#smAllToggle').classList.remove('open');
  }
}

el.startButton.addEventListener('click', () => toggleStart());
$('#smAllToggle').addEventListener('click', () => {
  const showAll = $('#smAll').hidden;
  $('#smAll').hidden = !showAll;
  $('#smPinned').hidden = showAll;
  $('#smAllToggle').classList.toggle('open', showAll);
});
el.startMenu.addEventListener('click', (event) => {
  if (event.target.closest('a.sm-item, [data-cmd], [data-category]')) setTimeout(() => toggleStart(false), 0);
});

/* ---------------------------------------------------------------- commands */

const commands = {
  'refresh-status': async () => {
    el.trayHealth.textContent = '⏳';
    await api('/api/status/refresh', { method: 'POST' }).catch(() => {});
    await Promise.all([loadStatus(), loadDocker(true), backupUi.load(true)]);
    balloon('Status refreshed', el.healthText.textContent, 'info');
  },
  'reload-config': async () => {
    try {
      const result = await api('/api/reload', { method: 'POST' });
      await loadConfig();
      balloon('Config reloaded', `${result.services} services loaded from disk.`, 'info');
    } catch (error) { balloon('Reload failed', error.message, 'down'); }
  },
  'open-manager': () => openManager(),
  'open-docker': () => openDocker(),
  'open-ai': () => openAi(),
  'open-backup': () => backupUi.open(),
  'toggle-ai-gadget': () => { aiUi.toggleGadget(); renderMenuChecks(); },
  'open-about': () => openWindow('about'),
  shortcuts: () => openWindow('about'),
  'view-tiles': () => setView('tiles'),
  'view-icons': () => setView('icons'),
  'view-details': () => setView('details'),
  'toggle-group': () => { prefs.group = !prefs.group; savePrefs(); renderAll(); },
  'toggle-down-first': () => { prefs.downFirst = !prefs.downFirst; savePrefs(); renderAll(); },
  'sort-name': () => { prefs.sort = 'name'; savePrefs(); renderAll(); renderMenuChecks(); },
  'sort-manual': () => { prefs.sort = 'manual'; savePrefs(); renderAll(); renderMenuChecks(); },
  'toggle-clippy': () => {
    prefs.clippy = !prefs.clippy;
    savePrefs();
    el.clippy.hidden = !prefs.clippy;
    renderMenuChecks();
    if (prefs.clippy) clippySay('I’m back. Did you miss me? Don’t answer that.');
  },
  'show-problems': () => {
    prefs.downFirst = true;
    savePrefs();
    setCategory('All');
    openWindow('main');
  },
  'reload-page': () => location.reload(),
  'minimize-all': () => windows().forEach((node) => { if (!node.hidden) minimizeWindow(node.dataset.window); }),
};
for (const name of ['bliss', 'autumn', 'midnight', 'classic']) {
  commands[`wallpaper-${name}`] = () => { prefs.wallpaper = name; savePrefs(); document.body.dataset.wallpaper = name; renderMenuChecks(); };
}

document.addEventListener('click', (event) => {
  const trigger = event.target.closest('[data-cmd]');
  if (trigger && !trigger.disabled) {
    closeMenus();
    commands[trigger.dataset.cmd]?.();
    return;
  }
  const place = event.target.closest('[data-category]');
  if (place && !place.closest('#manager')) setCategory(place.dataset.category);
});

function setView(view) {
  prefs.view = view;
  savePrefs();
  renderServices();
  renderMenuChecks();
}

function setCategory(category) {
  state.category = category;
  renderPlaces();
  renderServices();
  openWindow('main');
}

/* ---------------------------------------------------------------- search + keyboard */

el.search.addEventListener('input', () => {
  state.query = el.search.value;
  renderServices();
});
el.search.addEventListener('keydown', (event) => {
  if (event.key === 'Enter') openFirstMatch();
  if (event.key === 'Escape') { el.search.value = ''; state.query = ''; renderServices(); el.search.blur(); }
});
$('#goButton').addEventListener('click', openFirstMatch);

function openFirstMatch() {
  const first = $('a.tile, .details-table a', el.grid);
  if (first) first.click();
}

document.addEventListener('keydown', (event) => {
  const typing = event.target.closest('input, textarea, select, [contenteditable]');
  if ((event.key === '/' && !typing) || ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k')) {
    event.preventDefault();
    openWindow('main');
    el.search.focus();
    el.search.select();
    return;
  }
  if (event.key === 'Escape') {
    if (!el.startMenu.hidden) return toggleStart(false);
    if ($('.menu.open')) return closeMenus();
    const top = windows().filter((n) => n.classList.contains('floating') && !n.hidden && !n.classList.contains('minimized'))
      .sort((a, b) => Number(b.style.zIndex || 0) - Number(a.style.zIndex || 0))[0];
    if (top) closeWindow(top.dataset.window);
    return;
  }
  if (typing || event.ctrlKey || event.metaKey || event.altKey) return;
  const key = event.key.toLowerCase();
  if (key === 'r') commands['refresh-status']();
  else if (key === 'm') openManager();
  else if (key === 'd' && (state.dockerEnabled || state.hostScanEnabled)) openDocker();
  else if (key === 'u' && state.aiEnabled) openAi();
  else if (key === 'b' && state.backupEnabled) backupUi.open();
  else if (key === '1') setView('tiles');
  else if (key === '2') setView('icons');
  else if (key === '3') setView('details');
});

/* ---------------------------------------------------------------- service manager */

function blankService() {
  return { id: '', name: '', description: '', url: '', icon: '', category: 'Services', container: '', bookmark: false, local: false, proxy: false, path: '', statusPath: '', accent: '' };
}

async function openManager(prefill = null, editId = null) {
  if (isOpen('manager') && state.dirty) {
    if (!prefill && !editId) return openWindow('manager');
    if (!confirmDiscard()) return openWindow('manager');
  }
  if (editId) state.selectedId = editId;
  openWindow('manager');
  try {
    const config = state.writesEnabled ? await api('/api/admin/config') : { services: state.services };
    state.admin = config.services || [];
    $('#newService').disabled = !state.writesEnabled;
    if (prefill) {
      state.prefill = prefill;
      selectService(null);
    } else {
      selectService(state.selectedId && state.admin.some((s) => s.id === state.selectedId) ? state.selectedId : state.admin[0]?.id || null);
    }
    if (state.dockerEnabled && !state.docker) loadDocker();
  } catch (error) {
    setFormStatus(error.message, true);
  }
}

function renderAdminList() {
  const q = el.managerFilter.value.trim().toLowerCase();
  el.adminList.innerHTML = state.admin
    .filter((service) => !q || `${service.name} ${service.id} ${service.category}`.toLowerCase().includes(q))
    .map((service) => `
    <button class="admin-service ${service.id === state.selectedId ? 'selected' : ''}" type="button" data-id="${attr(service.id)}">
      ${iconHtml(service, 'svc-icon small')}
      <span><strong>${escapeHtml(service.name)}</strong><small>${service.bookmark ? `⭐ ${escapeHtml(['Favorites', service.category].filter(Boolean).join(' › '))}` : `${escapeHtml(service.category || 'Services')} · ${service.local ? 'this device' : service.proxy ? 'proxied' : 'link'}`}</small></span>
      <i class="dot ${statusOf(service.id).level}"></i>
    </button>`).join('') || '<p class="tp-muted">No matches.</p>';
}

el.adminList.addEventListener('click', (event) => {
  const button = event.target.closest('[data-id]');
  if (button && button.dataset.id !== state.selectedId && confirmDiscard()) selectService(button.dataset.id);
});
el.managerFilter.addEventListener('input', renderAdminList);

function selectService(id) {
  state.selectedId = id;
  const service = state.admin.find((item) => item.id === id) || { ...blankService(), ...(state.prefill || {}) };
  state.prefill = null;
  for (const [key, value] of Object.entries({ ...blankService(), ...service })) {
    const field = el.form.elements[key];
    if (!field) continue;
    if (field.type === 'checkbox') field.checked = Boolean(value);
    else field.value = value ?? '';
  }
  const locked = !state.writesEnabled || state.saving;
  $$('input, select, button', el.form).forEach((node) => { node.disabled = locked; });
  el.form.elements.id.disabled = locked || Boolean(id);
  el.form.elements.path.placeholder = `/proxy/${el.form.elements.id.value || 'id'}/`;
  state.lastUrl = el.form.elements.url.value;
  syncLocalField();
  $('#deleteService').disabled = locked || !id;
  $('#moveUp').disabled = locked || !id;
  $('#moveDown').disabled = locked || !id;
  loadIconPicker(el.form.elements.icon.value);
  setDirty(false);
  renderAdminList();
  updatePreview();
  setFormStatus(state.writesEnabled ? (id ? '' : 'New shortcut: fill in name and URL.') : 'Read-only: configure sign-in to edit.');
}

function formService() {
  const data = Object.fromEntries(new FormData(el.form).entries());
  data.id = el.form.elements.id.value.trim();
  data.bookmark = el.form.elements.bookmark.checked;
  data.local = el.form.elements.local.checked && !data.bookmark;
  data.proxy = el.form.elements.proxy.checked && !data.local && !data.bookmark;
  if (!data.local) delete data.local;
  if (!data.bookmark) delete data.bookmark;
  else for (const key of ['container', 'statusPath']) delete data[key];
  data.path = data.path || `/proxy/${data.id}/`;
  for (const key of ['icon', 'container', 'statusPath', 'accent', 'description']) if (!data[key]) delete data[key];
  return data;
}

/* Icon picker: five explicit modes write the hidden `icon` field; the preview resolves the same chain as the
   tiles, but from the unsaved form, and says in words which source won. */

const iconInputs = { logo: $('#iconSlug'), favicon: $('#iconSite'), image: $('#iconImage') };
let iconEmoji = 'window';
let previewTimer = null;
let previewToken = 0;

$('#emojiGrid').innerHTML = Object.entries(EMOJI)
  .map(([key, glyph]) => `<button type="button" class="emoji-btn" data-emoji="${attr(key)}" title="${attr(key)}" role="radio">${glyph}</button>`)
  .join('');

function setIconMode(mode) {
  state.iconMode = mode;
  $$('[data-icon-mode]').forEach((b) => { const on = b.dataset.iconMode === mode; b.classList.toggle('active', on); b.setAttribute('aria-checked', on); });
  $$('[data-icon-panel]').forEach((p) => { p.hidden = p.dataset.iconPanel !== mode; });
  $$('.emoji-btn').forEach((b) => { const on = b.dataset.emoji === iconEmoji; b.classList.toggle('active', on); b.setAttribute('aria-checked', on); });
}

function loadIconPicker(icon) {
  const mode = iconMode(icon);
  for (const input of Object.values(iconInputs)) input.value = '';
  iconEmoji = mode === 'emoji' ? emojiKey(icon) : 'window';
  if (mode === 'logo') iconInputs.logo.value = icon;
  if (mode === 'image') iconInputs.image.value = icon;
  if (mode === 'favicon' && icon !== 'favicon') iconInputs.favicon.value = icon;
  el.form.elements.icon.value = mode === 'auto' ? '' : icon;
  setIconMode(mode);
}

function syncIconField() {
  const mode = state.iconMode || 'auto';
  const text = (key) => iconInputs[key].value.trim();
  if (state.iconMode !== undefined) setDirty(true);
  el.form.elements.icon.value = {
    auto: '',
    logo: text('logo').toLowerCase(),
    favicon: text('favicon') || 'favicon',
    image: text('image'),
    emoji: `emoji:${iconEmoji}`,
  }[mode];
  updatePreview();
}

$$('[data-icon-mode]').forEach((button) => button.addEventListener('click', () => {
  const mode = button.dataset.iconMode;
  if (mode === 'logo' && !iconInputs.logo.value) iconInputs.logo.value = el.form.elements.id.value;
  setIconMode(mode);
  syncIconField();
  iconInputs[mode]?.focus();
}));
$('#emojiGrid').addEventListener('click', (event) => {
  const button = event.target.closest('[data-emoji]');
  if (!button) return;
  iconEmoji = button.dataset.emoji;
  setIconMode('emoji');
  syncIconField();
});
for (const input of Object.values(iconInputs)) input.addEventListener('input', (event) => { event.stopPropagation(); syncIconField(); });

const hostOf = (site) => { try { return new URL(/^https?:/i.test(site) ? site : `https://${site}`).host; } catch { return site; } };
const probeImage = (src) => new Promise((resolve) => {
  const img = new Image();
  img.onload = () => resolve(img.naturalWidth > 0);
  img.onerror = () => resolve(false);
  img.src = src;
});

function previewChain(icon, id, url) {
  const mode = iconMode(icon);
  const favicon = (site) => site && { src: `/api/admin/favicon?site=${encodeURIComponent(site)}`, label: `the website icon of ${hostOf(site)}`, miss: `${hostOf(site)} has no website icon` };
  const logo = (slug) => slug && { src: `/icons/${encodeURIComponent(slug)}`, label: `the “${slug}” app logo`, miss: `no app logo called “${slug}”` };
  const chain = {
    auto: [logo(id), favicon(url)],
    logo: [logo(icon), favicon(url)],
    favicon: [favicon(icon === 'favicon' ? url : icon)],
    image: [{ src: icon, label: 'your image', miss: 'that image does not load' }],
    emoji: [],
  }[mode].filter(Boolean);
  return { mode, chain, emoji: EMOJI[emojiKey(icon)] || EMOJI.window };
}

async function resolveIconPreview() {
  const token = ++previewToken;
  const icon = el.form.elements.icon.value;
  const { mode, chain, emoji } = previewChain(icon, el.form.elements.id.value.trim(), el.form.elements.url.value.trim());
  const show = (html, text, warn = false) => {
    if (token !== previewToken) return;
    $('#iconPreview').innerHTML = html.replace('svc-icon', 'svc-icon big');
    $('#iconResultIcon').outerHTML = html.replace('svc-icon', 'svc-icon small').replace('<span class="', '<span id="iconResultIcon" class="');
    $('#iconResult').textContent = text;
    $('#iconResult').classList.toggle('warn', warn);
  };
  if (!state.writesEnabled && mode !== 'emoji') {
    show(iconHtml({ id: state.selectedId || 'new', icon }, 'svc-icon'), 'Read-only: the preview is the saved icon.');
    return;
  }
  const misses = [];
  for (const step of chain) {
    if (await probeImage(step.src)) {
      const why = misses.length ? ` (${misses.join(', ')})` : '';
      show(`<span class="svc-icon"><img src="${attr(step.src)}" alt="" /></span>`, `Showing ${step.label}${why}.`);
      return;
    }
    if (token !== previewToken) return;
    misses.push(step.miss);
  }
  const glyph = `<span class="svc-icon emoji">${emoji}</span>`;
  if (mode === 'emoji') show(glyph, 'Showing the emoji you picked.');
  else if (mode === 'logo' && !icon) show(glyph, 'Type a logo name.', true);
  else if (mode === 'image' && !icon) show(glyph, 'Paste an image URL.', true);
  else show(glyph, `Nothing found${misses.length ? ` (${misses.join(', ')})` : ''}: showing ${emoji}. Try another mode.`, true);
}

function updatePreview() {
  clearTimeout(previewTimer);
  previewTimer = setTimeout(resolveIconPreview, 300);
  $('#previewName').textContent = el.form.elements.name.value || 'New shortcut';
  const url = el.form.elements.url.value;
  $('#previewMeta').textContent = [el.form.elements.category.value, url].filter(Boolean).join(' · ') || 'Fill in the fields below';
  const accent = el.form.elements.accent.value;
  if (/^#[0-9a-f]{6}$/i.test(accent)) $('#accentPicker').value = accent;
}

el.form.addEventListener('input', (event) => {
  if (event.target.name === 'id') {
    event.target.value = event.target.value.toLowerCase().replace(/[^a-z0-9-]/g, '-');
    if (!el.form.elements.path.value.trim()) el.form.elements.path.placeholder = `/proxy/${event.target.value || 'id'}/`;
  }
  if (event.target.name === 'name' && !state.selectedId && !el.form.elements.id.dataset.touched) {
    el.form.elements.id.value = event.target.value.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48);
  }
  if (event.target.name === 'id') el.form.elements.id.dataset.touched = 'true';
  if (event.target.id === 'accentPicker') el.form.elements.accent.value = event.target.value;
  // Typing a localhost URL almost always means an app on this device: tick it (still editable).
  if (event.target.name === 'url' && isLoopbackUrl(event.target.value) && !isLoopbackUrl(state.lastUrl || '')) el.form.elements.local.checked = true;
  if (event.target.name === 'url') state.lastUrl = event.target.value;
  if (event.target.name === 'bookmark') {
    // Server categories mean nothing for a bookmark (and vice versa): swap the default.
    const category = el.form.elements.category;
    if (event.target.checked && category.value === 'Services') category.value = '';
    if (!event.target.checked && !category.value.trim()) category.value = 'Services';
  }
  if (['url', 'local', 'bookmark'].includes(event.target.name)) syncLocalField();
  setDirty(true);
  updatePreview();
});

function isLoopbackUrl(value) {
  try {
    const host = new URL(value).hostname.toLowerCase().replace(/^\[|\]$/g, '');
    return host === 'localhost' || host.endsWith('.localhost') || host === '::1' || /^127(\.\d{1,3}){3}$/.test(host);
  } catch {
    return false;
  }
}

// Local apps are opened by the browser directly: they cannot be proxied. Bookmarks are plain links: no device,
// container, status path or proxy, and the category becomes an optional Favorites folder.
function syncLocalField() {
  const { bookmark, local, proxy, path, container, statusPath, category } = el.form.elements;
  const locked = !state.writesEnabled || state.saving;
  const fav = bookmark.checked;
  if (fav) local.checked = false;
  if (local.checked || fav) proxy.checked = false;
  local.disabled = locked || fav;
  proxy.disabled = locked || local.checked || fav;
  path.disabled = locked || local.checked || fav;
  container.disabled = locked || fav;
  statusPath.disabled = locked || fav;
  el.form.classList.toggle('is-bookmark', fav);
  category.setAttribute('list', fav ? 'folderList' : 'categoryList');
  category.placeholder = fav ? 'none (optional folder)' : 'Media';
  $('#categoryLabel').firstChild.textContent = fav ? 'Folder in Favorites ' : 'Category ';
}

/* Unsaved edits: Revert reloads the last saved version; switching or closing asks first. */
function setDirty(dirty) {
  state.dirty = dirty;
  $('#revertService').disabled = !dirty || !state.writesEnabled || state.saving;
  $('#win-manager').classList.toggle('dirty', dirty);
  if (dirty) setFormStatus('Unsaved changes.');
}

function confirmDiscard() {
  return !state.dirty || confirm('Discard the unsaved changes to this shortcut?');
}

$('#revertService').addEventListener('click', () => {
  selectService(state.admin.some((item) => item.id === state.selectedId) ? state.selectedId : null);
  setFormStatus('Changes discarded: back to the last saved version.');
});

el.form.addEventListener('submit', (event) => {
  event.preventDefault();
  saveService().catch((error) => setFormStatus(error.message, true));
});

async function saveService() {
  if (!state.writesEnabled || state.saving) return;
  if (!el.form.reportValidity()) return;
  const data = formService();
  const exists = state.admin.some((item) => item.id === state.selectedId);
  const url = exists ? `/api/admin/services/${encodeURIComponent(state.selectedId)}` : '/api/admin/services';
  await withBusy(async () => {
    const result = await api(url, { method: exists ? 'PUT' : 'POST', body: JSON.stringify(data) });
    await refreshAfterWrite(result.service?.id || data.id, exists ? 'Saved. Backup created.' : 'Added. Backup created.');
    if (!exists) clippySay(`${data.name} joined the desktop. It looks like you are building an empire.`);
  });
}

$('#deleteService').addEventListener('click', () => (async () => {
  if (state.saving || !state.selectedId || !confirm(`Delete “${state.selectedId}”? A backup is made first.`)) return;
  await withBusy(async () => {
    await api(`/api/admin/services/${encodeURIComponent(state.selectedId)}`, { method: 'DELETE' });
    await refreshAfterWrite(null, 'Deleted. Backup created.');
  });
})().catch((error) => setFormStatus(error.message, true)));

async function moveSelected(direction) {
  if (state.saving) return;
  const index = state.admin.findIndex((item) => item.id === state.selectedId);
  const next = index + direction;
  if (index < 0 || next < 0 || next >= state.admin.length) return;
  const services = state.admin.slice();
  [services[index], services[next]] = [services[next], services[index]];
  await withBusy(async () => {
    await api('/api/admin/services/reorder', { method: 'POST', body: JSON.stringify({ ids: services.map((service) => service.id) }) });
    await refreshAfterWrite(state.selectedId, 'Reordered.');
  });
}
$('#moveUp').addEventListener('click', () => moveSelected(-1).catch((error) => setFormStatus(error.message, true)));
$('#moveDown').addEventListener('click', () => moveSelected(1).catch((error) => setFormStatus(error.message, true)));

$('#newService').addEventListener('click', () => {
  if (!confirmDiscard()) return;
  delete el.form.elements.id.dataset.touched;
  selectService(null);
  el.form.elements.name.focus();
});

async function refreshAfterWrite(selectedId, message) {
  await loadConfig();
  const adminConfig = await api('/api/admin/config');
  state.admin = adminConfig.services || [];
  selectService(selectedId || state.admin[0]?.id || null);
  setFormStatus(message);
  loadStatus();
  // The server re-probes right after a save; pick up the fresh dot without waiting 30 s.
  setTimeout(loadStatus, 2500);
  if (state.dockerEnabled) loadDocker();
  if (state.hostScanEnabled) loadHost();
}

function setFormStatus(text, error = false) {
  el.formStatus.textContent = text;
  el.formStatus.classList.toggle('error', error);
}

async function withBusy(task) {
  state.saving = true;
  win('manager').classList.add('saving');
  setFormStatus('Writing YAML…');
  try {
    return await task();
  } finally {
    const text = el.formStatus.textContent;
    const isError = el.formStatus.classList.contains('error');
    state.saving = false;
    win('manager').classList.remove('saving');
    selectService(state.selectedId);
    setFormStatus(text, isError);
  }
}

/* ---------------------------------------------------------------- docker window */

async function openDocker() {
  if (!state.dockerEnabled && !state.hostScanEnabled) return;
  openWindow('docker');
  if (!state.docker && state.dockerEnabled) el.dockerRows.innerHTML = '<tr><td colspan="6" class="docker-empty">Asking the whale…</td></tr>';
  renderDocker();
  if (state.hostScanEnabled && !state.host) loadHost();
  await loadDocker(true);
}

function portLinks(container) {
  const host = state.docker?.linkHost || location.hostname;
  const via = container.network?.kind === 'container' ? `<small class="via" title="Shares the network of ${attr(container.network.via)}">via ${escapeHtml(container.network.via)}</small>` : '';
  if (container.network?.kind === 'host') return '<small class="via" title="network_mode: host, listens directly on the host">host network</small>';
  const front = container.publicUrl ? `<a class="port public" href="${attr(container.publicUrl)}" target="_blank" rel="noreferrer" title="Through Caddy">🔒 ${escapeHtml(new URL(container.publicUrl).hostname.split('.')[0])}</a> ` : '';
  return front + container.ports.map((port) => {
    if (port.type !== 'tcp') return `<span class="port">${port.public}/${port.type}</span>`;
    const scheme = [443, 8443, 9443].includes(port.private) ? 'https' : 'http';
    return `<a class="port" href="${attr(`${scheme}://${host}:${port.public}`)}" target="_blank" rel="noreferrer" title="→ ${port.private}">${port.public}</a>`;
  }).join(' ') + via || '<span class="tp-muted">—</span>';
}

function renderDocker() {
  const data = state.docker;
  if (!data) {
    if (!state.dockerEnabled && state.hostScanEnabled) el.dockerRows.innerHTML = hostRows(el.dockerSearch.value.trim().toLowerCase());
    return;
  }
  const info = data.info;
  el.dockerInfo.innerHTML = data.error
    ? `<span class="docker-error">⚠️ ${escapeHtml(data.error)}${data.stale ? ' (showing last known state)' : ''}</span>`
    : info ? [
      `<b>${escapeHtml(info.name || 'Docker host')}</b>`,
      info.serverVersion && `Docker ${escapeHtml(info.serverVersion)}`,
      info.os && escapeHtml(info.os),
      info.cpus && `${info.cpus} CPU`,
      info.memory && `${bytes(info.memory)} RAM`,
      `${info.running ?? '?'} running · ${info.stopped ?? '?'} stopped`,
      info.images != null && `${info.images} images`,
    ].filter(Boolean).join('<span class="sep">|</span>') : '';
  const q = el.dockerSearch.value.trim().toLowerCase();
  const rows = data.containers.filter((c) => {
    if (state.dockerFilter === 'running' && c.state !== 'running') return false;
    if (state.dockerFilter === 'stopped' && c.state === 'running') return false;
    if (state.dockerFilter === 'new' && !c.suggestion) return false;
    return !q || `${c.name} ${c.image} ${c.project || ''}`.toLowerCase().includes(q);
  });
  const dockerHead = `<tr class="docker-group"><td colspan="6">🐳 <b>Docker containers</b>${info ? ` <small>(${info.running ?? '?'} running · ${info.stopped ?? '?'} stopped)</small>` : ''}</td></tr>`;
  el.dockerRows.innerHTML = dockerHead + (rows.map((c) => {
    const level = c.state !== 'running' ? 'down' : c.health === 'unhealthy' ? 'warn' : 'up';
    const linked = c.services.map((id) => state.services.find((s) => s.id === id)).filter(Boolean);
    const dash = linked.length
      ? linked.map((s) => `<span class="linked">${iconHtml(s, 'svc-icon tiny')}${escapeHtml(s.name)}</span>`).join(' ')
      : c.suggestion && state.writesEnabled
        ? `<button type="button" class="xp-button small primary" data-adopt="${attr(c.name)}">➕ Add</button>`
        : '<span class="tp-muted">—</span>';
    return `<tr data-level="${level}">
      <td><i class="dot ${level}" title="${attr(c.state)}${c.health ? ` (${attr(c.health)})` : ''}"></i></td>
      <td><strong>${escapeHtml(c.name)}</strong>${c.project ? `<small>${escapeHtml(c.project)}</small>` : ''}</td>
      <td class="mono" title="${attr(c.image)}">${escapeHtml(c.image.length > 42 ? `…${c.image.slice(-41)}` : c.image)}</td>
      <td>${portLinks(c)}</td>
      <td>${escapeHtml(c.status)}</td>
      <td>${dash}</td>
    </tr>`;
  }).join('') || '<tr><td colspan="6" class="docker-empty">No containers match.</td></tr>');
  if (state.hostScanEnabled) el.dockerRows.insertAdjacentHTML('beforeend', hostRows(q));
}

function hostRows(q) {
  const head = (text) => `<tr class="docker-group"><td colspan="6">🖥️ <b>On the host</b> <small>(not in a container${state.host?.target ? `, ports of ${escapeHtml(state.host.target)}` : ''})</small>${text ? ` · ${text}` : ''}</td></tr>`;
  if (!state.host) return head('<span class="tp-muted">Scanning ports…</span>');
  if (state.host.error) return head(`<span class="docker-error">⚠️ ${escapeHtml(state.host.error)}</span>`);
  if (state.dockerFilter === 'stopped') return '';
  const rows = state.host.services.filter((h) => {
    if (state.dockerFilter === 'new' && !h.suggestion) return false;
    return !q || `${h.name} ${h.title} ${h.server} ${h.ports.map((p) => p.port).join(' ')}`.toLowerCase().includes(q);
  });
  const meta = [
    state.hostLoading ? 'rescanning…' : state.host.scannedAt && `scanned ${new Date(state.host.scannedAt).toLocaleTimeString()}`,
    state.host.caddy?.error && `⚠️ ${escapeHtml(state.host.caddy.error)}`,
  ].filter(Boolean).join(' · ');
  return head(`<span class="tp-muted">${meta}</span>`) + (rows.map((h) => {
    const linked = h.services.map((id) => state.services.find((s) => s.id === id)).filter(Boolean);
    const dash = linked.length
      ? linked.map((s) => `<span class="linked">${iconHtml(s, 'svc-icon tiny')}${escapeHtml(s.name)}</span>`).join(' ')
      : h.suggestion && state.writesEnabled
        ? `<button type="button" class="xp-button small primary" data-adopt-host="${attr(h.key)}">➕ Add</button>`
        : '<span class="tp-muted">—</span>';
    const ports = h.ports.map((p) => {
      const href = `${p.scheme}://${state.host.target}:${p.port}`;
      return `<a class="port" href="${attr(state.docker?.linkHost ? `${p.scheme}://${state.docker.linkHost}:${p.port}` : href)}" target="_blank" rel="noreferrer" title="${attr(p.scheme.toUpperCase())} · HTTP ${p.status}">${p.port}</a>`;
    }).join(' ');
    const front = h.ports.find((p) => p.url);
    const frontLink = front ? `<a class="port public" href="${attr(front.url)}" target="_blank" rel="noreferrer" title="Through Caddy">🔒 ${escapeHtml(new URL(front.url).hostname.split('.')[0])}</a> ` : '';
    const what = [h.server, h.title].filter(Boolean).join(' · ') || '—';
    return `<tr data-level="up" class="host-row">
      <td><i class="dot up" title="listening"></i></td>
      <td><strong>${escapeHtml(h.name)}</strong><small>host</small></td>
      <td class="mono" title="${attr(what)}">${escapeHtml(what.length > 42 ? `${what.slice(0, 41)}…` : what)}</td>
      <td>${frontLink}${ports}</td>
      <td>Listening</td>
      <td>${dash}</td>
    </tr>`;
  }).join('') || '<tr><td colspan="6" class="docker-empty">Nothing else answers HTTP on the host.</td></tr>');
}

$$('[data-docker-filter]').forEach((button) => button.addEventListener('click', () => {
  state.dockerFilter = button.dataset.dockerFilter;
  $$('[data-docker-filter]').forEach((b) => b.classList.toggle('active', b === button));
  renderDocker();
}));
el.dockerSearch.addEventListener('input', renderDocker);
$('#dockerRefresh').addEventListener('click', () => { loadDocker(true); if (state.hostScanEnabled) loadHost(true); });
el.dockerRows.addEventListener('click', (event) => {
  const hostButton = event.target.closest('[data-adopt-host]');
  if (hostButton) {
    const found = state.host?.services.find((h) => h.key === hostButton.dataset.adoptHost);
    if (!found?.suggestion) return;
    const s = found.suggestion;
    let id = s.id;
    for (let n = 2; state.services.some((svc) => svc.id === id); n += 1) id = `${s.id}-${n}`;
    delete el.form.elements.id.dataset.touched;
    openManager({ id, name: s.name, description: s.description, url: s.url, icon: s.icon, category: s.category });
    clippySay(`It looks like ${s.name} runs right on the host. ${s.category ? `Filed under ${s.category}` : 'Pick a category'}, check the URL, then Save.`);
    if (!s.category) el.form.elements.category.focus();
    return;
  }
  const button = event.target.closest('[data-adopt]');
  if (!button) return;
  const container = state.docker.containers.find((c) => c.name === button.dataset.adopt);
  if (!container?.suggestion) return;
  const s = container.suggestion;
  let id = s.id;
  for (let n = 2; state.services.some((svc) => svc.id === id); n += 1) id = `${s.id}-${n}`;
  delete el.form.elements.id.dataset.touched;
  openManager({ id, name: s.name, description: s.description, url: s.url || `http://${location.hostname}:${s.port || 80}`, icon: s.icon, category: s.category, container: s.container });
  clippySay(s.category
    ? `It looks like you're adopting ${s.name}. Filed under ${s.category}: check the URL, then Save.`
    : `It looks like you're adopting ${s.name}. Pick a category, check the URL, then Save.`);
  if (!s.category) el.form.elements.category.focus();
});

/* ---------------------------------------------------------------- shortcut context menu */

// Right-click (or long-press on touch, or the ⚙️ on a tile) any shortcut: open it, or jump to its settings.
const ctx = { menu: $('#ctxMenu'), id: null, press: null };

function showContextMenu(id, x, y) {
  const service = state.services.find((item) => item.id === id);
  if (!service) return;
  ctx.id = id;
  $('#ctxTitle').textContent = service.name;
  ctx.menu.hidden = false;
  const { width, height } = ctx.menu.getBoundingClientRect();
  ctx.menu.style.left = `${Math.max(4, Math.min(x, innerWidth - width - 4))}px`;
  ctx.menu.style.top = `${Math.max(4, Math.min(y, innerHeight - height - 4))}px`;
  ctx.menu.querySelector('[data-ctx="edit"]').focus();
}
function hideContextMenu() { ctx.menu.hidden = true; ctx.id = null; }

function editService(id) {
  hideContextMenu();
  toggleStart(false);
  openManager(null, id);
}

document.addEventListener('contextmenu', (event) => {
  const target = event.target.closest('.tile[data-id], .details-table tr[data-id], .sm-item[data-id]');
  if (!target) return hideContextMenu();
  event.preventDefault();
  showContextMenu(target.dataset.id, event.clientX, event.clientY);
});
document.addEventListener('pointerdown', (event) => {
  if (!ctx.menu.hidden && !ctx.menu.contains(event.target)) hideContextMenu();
  if (event.pointerType !== 'touch') return;
  const target = event.target.closest('.tile[data-id], .details-table tr[data-id], .sm-item[data-id]');
  if (!target) return;
  clearTimeout(ctx.press);
  ctx.press = setTimeout(() => { ctx.pressed = true; showContextMenu(target.dataset.id, event.clientX, event.clientY); }, 550);
});
['pointerup', 'pointercancel', 'pointermove'].forEach((type) => document.addEventListener(type, (event) => {
  if (type === 'pointermove' && event.pointerType === 'touch' && Math.abs(event.movementX) + Math.abs(event.movementY) < 4) return;
  clearTimeout(ctx.press);
}));
// A long-press must not also follow the link; the gear never does.
document.addEventListener('click', (event) => {
  const gear = event.target.closest('[data-edit]');
  if (gear) { event.preventDefault(); event.stopPropagation(); editService(gear.dataset.edit); return; }
  if (ctx.pressed) { ctx.pressed = false; if (event.target.closest('[data-id]')) event.preventDefault(); }
}, true);
document.addEventListener('keydown', (event) => { if (event.key === 'Escape' && !ctx.menu.hidden) { event.stopPropagation(); hideContextMenu(); } }, true);
addEventListener('blur', hideContextMenu);
addEventListener('resize', hideContextMenu);

ctx.menu.addEventListener('click', (event) => {
  const action = event.target.closest('[data-ctx]')?.dataset.ctx;
  const service = state.services.find((item) => item.id === ctx.id);
  if (!action || !service) return;
  if (action === 'edit') return editService(service.id);
  hideContextMenu();
  if (action === 'open') {
    if (service.proxy) location.href = serviceHref(service);
    else open(serviceHref(service), '_blank', 'noreferrer');
  }
  if (action === 'tab') open(serviceHref(service), '_blank', 'noreferrer');
  if (action === 'copy') navigator.clipboard?.writeText(service.url).then(() => clippySay(`Copied ${service.url}`)).catch(() => {});
  return undefined;
});

/* ---------------------------------------------------------------- clippy + balloon + clock */

el.clippyImage.addEventListener('error', () => {
  if (el.clippyImage.dataset.fallbackApplied) return;
  el.clippyImage.dataset.fallbackApplied = 'true';
  el.clippyImage.src = '/assets/clippy.svg';
});
$('.clip').addEventListener('click', () => {
  clippySay(TIPS[tipIndex % TIPS.length]);
  tipIndex += 1;
});
$('.balloon-close').addEventListener('click', () => { el.balloon.hidden = true; });
// A tray balloon pops up exactly where Clippy stands: he steps up for as long as it is shown.
new MutationObserver(() => {
  el.clippy.style.setProperty('--lift', el.balloon.hidden ? '0px' : `${el.balloon.offsetHeight + 14}px`);
}).observe(el.balloon, { attributes: true, attributeFilter: ['hidden'], childList: true, subtree: true, characterData: true });
el.trayHealth.addEventListener('click', () => balloon('Service health', `${el.healthText.textContent}. ${el.lastCheck.textContent}`, 'info'));

function tick() {
  const now = new Date();
  el.clock.textContent = new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit' }).format(now);
  el.clock.title = new Intl.DateTimeFormat(undefined, { dateStyle: 'full' }).format(now);
  if (state.statusCheckedAt) el.lastCheck.textContent = `Last check: ${timeAgo(state.statusCheckedAt)}`;
}

/* ---------------------------------------------------------------- AI usage (CodexBar) */

// The AI window lives in its own modules; the build id travels along so a new image is never half-cached.
const assetVersion = new URL(import.meta.url).search;
const [{ setupAi }, aiCore, { setupBackup }] = await Promise.all([import(`./ai.js${assetVersion}`), import(`./ai-core.js${assetVersion}`), import(`./backup.js${assetVersion}`)]);
const aiUi = setupAi({ $, $$, api, timeAgo, state, prefs, savePrefs, openWindow, win, isOpen, balloon, renderMenuChecks }, aiCore);
const openAi = (tab) => aiUi.openAi(tab);
const backupUi = setupBackup({ $, api, timeAgo, bytes, escapeHtml, state, prefs, savePrefs, openWindow, isOpen, balloon, clippySay }, aiCore);

/* ---------------------------------------------------------------- boot */

tick();
setInterval(tick, 15000);
renderTaskButtons();
focusWindow('main');
try {
  await loadConfig();
} catch (error) {
  el.grid.innerHTML = `<div class="empty-state"><span class="empty-icon">💥</span><strong>Could not load the catalog.</strong><span>${escapeHtml(error.message)}</span></div>`;
}
aiUi.start();
await loadStatus();
backupUi.start();
if (state.firstStatus) setTimeout(loadStatus, 2500);
loadDocker();
loadHost();
setInterval(loadStatus, 30000);
setInterval(() => { if (state.dockerEnabled) loadDocker(); }, 60000);
document.addEventListener('visibilitychange', () => { if (!document.hidden) loadStatus(); });
