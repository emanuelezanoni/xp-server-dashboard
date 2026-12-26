import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm, utimes, readFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createBackupMonitor, parseLog, parseReport, tidyLog } from '../src/backup.js';

const HOUR = 3600_000;
const LOG = `[03:32:45] dump photos ok (99M)
[03:32:48] nas-a: backup
Files:         826 new,  2130 changed, 32901 unmodified
Added to the repository: 743.294 MiB (156.683 MiB stored)
processed 35857 files, 166.246 GiB in 0:08
snapshot bcee749b saved
keep 3 snapshots:
aaaaaaa1  2026-12-23 03:33:28  box  daily  daily snapshot           /etc        145.900 GiB
                                                                    /opt
aaaaaaa2  2026-12-25 03:39:48  box  daily  daily snapshot           /etc        159.468 GiB
bcee749b  2026-12-26 03:32:48  box  daily  daily snapshot           /etc        166.246 GiB
remove 1 snapshots:
a54d4b17  2026-12-19 03:35:14  box  daily  /etc        119.664 GiB
[0:00] 100.00%  1 / 1 files deleted
remaining:        149603 blobs / 15.362 GiB
[03:33:30] nas-b: backup
snapshot aaaff315 saved
bbbbbbb1  2026-12-25 03:40:31  box  daily  daily snapshot           /etc        159.468 GiB
aaaff315  2026-12-26 03:33:30  box  daily  daily snapshot           /etc        166.247 GiB
`;
const report = (time, b = 'ok') => `# backup ${time}\nduration: 106s\n- dump-photos: ok\n- nas-a: ok\n- nas-b: ${b}\n\n## tail\n- fake: FAILED\n`;

const parsed = parseLog(LOG);
assert.equal(parsed['nas-a'].snapshot, 'bcee749b');
assert.equal(parsed['nas-a'].stored, Math.round(156.683 * 1024 ** 2));
assert.equal(parsed['nas-a'].repoSize, Math.round(15.362 * 1024 ** 3));
assert.deepEqual(parsed['nas-a'].snapshots.map((s) => s.day), ['2026-12-23', '2026-12-25', '2026-12-26'], 'removed snapshots are not listed');
assert.equal(parsed['dump-photos'].size, 99 * 1024 ** 2);
assert.deepEqual(parseReport(report('2026-12-26T03:34:10+01:00', 'FAILED (backup)')).items.map((i) => [i.name, i.level]), [['dump-photos', 'up'], ['nas-a', 'up'], ['nas-b', 'down']], 'the log tail is not read as steps');
assert.ok(!tidyLog(LOG).includes('/opt') && !tidyLog(LOG).includes('100.00%') && tidyLog(LOG).includes('snapshot bcee749b saved'));

assert.deepEqual(createBackupMonitor({}).snapshot(), { enabled: false });

const dir = await mkdtemp(path.join(tmpdir(), 'xp-backup-'));
try {
  const historyFile = path.join(dir, 'history.json');
  let clock = Date.parse('2026-12-26T09:00:00+01:00');
  const make = () => createBackupMonitor({ dir, historyFile, now: () => clock, readTimeoutMs: 300 });
  const write = async (time, { ok = true, b = 'ok', log = LOG, logTime = time } = {}) => {
    await writeFile(path.join(dir, 'last-run.log'), log);
    await utimes(path.join(dir, 'last-run.log'), new Date(logTime), new Date(logTime));
    await writeFile(path.join(dir, 'last-run.md'), report(time, b));
    await writeFile(path.join(dir, 'status.json'), JSON.stringify({ time, ok, seconds: 106 }));
  };
  const dayState = (snap, day) => snap.days.find((d) => d.day === day)?.state;

  let monitor = make();
  await monitor.refresh();
  assert.equal(monitor.snapshot().state, 'unknown');
  assert.match(monitor.snapshot().error, /No backup report/);

  // Good run: past days come from the snapshots, a day with one copy missing is a failure.
  await write('2026-12-26T03:34:10+01:00');
  await monitor.refresh();
  let snap = monitor.snapshot();
  assert.deepEqual([snap.state, snap.level, snap.error], ['ok', 'up', null]);
  assert.equal(snap.days.length, 14);
  assert.equal(snap.last.items.find((i) => i.name === 'nas-a').kept, 3);
  assert.equal(dayState(snap, '2026-12-25'), 'ok');
  assert.equal(dayState(snap, '2026-12-24'), 'none', 'before tracking started a gap proves nothing');
  assert.equal(dayState(snap, '2026-12-23'), 'failed');

  // The next run is under way: old result stays, no false alarm even past the deadline.
  await utimes(path.join(dir, 'last-run.log'), new Date('2026-12-27T05:30:00+01:00'), new Date('2026-12-27T05:30:00+01:00'));
  clock = Date.parse('2026-12-27T06:00:00+01:00');
  await monitor.refresh();
  assert.deepEqual([monitor.snapshot().state, monitor.snapshot().running], ['ok', true]);

  // It never finishes: late, although the last report still says ok.
  clock += 4 * HOUR;
  await monitor.refresh();
  snap = monitor.snapshot();
  assert.deepEqual([snap.state, snap.level, snap.running], ['late', 'down', false]);

  // A failed copy.
  await write('2026-12-28T03:34:10+01:00', { ok: false, b: 'FAILED (target missing)' });
  clock = Date.parse('2026-12-28T09:00:00+01:00');
  await monitor.refresh();
  snap = monitor.snapshot();
  assert.deepEqual([snap.state, snap.level], ['failed', 'down']);
  assert.deepEqual(snap.last.items.filter((i) => i.level === 'down').map((i) => i.name), ['nas-b']);
  assert.equal(dayState(snap, '2026-12-27'), 'missing');
  assert.equal(dayState(snap, '2026-12-28'), 'failed');

  // Restart with the folder gone: the stored result keeps ageing into an alarm.
  assert.equal(JSON.parse(await readFile(historyFile, 'utf8')).last.time, '2026-12-28T03:34:10+01:00');
  await write('2026-12-29T03:34:10+01:00');
  clock = Date.parse('2026-12-29T09:00:00+01:00');
  await monitor.refresh();
  assert.equal(monitor.snapshot().level, 'up');
  await rm(path.join(dir, 'status.json'));
  monitor = make();
  await monitor.refresh();
  assert.equal(monitor.snapshot().level, 'up', 'one bad read is not a problem yet');
  await monitor.refresh();
  assert.equal(monitor.snapshot().level, 'warn');
  clock += 26 * HOUR;
  assert.equal(monitor.snapshot().state, 'late');

  // A folder that never answers (dead NFS server) must not hang the caller. A FIFO without writer behaves the same.
  execFileSync('mkfifo', [path.join(dir, 'status.json')]);
  const started = Date.now();
  await monitor.refresh();
  await monitor.refresh();
  assert.ok(Date.now() - started < 2000);
  assert.match(monitor.snapshot().error, /does not answer/);
  await writeFile(path.join(dir, 'status.json'), '{}'); // unblock the reader
} finally {
  await rm(dir, { recursive: true, force: true });
}

console.log('backup-test ok');
