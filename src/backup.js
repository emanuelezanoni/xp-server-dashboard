// Daily backup status. Reads the report a backup job leaves in a folder (BACKUP_REPORT_DIR, mounted read-only):
//   status.json   {"time": ISO, "ok": bool, "seconds": n}   written last, so it marks a finished run
//   last-run.md   "- <item>: ok | FAILED (...) | WARN (...)" lines, one per step
//   last-run.log  restic output, only used for sizes, snapshot ids and past days
// A job that stops running leaves an old "ok" behind, so the age of the report counts as much as its content.
import fs from 'node:fs/promises';
import path from 'node:path';

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const KEEP_RUNS = 120;
const RUNNING_MAX = 3 * HOUR;
const UNITS = { B: 1, KiB: 1024, MiB: 1024 ** 2, GiB: 1024 ** 3, TiB: 1024 ** 4 };

const toBytes = (value, unit) => Math.round(Number(value) * (UNITS[unit] || 1));
const dayOf = (iso) => String(iso).slice(0, 10);
const pad = (n) => String(n).padStart(2, '0');
const localDay = (ms) => { const d = new Date(ms); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; };
const shiftDay = (day, n) => new Date(Date.parse(`${day}T12:00:00Z`) + n * DAY).toISOString().slice(0, 10);

export function parseReport(text) {
  const time = /^# \S+ (\S+)/m.exec(text)?.[1] || null;
  const head = text.split(/^## /m)[0];
  const items = [...head.matchAll(/^- ([\w.-]+): (.+)$/gm)].map(([, name, result]) => {
    const value = result.trim();
    return { name, result: value, level: /^ok$/i.test(value) ? 'up' : /^warn/i.test(value) ? 'warn' : 'down' };
  });
  return { time, items };
}

// Per target: what this run added, and the snapshots the repository still holds.
export function parseLog(text) {
  const targets = {};
  let current = null;
  for (const line of text.split('\n')) {
    let m;
    if ((m = /^\[\d\d:\d\d:\d\d\] dump ([\w.-]+) ok \(([\d.]+)([KMGT]?)\)/.exec(line))) targets[`dump-${m[1]}`] = { snapshots: [], size: toBytes(m[2], m[3] ? `${m[3]}iB` : 'B') };
    else if ((m = /^\[\d\d:\d\d:\d\d\] ([\w.-]+): backup$/.exec(line))) current = targets[m[1]] = { snapshots: [] };
    else if (!current) continue;
    else if ((m = /^Files:\s+(\d+) new,\s+(\d+) changed/.exec(line))) { current.filesNew = Number(m[1]); current.filesChanged = Number(m[2]); }
    else if ((m = /^Added to the repository: [\d.]+ \w+ \(([\d.]+) (\w+) stored\)/.exec(line))) current.stored = toBytes(m[1], m[2]);
    else if ((m = /^processed (\d+) files, ([\d.]+) (\w+)/.exec(line))) { current.files = Number(m[1]); current.size = toBytes(m[2], m[3]); }
    else if ((m = /^snapshot ([0-9a-f]{8,}) saved/.exec(line))) current.snapshot = m[1];
    else if ((m = /^remaining:\s+\d+ blobs \/ ([\d.]+) (\w+)/.exec(line))) current.repoSize = toBytes(m[1], m[2]);
    // Rows of the "keep" table carry a reason ("daily snapshot"); rows of the "remove" table do not.
    else if ((m = /^([0-9a-f]{8})\s+(\d{4}-\d\d-\d\d) (\d\d:\d\d:\d\d)\s.*\bsnapshot\b/.exec(line))) current.snapshots.push({ id: m[1], day: m[2], time: m[3], size: sizeAtEnd(line) });
  }
  return targets;
}

function sizeAtEnd(line) {
  const m = /([\d.]+) ([KMGT]?i?B)\s*$/.exec(line);
  return m ? toBytes(m[1], m[2]) : null;
}

// Drop the long file lists and progress counters: what is left is what a person needs to diagnose a failure.
export function tidyLog(text, max = 150) {
  return text.split('\n').filter((line) => line.trim() && !/^\s{20,}\//.test(line) && !/^\[\d+:\d+\]\s+[\d.]+%/.test(line) && !/^-{20,}$/.test(line)).slice(-max).join('\n');
}

export function createBackupMonitor({ dir = '', historyFile = '', maxAgeHours = 26, intervalMs = 60_000, readTimeoutMs = 10_000, now = () => Date.now() } = {}) {
  const enabled = Boolean(dir);
  const maxAge = (Number(maxAgeHours) > 0 ? Number(maxAgeHours) : 26) * HOUR;
  let data = { version: 1, since: null, runs: [], last: null };
  let loaded = false;
  let timer = null;
  let pending = null;
  let failures = 0;
  let error = null;
  let running = false;
  let checkedAt = null;

  async function load() {
    if (loaded) return;
    loaded = true;
    if (!historyFile) return;
    try {
      const parsed = JSON.parse(await fs.readFile(historyFile, 'utf8'));
      if (parsed?.version === 1 && Array.isArray(parsed.runs)) data = { ...data, ...parsed };
    } catch { /* first start */ }
  }

  async function save() {
    if (!historyFile) return;
    const tmp = `${historyFile}.${process.pid}.tmp`;
    await fs.mkdir(path.dirname(historyFile), { recursive: true });
    await fs.writeFile(tmp, JSON.stringify(data));
    await fs.rename(tmp, historyFile);
  }

  async function read() {
    const file = (name) => path.join(dir, name);
    const status = JSON.parse(await fs.readFile(file('status.json'), 'utf8'));
    if (!Number.isFinite(Date.parse(status.time))) throw new Error('status.json has no valid time');
    const logStat = await fs.stat(file('last-run.log')).catch(() => null);
    // The job truncates its log when it starts and rewrites status.json when it ends.
    running = Boolean(logStat && logStat.mtimeMs > Date.parse(status.time) + 5000 && now() - logStat.mtimeMs < RUNNING_MAX);
    if (data.last?.time === status.time) return;
    const report = parseReport(await fs.readFile(file('last-run.md'), 'utf8').catch(() => ''));
    const sameRun = report.time && Math.abs(Date.parse(report.time) - Date.parse(status.time)) < 60_000;
    const log = logStat && !running ? parseLog(await fs.readFile(file('last-run.log'), 'utf8').catch(() => '')) : {};
    await ingest(status, sameRun ? report : { items: [] }, log);
  }

  async function ingest(status, report, targets) {
    const items = report.items.map((item) => {
      const { snapshots, ...detail } = targets[item.name] || {};
      return { ...item, ...detail, kept: snapshots?.length || null };
    });
    const ok = status.ok === true && !items.some((item) => item.level === 'down');
    data.last = { time: status.time, ok, seconds: Number(status.seconds) || null, items };
    data.since ||= dayOf(status.time);
    data.runs = data.runs.filter((run) => run.time !== status.time);
    data.runs.push({ time: status.time, ok, problems: items.filter((item) => item.level !== 'up').map((item) => `${item.name}: ${item.result}`), size: Math.max(0, ...items.map((item) => (item.snapshot && item.size) || 0)) || null });
    // Days nobody was watching: a snapshot in every repository proves the backup of that day.
    const names = Object.keys(targets).filter((name) => targets[name].snapshots.length);
    for (const day of new Set(names.flatMap((name) => targets[name].snapshots.map((s) => s.day)))) {
      if (data.runs.some((run) => dayOf(run.time) === day)) continue;
      const found = names.map((name) => targets[name].snapshots.findLast((s) => s.day === day));
      const missing = names.filter((_, i) => !found[i]);
      const first = found.find(Boolean);
      data.runs.push({ time: `${day}T${first.time}`, ok: !missing.length, fromSnapshots: true, problems: missing.map((name) => `${name}: no snapshot`), size: first.size });
    }
    data.runs.sort((a, b) => (a.time < b.time ? -1 : 1));
    data.runs = data.runs.slice(-KEEP_RUNS);
    await save().catch((e) => console.warn(`Backup history not saved: ${e.message}`));
  }

  // One read at a time, and never wait on it forever: a dead NFS server blocks file calls, and piling them up would
  // use every I/O thread of the process.
  async function refresh() {
    if (!enabled) return;
    await load();
    pending ||= read().then(() => { failures = 0; error = null; }, (e) => {
      failures += 1;
      error = e.code === 'ENOENT' ? 'No backup report in the report folder' : e instanceof SyntaxError ? 'The backup report is not readable' : e.code ? `Report folder not readable (${e.code})` : e.message;
    }).finally(() => { pending = null; checkedAt = now(); });
    let timeout;
    const slow = new Promise((resolve) => { timeout = setTimeout(() => resolve('slow'), readTimeoutMs); });
    if (await Promise.race([pending, slow]) === 'slow') { failures += 1; error = 'Report folder does not answer (is the NAS up?)'; }
    clearTimeout(timeout);
  }

  function calendar(days = 14) {
    const byDay = new Map(data.runs.map((run) => [dayOf(run.time), run])); // the last run of a day wins
    const today = localDay(now());
    return Array.from({ length: days }, (_, i) => {
      const day = shiftDay(today, i - days + 1);
      const run = byDay.get(day);
      if (run) return { day, state: run.ok ? 'ok' : 'failed', time: run.time, problems: run.problems, size: run.size, fromSnapshots: Boolean(run.fromSnapshots) };
      if (day === today) return { day, state: state() === 'late' ? 'missing' : 'pending' };
      return { day, state: data.since && day > data.since ? 'missing' : 'none' };
    });
  }

  function state() {
    const { last } = data;
    if (!last) return 'unknown';
    if (!last.ok) return 'failed';
    if (now() - Date.parse(last.time) > maxAge) return running ? 'ok' : 'late';
    return 'ok';
  }

  function snapshot() {
    if (!enabled) return { enabled: false };
    const current = state();
    const problem = failures >= 2 || (!data.last && failures) ? error : null; // one bad read may just be a report being written
    return {
      enabled,
      state: current,
      level: current === 'failed' || current === 'late' ? 'down' : problem || current === 'unknown' ? 'warn' : data.last.items.some((item) => item.level === 'warn') ? 'warn' : 'up',
      running,
      error: problem,
      checkedAt,
      deadline: data.last ? new Date(Date.parse(data.last.time) + maxAge).toISOString() : null,
      last: data.last,
      days: calendar(),
    };
  }

  async function log() {
    if (!enabled) return '';
    let timeout;
    const slow = new Promise((_, reject) => { timeout = setTimeout(() => reject(new Error('Report folder does not answer')), readTimeoutMs); });
    try { return tidyLog(await Promise.race([fs.readFile(path.join(dir, 'last-run.log'), 'utf8'), slow])); } finally { clearTimeout(timeout); }
  }

  function start() {
    if (!enabled || timer) return;
    refresh().catch(() => {});
    timer = setInterval(() => refresh().catch(() => {}), intervalMs);
    timer.unref?.();
  }

  return { enabled, start, refresh, snapshot, log };
}
