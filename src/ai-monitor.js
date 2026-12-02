// AI usage monitor: keeps CodexBar measurements flowing while nobody has the window open, remembers how every
// quota window moved (for the Performance graphs) and turns notable moves into events (for notifications).
// State lives in one small private JSON file next to the CodexBar config: numbers, labels and timestamps only.
import fs from 'node:fs/promises';
import path from 'node:path';

const DAY = 24 * 60 * 60 * 1000;
const LEVELS = [50, 75, 90, 100];
const KEEP_MS = 35 * DAY;
const MAX_EVENTS = 300;

export function seriesKey(entry, window) {
  const who = entry.loginAccountId || `${entry.provider}:${entry.account || entry.email || 'default'}`;
  return `${who}|${window.id || window.slot}`;
}

export function windowTitle(window) {
  if (window.label) return window.label;
  const minutes = window.windowMinutes;
  if (minutes === 300) return 'Session';
  if (minutes === 10080) return 'Weekly';
  if (minutes && minutes % 1440 === 0) return `${minutes / 1440}-day`;
  if (minutes && minutes % 60 === 0) return `${minutes / 60}-hour`;
  return { primary: 'Session', secondary: 'Weekly', tertiary: 'Extra' }[window.slot] || 'Limit';
}

// Providers round reset times differently between readings (17:09:59 vs 17:10:00); same period within 30 min.
function samePeriod(a, b) {
  if (a === b) return true;
  const da = Date.parse(a || '');
  const db = Date.parse(b || '');
  return Number.isFinite(da) && Number.isFinite(db) && Math.abs(da - db) < 30 * 60 * 1000;
}

function duration(seconds) {
  const minutes = Math.max(1, Math.round(seconds / 60));
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return `${hours} h${minutes % 60 ? ` ${minutes % 60} min` : ''}`;
  return `${Math.round(hours / 24)} days`;
}

export function createAiMonitor({ codexbar, file, intervalMs = 60_000, now = () => Date.now() } = {}) {
  let data = { version: 1, series: {}, events: [], lastEventId: 0, state: {} };
  let loaded = false;
  let saveTimer = null;
  let timer = null;
  let first = true;

  async function load() {
    if (loaded || !file) return;
    loaded = true;
    try {
      const parsed = JSON.parse(await fs.readFile(file, 'utf8'));
      if (parsed && parsed.version === 1) data = { ...data, ...parsed };
      first = false; // a stored baseline exists: transitions since the last run still count
    } catch { /* fresh start */ }
  }

  function scheduleSave() {
    if (!file || saveTimer) return;
    saveTimer = setTimeout(() => { saveTimer = null; save().catch((error) => console.warn(`AI monitor save failed: ${error.message}`)); }, 3000);
    saveTimer.unref?.();
  }

  async function save() {
    if (!file) return;
    await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    const tmp = `${file}.${process.pid}.tmp`;
    await fs.writeFile(tmp, JSON.stringify(data), { mode: 0o600 });
    await fs.rename(tmp, file);
  }

  function emit(event) {
    data.lastEventId += 1;
    data.events.push({ id: data.lastEventId, at: new Date(now()).toISOString(), ...event });
    if (data.events.length > MAX_EVENTS) data.events.splice(0, data.events.length - MAX_EVENTS);
  }

  function record(key, meta, t, value) {
    const series = data.series[key] ||= { ...meta, points: [], resets: [] };
    Object.assign(series, meta);
    const last = series.points.at(-1);
    // Store changes, plus a heartbeat every 30 min so flat lines still show the account was being watched.
    if (!last || Math.abs(last[1] - value) >= 0.5 || t - last[0] >= 1800) series.points.push([t, Math.round(value * 10) / 10]);
    else last[0] = t; // extend the flat segment instead of piling up identical points
    const cutoff = Math.floor((now() - KEEP_MS) / 1000);
    while (series.points.length && series.points[0][0] < cutoff) series.points.shift();
    while (series.resets.length && series.resets[0] < cutoff) series.resets.shift();
  }

  // Compare one fresh measurement with the previous one and emit what a person would want to hear about.
  function ingest(usage) {
    const t = Math.floor(now() / 1000);
    const seen = new Set();
    for (const entry of usage?.providers || []) {
      const who = entry.account || entry.email || entry.name;
      const base = { provider: entry.provider, name: entry.name, account: who, accountId: entry.loginAccountId || null };
      const entryKey = entry.loginAccountId || `${entry.provider}:${who}`;
      const prevEntry = data.state[`entry:${entryKey}`] || {};
      const nextEntry = { error: Boolean(entry.error), status: entry.status?.indicator || 'none', credits: entry.resetCredits?.available ?? null, creditExpiry: entry.resetCredits?.nextExpiresAt || null, warnedExpiry: prevEntry.warnedExpiry || null };
      if (!first && prevEntry.error !== undefined) {
        if (nextEntry.error && !prevEntry.error) emit({ ...base, kind: 'auth', level: 'error', title: `${entry.name} · ${who}: needs attention`, body: entry.error || 'The last refresh failed.' });
        if (!nextEntry.error && prevEntry.error) emit({ ...base, kind: 'auth', level: 'info', title: `${entry.name} · ${who}: back to normal`, body: 'Usage is being read again.' });
        if (nextEntry.status !== 'none' && prevEntry.status === 'none') emit({ ...base, kind: 'status', level: 'warning', title: `${entry.name} reports a problem`, body: entry.status?.description || 'Provider status page shows an incident.', link: entry.status?.url || null });
        if (nextEntry.status === 'none' && prevEntry.status && prevEntry.status !== 'none') emit({ ...base, kind: 'status', level: 'info', title: `${entry.name} is operational again`, body: entry.status?.description || 'All systems operational.', link: entry.status?.url || null });
        if (nextEntry.credits != null && nextEntry.credits > (prevEntry.credits ?? 0)) emit({ ...base, kind: 'credit', level: 'info', title: `${entry.name} · ${who}: bonus reset available`, body: `${nextEntry.credits} saved limit reset${nextEntry.credits === 1 ? '' : 's'} ready to use.`, link: entry.manageUrl });
      }
      const expiry = Date.parse(nextEntry.creditExpiry || '');
      if (nextEntry.credits && Number.isFinite(expiry) && expiry - now() < DAY && expiry > now() && nextEntry.warnedExpiry !== nextEntry.creditExpiry) {
        emit({ ...base, kind: 'credit', level: 'warning', title: `${entry.name} · ${who}: bonus reset expires soon`, body: `A saved limit reset expires in ${duration((expiry - now()) / 1000)}. Use it or lose it.`, link: entry.manageUrl });
        nextEntry.warnedExpiry = nextEntry.creditExpiry;
      }
      data.state[`entry:${entryKey}`] = nextEntry;
      if (entry.error) continue;

      for (const window of entry.windows || []) {
        if (window.usedPercent == null || window.synthetic || window.usageKnown === false) continue;
        const key = seriesKey(entry, window);
        seen.add(key);
        const title = windowTitle(window);
        record(key, { provider: entry.provider, name: entry.name, account: who, accountId: entry.loginAccountId || null, window: window.id || window.slot, title, minutes: window.windowMinutes || null }, t, window.usedPercent);
        const prev = data.state[key];
        const used = window.usedPercent;
        const period = window.resetsAt || null;
        const next = { used, period, fired: prev?.fired || [], paceWarned: prev?.paceWarned || null };
        const label = `${entry.name} · ${who} · ${title}`;
        if (prev) {
          const reset = (prev.used >= 5 && used <= prev.used - 10)
            || (prev.period && period && Date.parse(period) - Date.parse(prev.period) > 30 * 60 * 1000 && used < prev.used);
          if (reset) {
            data.series[key].resets.push(t);
            next.fired = [];
            next.paceWarned = null;
            if (!first && prev.used >= 20) emit({ ...base, kind: 'reset', level: 'info', window: window.id, title: `${label}: limit reset`, body: `Fresh quota: ${Math.round(used)}% used now (was ${Math.round(prev.used)}%).` });
          }
          for (const level of LEVELS) {
            if (used >= level && !next.fired.includes(level)) {
              next.fired = [...next.fired, level];
              if (!first && prev.used < level) {
                emit({ ...base, kind: 'limit', level: level >= 100 ? 'error' : level >= 75 ? 'warning' : 'info', threshold: level, window: window.id,
                  title: level >= 100 ? `${label}: limit reached` : `${label}: ${level}% used`,
                  body: window.resetsAt ? `Resets in ${duration((Date.parse(window.resetsAt) - now()) / 1000)}.` : 'No reset time reported.' });
              }
            }
          }
        } else {
          next.fired = LEVELS.filter((level) => used >= level); // a new window starts quiet
        }
        const pace = window.pace;
        const resetIn = window.resetsAt ? (Date.parse(window.resetsAt) - now()) / 1000 : null;
        if (pace && pace.willLastToReset === false && pace.etaSeconds != null && resetIn && pace.etaSeconds < resetIn && used >= 15 && used < 100 && !samePeriod(next.paceWarned, period || 'open')) {
          next.paceWarned = period || 'open';
          if (!first) emit({ ...base, kind: 'pace', level: 'warning', window: window.id, title: `${label}: running out early`, body: `At this pace it runs out in ${duration(pace.etaSeconds)}, ${duration(resetIn - pace.etaSeconds)} before it resets.` });
        }
        data.state[key] = next;
      }
    }
    // Forget windows of accounts that disappeared (signed out) after their history expired.
    for (const [key, series] of Object.entries(data.series)) if (!seen.has(key) && !series.points.length) delete data.series[key];
    first = false;
    scheduleSave();
  }

  function history({ hours = 24 } = {}) {
    const since = Math.floor(now() / 1000) - Math.min(Math.max(1, Number(hours) || 24), 24 * 35) * 3600;
    return {
      now: Math.floor(now() / 1000),
      since,
      series: Object.entries(data.series).map(([key, series]) => {
        const inside = series.points.filter((point) => point[0] >= since);
        const before = series.points.filter((point) => point[0] < since).at(-1);
        return {
          key, provider: series.provider, name: series.name, account: series.account, accountId: series.accountId, window: series.window, title: series.title, minutes: series.minutes,
          points: before ? [[since, before[1]], ...inside] : inside,
          resets: series.resets.filter((at) => at >= since),
        };
      }).filter((series) => series.points.length),
    };
  }

  function events({ after = 0, limit = 100 } = {}) {
    const list = data.events.filter((event) => event.id > (Number(after) || 0));
    return { lastEventId: data.lastEventId, events: list.slice(-Math.min(Math.max(1, Number(limit) || 100), MAX_EVENTS)) };
  }

  async function tick() {
    try {
      if (!codexbar.enabled || codexbar.available === false) return;
      const current = codexbar.current;
      if (current?.updatedAt && !current.enabledCount) return; // nothing connected: stay quiet
      await codexbar.snapshot(); // refreshes on its own schedule (CODEXBAR_REFRESH_SECONDS)
    } catch { /* surfaced in the window */ }
  }

  async function start() {
    await load();
    codexbar.onUpdate((usage) => ingest(usage));
    timer = setInterval(tick, intervalMs);
    timer.unref?.();
    setTimeout(tick, 5000).unref?.();
  }

  function stop() {
    clearInterval(timer);
    if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; }
    return save();
  }

  return { start, stop, ingest, history, events, load, save, get lastEventId() { return data.lastEventId; } };
}
