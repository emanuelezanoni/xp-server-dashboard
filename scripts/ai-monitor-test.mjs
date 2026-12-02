// AI monitor: history recording, event detection (thresholds, resets, pace, bonus resets, sign-in, outages),
// persistence across restarts and the background tick.
import assert from 'node:assert/strict';
import { mkdtemp, readFile, stat, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createAiMonitor, seriesKey } from '../src/ai-monitor.js';

const dir = await mkdtemp(path.join(tmpdir(), 'xp-ai-monitor-'));
const file = path.join(dir, 'codexbar', 'monitor.json');
let clock = Date.parse('2030-01-01T10:00:00Z');
const now = () => clock;
const iso = (offsetMin) => new Date(clock + offsetMin * 60000).toISOString();

const listeners = [];
let snapshots = 0;
const fakeBar = { enabled: true, available: true, current: { updatedAt: null, enabledCount: 1 }, onUpdate: (fn) => listeners.push(fn), snapshot: async () => { snapshots += 1; return {}; } };

function usage({ session = 10, weekly = 20, sessionReset = iso(120), pace = null, error = null, status = 'none', credits = null, creditExpiry = null }) {
  return {
    providers: [{
      provider: 'claude', name: 'Claude', account: 'Personal', loginAccountId: 'acc-1', email: 'me@example.com', error, manageUrl: 'https://claude.ai/settings/usage',
      status: { indicator: status, description: status === 'none' ? 'All good' : 'Partial outage', url: 'https://status.claude.com' },
      resetCredits: credits == null ? null : { available: credits, nextExpiresAt: creditExpiry },
      windows: error ? [] : [
        { id: 'primary', slot: 'primary', usedPercent: session, windowMinutes: 300, resetsAt: sessionReset, pace },
        { id: 'secondary', slot: 'secondary', usedPercent: weekly, windowMinutes: 10080, resetsAt: iso(3 * 1440) },
        { id: 'primary-synth', slot: 'tertiary', usedPercent: 0, windowMinutes: 300, synthetic: true },
      ],
    }],
  };
}

const monitor = createAiMonitor({ codexbar: fakeBar, file, now, intervalMs: 60_000 });
await monitor.start();
assert.equal(listeners.length, 1, 'monitor subscribes to CodexBar updates');

// First reading: baseline only, even though usage is already high.
listeners[0](usage({ session: 80 }));
assert.equal(monitor.events().events.length, 0, 'first reading never notifies');
const kinds = () => monitor.events().events.map((event) => `${event.kind}:${event.threshold ?? ''}`);

// 80 → 92: crosses 90 (75 was already passed at baseline).
clock += 5 * 60000;
listeners[0](usage({ session: 92 }));
assert.deepEqual(kinds(), ['limit:90']);
assert.equal(monitor.events().events[0].level, 'warning');
assert.match(monitor.events().events[0].title, /Claude · Personal · Session: 90% used/);

// Same level again: quiet. Then 100: "limit reached", error level.
clock += 5 * 60000;
listeners[0](usage({ session: 95 }));
clock += 5 * 60000;
listeners[0](usage({ session: 100 }));
assert.deepEqual(kinds(), ['limit:90', 'limit:100']);
assert.equal(monitor.events().events.at(-1).level, 'error');

// Reset: usage drops → reset event, thresholds re-armed, marker in history.
clock += 60 * 60000;
listeners[0](usage({ session: 2, sessionReset: iso(300) }));
assert.deepEqual(kinds(), ['limit:90', 'limit:100', 'reset:']);
const key = seriesKey({ loginAccountId: 'acc-1' }, { id: 'primary' });
assert.equal(monitor.history({ hours: 24 }).series.find((s) => s.key === key).resets.length, 1);
clock += 5 * 60000;
listeners[0](usage({ session: 55, sessionReset: iso(295) }));
assert.deepEqual(kinds().slice(-1), ['limit:50'], 'thresholds fire again after a reset');

// Pace: running out before the reset → one warning per window period.
const pace = { willLastToReset: false, etaSeconds: 3600, deltaPercent: 30, expectedUsedPercent: 25 };
clock += 5 * 60000;
listeners[0](usage({ session: 60, sessionReset: iso(290), pace }));
clock += 5 * 60000;
listeners[0](usage({ session: 62, sessionReset: iso(290), pace }));
assert.equal(kinds().filter((k) => k === 'pace:').length, 1, 'pace warning fires once per period');
assert.match(monitor.events().events.find((e) => e.kind === 'pace').body, /runs out in 1 h/);

// Bonus resets: a new one appears, later it is about to expire.
clock += 5 * 60000;
listeners[0](usage({ session: 62, sessionReset: iso(285), credits: 0 }));
clock += 5 * 60000;
listeners[0](usage({ session: 62, sessionReset: iso(280), credits: 1, creditExpiry: iso(3 * 1440) }));
assert.equal(monitor.events().events.at(-1).kind, 'credit');
assert.match(monitor.events().events.at(-1).title, /bonus reset available/);
clock += 5 * 60000;
listeners[0](usage({ session: 62, sessionReset: iso(275), credits: 1, creditExpiry: iso(600) }));
listeners[0](usage({ session: 62, sessionReset: iso(275), credits: 1, creditExpiry: iso(600) }));
assert.equal(monitor.events().events.filter((e) => /expires soon/.test(e.title)).length, 1, 'expiry warning once');

// Sign-in trouble and recovery; provider outage and recovery.
clock += 5 * 60000;
listeners[0](usage({ error: 'Unauthorized' }));
assert.equal(monitor.events().events.at(-1).kind, 'auth');
assert.equal(monitor.events().events.at(-1).level, 'error');
clock += 5 * 60000;
listeners[0](usage({ session: 62, sessionReset: iso(265), status: 'major' }));
const lastTwo = monitor.events().events.slice(-2).map((e) => `${e.kind}:${e.level}`);
assert.deepEqual(lastTwo, ['auth:info', 'status:warning']);

// Cursor API: only newer events, bounded.
const head = monitor.events().lastEventId;
assert.equal(monitor.events({ after: head }).events.length, 0);
assert.equal(monitor.events({ after: head - 2 }).events.length, 2);

// History: synthetic windows are not recorded; flat readings do not pile up points.
const hist = monitor.history({ hours: 24 });
assert.ok(hist.series.every((s) => s.window !== 'primary-synth'));
const weekly = hist.series.find((s) => s.window === 'secondary');
assert.ok(weekly.points.length <= 2, `flat line kept compact (${weekly.points.length} points)`);
assert.equal(weekly.title, 'Weekly');

// Persistence: saved privately, reloaded by a new process, no replayed baseline.
await monitor.stop();
assert.equal((await stat(file)).mode & 0o777, 0o600, 'monitor file is private');
const saved = JSON.parse(await readFile(file, 'utf8'));
assert.ok(!JSON.stringify(saved).includes('me@example.com'), 'history stores labels, not emails');
const again = createAiMonitor({ codexbar: { ...fakeBar, onUpdate: (fn) => listeners.push(fn) }, file, now, intervalMs: 60_000 });
await again.start();
assert.equal(again.lastEventId, head);
clock += 5 * 60000;
listeners.at(-1)(usage({ session: 95, sessionReset: iso(260) }));
assert.ok(again.events({ after: head }).events.some((e) => e.kind === 'limit' && e.threshold === 90), 'transitions across a restart still count');
await again.stop();

// Background tick asks CodexBar for a (cached) snapshot only when something is connected.
const quiet = { ...fakeBar, current: { updatedAt: 'x', enabledCount: 0 }, snapshot: async () => { snapshots += 100; } };
const idle = createAiMonitor({ codexbar: quiet, file: '', now, intervalMs: 20 });
await idle.start();
await new Promise((resolve) => setTimeout(resolve, 80));
await idle.stop();
assert.ok(snapshots < 100, 'no fetches when nothing is connected');

await rm(dir, { recursive: true, force: true });
console.log('ai-monitor-test ok');
