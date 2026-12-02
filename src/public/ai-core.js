// AI usage: rendering helpers shared by the dashboard window and the stand-alone gadget (/gadget).
// Pure functions + a tiny notifier; no framework, no build step.

export const PREFS_KEY = 'xp-dashboard:prefs';
export const AI_DEFAULTS = {
  bars: 'used', // 'used' | 'remaining'
  resetStyle: 'countdown', // 'countdown' | 'clock'
  notify: false, // browser notifications (needs permission)
  balloons: true, // XP balloon tips inside the dashboard
  kinds: { limit: true, reset: true, pace: true, credit: true, auth: true, status: false },
  minLevel: 75,
};

export function aiPrefs() {
  let stored = {};
  try { stored = JSON.parse(localStorage.getItem(PREFS_KEY) || '{}') || {}; } catch { /* default */ }
  const ai = stored.ai || {};
  return { ...AI_DEFAULTS, ...ai, kinds: { ...AI_DEFAULTS.kinds, ...(ai.kinds || {}) } };
}

export function saveAiPrefs(next) {
  let stored = {};
  try { stored = JSON.parse(localStorage.getItem(PREFS_KEY) || '{}') || {}; } catch { /* default */ }
  stored.ai = next;
  localStorage.setItem(PREFS_KEY, JSON.stringify(stored));
}

export function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>'"`]/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', "'": '&#39;', '"': '&quot;', '`': '&#96;' }[char]));
}
const attr = escapeHtml;

export const AI_ICON = { claude: 'claude-ai', claudeplatform: 'claude-ai', codex: 'openai', openai: 'openai', copilot: 'github-copilot', gemini: 'google-gemini', cursor: 'cursor', openrouter: 'openrouter', mistral: 'mistral-ai', perplexity: 'perplexity', ollama: 'ollama', grok: 'grok', xai: 'grok', deepseek: 'deepseek' };
export const providerIcon = (id) => `/icons/${encodeURIComponent(AI_ICON[id] || id)}`;

export function duration(seconds) {
  if (!Number.isFinite(seconds)) return '';
  const minutes = Math.max(1, Math.round(seconds / 60));
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return `${hours} h${minutes % 60 ? ` ${minutes % 60} min` : ''}`;
  const days = Math.floor(hours / 24);
  return `${days} d${hours % 24 ? ` ${hours % 24} h` : ''}`;
}

export function clockTime(iso) {
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) return '';
  const today = new Date();
  const sameDay = at.toDateString() === today.toDateString();
  const tomorrow = new Date(today.getTime() + 86400000).toDateString() === at.toDateString();
  const time = at.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
  if (sameDay) return time;
  if (tomorrow) return `tomorrow ${time}`;
  const days = (at - today) / 86400000;
  return days < 6 ? `${at.toLocaleDateString(undefined, { weekday: 'short' })} ${time}` : `${at.toLocaleDateString(undefined, { day: 'numeric', month: 'short' })} ${time}`;
}

// "resets in 3 h 12 min" or "resets 17:30", following the user's preference.
export function resetText(window, style = 'countdown', { short = false } = {}) {
  if (!window?.resetsAt) return window?.resetDescription ? `resets ${window.resetDescription}` : '';
  const seconds = (Date.parse(window.resetsAt) - Date.now()) / 1000;
  if (!Number.isFinite(seconds)) return '';
  if (seconds <= 0) return 'resetting now';
  if (style === 'clock') return short ? `↻ ${clockTime(window.resetsAt)}` : `resets ${clockTime(window.resetsAt)}`;
  return short ? `↻ ${duration(seconds)}` : `resets in ${duration(seconds)}`;
}

export function windowName(window) {
  if (window.label) return window.label;
  const minutes = window.windowMinutes;
  if (minutes === 300) return 'Session';
  if (minutes === 10080) return 'Weekly';
  if (minutes && minutes % 1440 === 0) return `${minutes / 1440}-day`;
  if (minutes && minutes % 60 === 0) return `${minutes / 60}-hour`;
  return { primary: 'Session', secondary: 'Weekly', tertiary: 'Extra' }[window.slot] || 'Limit';
}

export function windowSpan(window) {
  const minutes = window.windowMinutes;
  if (!minutes) return '';
  if (minutes % 10080 === 0) return minutes === 10080 ? '7 days' : `${minutes / 10080} weeks`;
  if (minutes % 1440 === 0) return `${minutes / 1440} days`;
  if (minutes % 60 === 0) return `${minutes / 60} hours`;
  return `${minutes} min`;
}

export const level = (used) => (used >= 90 ? 'high' : used >= 75 ? 'mid' : 'low');

// XP progress bar (green blocks; amber from 75 %, red from 90 %), with an optional pace tick where usage
// "should" be by now if it were spread evenly until the reset.
export function meter(used, { expected = null, show = 'used', small = false } = {}) {
  const value = Math.max(0, Math.min(100, Number(used) || 0));
  const fill = show === 'remaining' ? 100 - value : value;
  const tick = Number.isFinite(expected) ? Math.max(0, Math.min(100, show === 'remaining' ? 100 - expected : expected)) : null;
  return `<span class="xp-meter ${level(value)}${small ? ' small' : ''}" role="meter" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${Math.round(value)}"><span style="width:${fill}%"></span>${tick != null ? `<i class="pace-tick" style="left:${tick}%" title="Even pace: ${Math.round(expected)}% by now"></i>` : ''}</span>`;
}

export function percentText(used, show = 'used') {
  if (used == null) return '—';
  const value = Math.round(Math.max(0, Math.min(100, used)));
  return show === 'remaining' ? `${100 - value}% left` : `${value}%`;
}

// One line about the pace, in plain words.
export function paceText(window) {
  const pace = window.pace;
  if (!pace || window.usedPercent == null) return null;
  const delta = Math.round(Math.abs(pace.deltaPercent ?? 0));
  if (pace.willLastToReset === false && Number.isFinite(pace.etaSeconds)) {
    const resetIn = window.resetsAt ? (Date.parse(window.resetsAt) - Date.now()) / 1000 : null;
    const early = resetIn && resetIn > pace.etaSeconds ? ` (${duration(resetIn - pace.etaSeconds)} early)` : '';
    return { tone: 'bad', text: `Runs out in ${duration(pace.etaSeconds)}${early}` };
  }
  if ((pace.deltaPercent ?? 0) > 2) return { tone: 'warn', text: `${delta}% ahead of pace · still lasts` };
  if ((pace.deltaPercent ?? 0) < -2) return { tone: 'good', text: `${delta}% in reserve · lasts` };
  return { tone: 'good', text: 'On pace · lasts' };
}

export function money(value, currency = 'USD') {
  if (!Number.isFinite(value)) return '';
  try { return new Intl.NumberFormat(undefined, { style: 'currency', currency }).format(value); } catch { return `${value.toFixed(2)} ${currency}`; }
}

export function dateText(iso) {
  const at = new Date(iso);
  return Number.isNaN(at.getTime()) ? '' : at.toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: at.getFullYear() === new Date().getFullYear() ? undefined : 'numeric' });
}

export function accountTitle(entry) {
  return entry.account && entry.account !== entry.email ? entry.account : entry.email || entry.account || entry.name;
}

// The window closest to running out: highest use, earliest reset as tie-break.
export function tightest(usage) {
  let best = null;
  for (const entry of usage?.providers || []) {
    if (entry.error) continue;
    for (const window of entry.windows || []) {
      if (window.usedPercent == null || window.synthetic) continue;
      const risk = window.usedPercent + (window.pace?.willLastToReset === false ? 50 : 0);
      if (!best || risk > best.risk) best = { entry, window, risk };
    }
  }
  return best;
}

// Tiny inline SVG history line (used % over time). Returns '' until the history covers at least
// minSpan seconds: a few minutes of data squeezed against the right edge of a 24 h box is just noise.
// The x axis starts at the first sample (capped at `since`), so a fresh history fills the box.
export function sparkline(points, { width = 90, height = 18, since = null, now = null, minSpan = 3600 } = {}) {
  if (!points || points.length < 2) return '';
  const t0 = Math.max(since ?? points[0][0], points[0][0]);
  const t1 = now ?? points.at(-1)[0];
  if (t1 - t0 < minSpan) return '';
  const span = t1 - t0;
  const xy = points.filter(([t]) => t >= t0).map(([t, v]) => [((t - t0) / span) * width, height - 1 - (Math.max(0, Math.min(100, v)) / 100) * (height - 2)]);
  if (xy.length < 2) return '';
  let d = `M${xy[0][0].toFixed(1)},${xy[0][1].toFixed(1)}`;
  for (let i = 1; i < xy.length; i += 1) d += `H${xy[i][0].toFixed(1)}V${xy[i][1].toFixed(1)}`;
  d += `H${width}`;
  const area = `${d}V${height}H${xy[0][0].toFixed(1)}Z`;
  return `<svg class="ai-spark" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}" aria-hidden="true"><path class="ai-spark-area" d="${area}" /><path class="ai-spark-line" d="${d}" /></svg>`;
}

// Human label for a sparkline's time span ("Last 24 hours", "Last 3 h").
export function sparkSpanText(points, since, now) {
  if (!points?.length) return '';
  const t0 = Math.max(since ?? points[0][0], points[0][0]);
  const hours = Math.round((now - t0) / 3600);
  return hours >= 23 ? 'Last 24 hours' : `Last ${Math.max(1, hours)} h`;
}

// Task-Manager style history graph: black panel, green grid that scrolls with time, green step line,
// yellow dashed markers where the quota reset.
export function historyGraph(series, { since, now, width = 600, height = 120 }) {
  const span = Math.max(1, now - since);
  const x = (t) => ((t - since) / span) * width;
  const y = (v) => height - (Math.max(0, Math.min(100, v)) / 100) * height;
  const gridStep = width / 24;
  const offset = ((now / 60) % 24) * (gridStep / 24); // grid drifts like the real thing
  let grid = '';
  for (let gx = width - offset; gx > 0; gx -= gridStep) grid += `M${gx.toFixed(1)},0V${height}`;
  for (let gy = 0; gy <= height; gy += height / 10) grid += `M0,${gy.toFixed(1)}H${width}`;
  const pts = series.points;
  let line = '';
  let area = '';
  if (pts.length) {
    line = `M${x(pts[0][0]).toFixed(1)},${y(pts[0][1]).toFixed(1)}`;
    for (let i = 1; i < pts.length; i += 1) line += `H${x(pts[i][0]).toFixed(1)}V${y(pts[i][1]).toFixed(1)}`;
    line += `H${x(now).toFixed(1)}`;
    area = `${line}V${height}H${x(pts[0][0]).toFixed(1)}Z`;
  }
  const resets = (series.resets || []).map((t) => `<line class="tm-reset" x1="${x(t).toFixed(1)}" x2="${x(t).toFixed(1)}" y1="0" y2="${height}"><title>Reset ${new Date(t * 1000).toLocaleString()}</title></line>`).join('');
  const warn = `<line class="tm-warn" x1="0" x2="${width}" y1="${y(90)}" y2="${y(90)}" />`;
  return `<svg class="tm-graph" viewBox="0 0 ${width} ${height}" preserveAspectRatio="none" role="img" aria-label="${attr(series.title)} history">
    <path class="tm-grid" d="${grid}" />${warn}<path class="tm-area" d="${area}" /><path class="tm-line" d="${line}" />${resets}</svg>`;
}

// LED column like Task Manager's "CPU Usage" box.
export function ledGauge(used) {
  const lit = Math.round((Math.max(0, Math.min(100, used || 0)) / 100) * 20);
  let cells = '';
  for (let i = 19; i >= 0; i -= 1) cells += `<i class="${i < lit ? `on ${i >= 18 ? 'high' : i >= 15 ? 'mid' : ''}` : ''}"></i>`;
  return `<div class="tm-led"><div class="tm-led-cells">${cells}</div><b>${used == null ? '—' : `${Math.round(used)} %`}</b></div>`;
}

// The compact view used by the desktop gadget, the pop-out window and the tray tooltip.
export function gadgetBody(usage, prefs = AI_DEFAULTS) {
  const list = (usage?.providers || []);
  if (!usage) return '<div class="gd-empty">Loading…</div>';
  if (!list.length) return `<div class="gd-empty">${usage.enabledCount ? 'Waiting for the first reading…' : 'No AI accounts connected.'}</div>`;
  return list.map((entry) => {
    const name = accountTitle(entry);
    const head = `<div class="gd-head"><img src="${attr(providerIcon(entry.provider))}" alt="" onerror="this.style.visibility='hidden'" /><b>${escapeHtml(entry.name)}</b><span>${escapeHtml(name)}</span>${entry.plan ? `<em>${escapeHtml(entry.plan)}</em>` : ''}</div>`;
    if (entry.error) return `<div class="gd-acct error">${head}<div class="gd-err">⚠️ needs attention</div></div>`;
    const rows = (entry.windows || []).filter((window) => !window.synthetic && window.usedPercent != null).slice(0, 4).map((window) => {
      const pace = paceText(window);
      return `<div class="gd-row" title="${attr(`${windowName(window)} ${percentText(window.usedPercent)} used · ${resetText(window, 'countdown')}${pace ? ` · ${pace.text}` : ''}`)}">
        <span class="gd-name">${escapeHtml(windowName(window))}</span>${meter(window.usedPercent, { show: prefs.bars, small: true, expected: window.pace?.expectedUsedPercent })}
        <span class="gd-val ${pace?.tone === 'bad' ? 'bad' : ''}">${escapeHtml(percentText(window.usedPercent, prefs.bars))}</span><span class="gd-reset">${escapeHtml(resetText(window, prefs.resetStyle, { short: true }))}</span></div>`;
    }).join('');
    const bonus = entry.resetCredits?.available ? `<div class="gd-bonus">🎁 ${entry.resetCredits.available} bonus reset${entry.resetCredits.available === 1 ? '' : 's'}</div>` : '';
    return `<div class="gd-acct">${head}${rows || '<div class="gd-err">No limits reported</div>'}${bonus}</div>`;
  }).join('');
}

export function trayText(usage) {
  return (usage?.providers || []).map((entry) => {
    if (entry.error) return `${entry.name} · ${accountTitle(entry)}: needs attention`;
    const parts = (entry.windows || []).filter((w) => !w.synthetic && w.usedPercent != null).slice(0, 3).map((w) => `${windowName(w)} ${Math.round(w.usedPercent)}%`);
    return `${entry.name} · ${accountTitle(entry)}: ${parts.join(', ') || 'no limits'}`;
  }).join('\n') || 'AI Usage';
}

// 16×16 tray glyph: two pixel bars (worst session-ish and worst weekly-ish window).
export function trayIcon(usage) {
  let a = 0;
  let b = 0;
  let alert = false;
  for (const entry of usage?.providers || []) {
    if (entry.error) alert = true;
    for (const window of entry.windows || []) {
      if (window.usedPercent == null || window.synthetic) continue;
      if ((window.windowMinutes || 0) <= 1440) a = Math.max(a, window.usedPercent);
      else b = Math.max(b, window.usedPercent);
    }
  }
  const color = (v) => (v >= 90 ? '#e2421f' : v >= 75 ? '#e8a800' : '#2bb52b');
  const bar = (xPos, v) => { const h = Math.max(1, Math.round((Math.min(100, v) / 100) * 12)); return `<rect x="${xPos}" y="${14 - h}" width="5" height="${h}" fill="${color(v)}"/>`; };
  return `<svg viewBox="0 0 16 16" width="16" height="16" shape-rendering="crispEdges" aria-hidden="true"><rect x="0.5" y="0.5" width="15" height="15" fill="#0a0a0a" stroke="#6b6b6b"/>${bar(2, a)}${bar(9, b)}${alert ? '<rect x="11" y="1" width="4" height="4" fill="#e2421f"/>' : ''}</svg>`;
}

// ---- Notifications: events come from the server (it watches even with no browser open); every open page
// polls them, and the notification tag is the event id, so several tabs never double up.
const SEEN_KEY = 'xp-dashboard:ai-last-event';

export function wantsEvent(event, prefs) {
  if (!prefs.kinds[event.kind]) return false;
  if (event.kind === 'limit' && Number(event.threshold) < Number(prefs.minLevel || 75)) return false;
  return true;
}

export async function showSystemNotification(event) {
  if (!('Notification' in window) || Notification.permission !== 'granted') return false;
  const options = {
    body: event.body || '',
    tag: `xp-ai-${event.id}`,
    icon: '/icon-192.png',
    badge: '/favicon-32.png',
    data: { url: event.link || '/?open=ai' },
    requireInteraction: event.level === 'error',
  };
  try {
    const registration = await navigator.serviceWorker?.getRegistration?.('/');
    if (registration) { await registration.showNotification(event.title, options); return true; }
  } catch { /* fall back below */ }
  try { new Notification(event.title, options); return true; } catch { return false; }
}

// Each page keeps its own cursor (for its balloons); the shared cursor in localStorage decides which events still
// deserve a system notification, so two open tabs or the gadget never announce the same event twice.
export function createEventFeed({ fetchJson, onEvents }) {
  let timer = null;
  let busy = false;
  let pageLast = null;
  async function poll(known = null) {
    if (busy) return;
    busy = true;
    try {
      if (pageLast == null) {
        const head = Number(known ?? (await fetchJson('/api/admin/ai/events?limit=1')).lastEventId) || 0;
        const raw = localStorage.getItem(SEEN_KEY);
        // Pick up what happened while this browser was away (e.g. laptop asleep), but never replay a fresh install.
        pageLast = raw == null ? head : Math.min(Number(raw) || 0, head);
        if (pageLast === head) { localStorage.setItem(SEEN_KEY, String(head)); return; }
      }
      if (known != null && Number(known) <= pageLast) return;
      const { events = [], lastEventId = 0 } = await fetchJson(`/api/admin/ai/events?after=${pageLast}`);
      const fresh = events.filter((event) => event.id > pageLast);
      pageLast = Math.max(pageLast, Number(lastEventId) || 0, ...fresh.map((event) => event.id));
      const shared = Number(localStorage.getItem(SEEN_KEY)) || 0;
      const unseen = fresh.filter((event) => event.id > shared && Date.now() - Date.parse(event.at) < 12 * 3600 * 1000);
      if (pageLast > shared) localStorage.setItem(SEEN_KEY, String(pageLast));
      if (fresh.length) onEvents(fresh, unseen);
    } catch { /* next round */ } finally { busy = false; }
  }
  return {
    poll,
    start(everyMs = 60_000) { clearInterval(timer); timer = setInterval(() => poll(), everyMs); poll(); },
    stop() { clearInterval(timer); },
  };
}

export async function registerWorker() {
  if (!('serviceWorker' in navigator) || !window.isSecureContext) return null;
  try { return await navigator.serviceWorker.register('/sw.js', { scope: '/' }); } catch { return null; }
}
