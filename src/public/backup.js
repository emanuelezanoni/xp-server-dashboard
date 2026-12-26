// Backup window, tray icon, warning bar and alerts. Data: GET /api/backup (src/backup.js on the server).
export function setupBackup(ctx, core) {
  const { $, api, timeAgo, bytes, escapeHtml, state, prefs, savePrefs, openWindow, isOpen, balloon, clippySay } = ctx;
  const SEEN_KEY = 'xp-dashboard:backup-alert';
  const view = $('#backupView');
  const bar = $('#backupBar');
  const tray = $('#trayBackup');
  const summary = $('#backupSummary');
  const log = $('#backupLog');
  const notify = $('#backupNotify');
  let data = null;
  let announced = null;
  let started = false;

  const when = (iso, options = { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) => new Intl.DateTimeFormat(undefined, options).format(new Date(iso));
  const took = (s) => (s < 60 ? `${s} s` : `${Math.floor(s / 60)} min${s % 60 ? ` ${s % 60} s` : ''}`);
  const title = (name) => name.replace(/[-_]+/g, ' ').replace(/^./, (c) => c.toUpperCase());
  const itemName = (name) => (name.startsWith('dump-') ? `Database: ${title(name.slice(5))}` : `Copy: ${name}`);
  const itemIcon = (name) => (name.startsWith('dump-') ? '🗄️' : '💽');
  const broken = () => (data.last?.items || []).filter((item) => item.level === 'down');

  // One sentence each, used by the window, the warning bar and the notification.
  function describe() {
    const { last } = data;
    if (data.state === 'failed') {
      const names = broken().map((item) => itemName(item.name));
      return { head: 'The last backup failed', text: `${names.length ? `${names.join(', ')} did not complete` : 'The job reported an error'} (${when(last.time)}).` };
    }
    if (data.state === 'late') return { head: 'The daily backup did not run', text: `The last one is from ${when(last.time)}, ${timeAgo(Date.parse(last.time))}.${data.error ? ` ${data.error}.` : ''}` };
    if (data.error) return { head: 'Backup status not available', text: `${data.error}.${last ? ` Last known backup: ${when(last.time)}.` : ''}` };
    if (data.state === 'unknown') return { head: 'No backup seen yet', text: 'Waiting for the first report.' };
    if (data.level === 'warn') return { head: 'The last backup finished with warnings', text: `${when(last.time)}. See the table below.` };
    return { head: 'The last backup is fine', text: `${when(last.time)}${last.seconds ? `, took ${took(last.seconds)}` : ''}.` };
  }

  const DAY_TEXT = { ok: 'backup ok', failed: 'backup failed', missing: 'no backup', pending: 'not run yet', none: 'no data' };

  function render() {
    if (!data?.enabled) return;
    const { head, text } = describe();
    tray.dataset.level = data.level;
    tray.title = `${head}\n${text}`;
    summary.hidden = false;
    summary.textContent = `💽 Backup: ${data.running ? 'running now' : data.state === 'ok' && !data.error ? `ok, ${timeAgo(Date.parse(data.last.time))}` : head.toLowerCase()}`;
    bar.hidden = data.level !== 'down';
    bar.innerHTML = `<b>⚠️ ${escapeHtml(head)}.</b> ${escapeHtml(text)} <u>Details</u>`;
    if (isOpen('backup')) renderWindow(head, text);
  }

  function renderWindow(head, text) {
    const { last } = data;
    const icon = { up: '✅', warn: '⚠️', down: '❌' }[data.level];
    const next = data.running ? 'A backup is running right now.' : data.state === 'ok' && data.deadline ? `If no new backup arrives by ${when(data.deadline)}, this turns red.` : '';
    const days = data.days.map((day) => {
      const date = new Date(`${day.day}T12:00:00`);
      const tip = [
        `${when(date, { weekday: 'long', day: 'numeric', month: 'long' })}: ${DAY_TEXT[day.state]}`,
        ...(day.problems || []),
        day.size ? `${bytes(day.size)} covered` : '',
        day.fromSnapshots ? 'from the snapshots in the repository' : '',
      ].filter(Boolean).join('\n');
      return `<li class="${day.state}" title="${escapeHtml(tip)}"><small>${escapeHtml(when(date, { weekday: 'narrow' }))}</small><i aria-label="${escapeHtml(tip)}">${{ ok: '✓', failed: '✕', missing: '!' }[day.state] || ''}</i><small>${date.getDate()}</small></li>`;
    }).join('');
    const rows = (last?.items || []).map((item) => `<tr data-level="${item.level}">
      <td><i class="dot ${item.level}"></i></td>
      <td>${itemIcon(item.name)} <strong>${escapeHtml(itemName(item.name))}</strong></td>
      <td class="backup-result">${escapeHtml(item.level === 'up' ? 'OK' : item.result)}</td>
      <td>${item.size ? bytes(item.size) : '—'}</td>
      <td>${item.stored != null ? `+${bytes(item.stored) || '0 B'}` : '—'}</td>
      <td>${item.repoSize ? bytes(item.repoSize) : '—'}</td>
      <td>${item.kept || '—'}</td>
    </tr>`).join('');
    view.innerHTML = `
      <div class="backup-head" data-level="${data.level}"><span>${icon}</span><div><h2>${escapeHtml(head)}</h2><p>${escapeHtml(text)}</p>${next ? `<p class="tp-muted">${escapeHtml(next)}</p>` : ''}</div></div>
      <h3>Last 14 days</h3>
      <ol class="backup-days">${days}</ol>
      ${rows ? `<h3>Last run, step by step</h3>
      <div class="backup-table"><table class="docker-table">
        <thead><tr><th></th><th>Step</th><th>Result</th><th title="How much data this step covers">Covers</th><th title="New data written in this run, after deduplication and compression">New</th><th title="Space used by the whole backup on that disk">On disk</th><th title="How many past backups you can go back to">Versions</th></tr></thead>
        <tbody>${rows}</tbody>
      </table></div>` : ''}`;
    $('#backupStatus').textContent = data.checkedAt ? `Checked ${timeAgo(data.checkedAt)}` : '';
  }

  // One alert per problem: balloon in every open page, system notification only once per browser.
  function announce() {
    const key = data.level === 'down' ? `${data.state}:${data.last?.time}` : null;
    if (key === announced) return;
    const recovered = announced && !key && data.level === 'up';
    announced = key;
    if (recovered) { balloon('Backup is back to normal', describe().text, 'up'); return; }
    if (!key) return;
    const { head, text } = describe();
    balloon(head, text, 'down');
    clippySay(`${head}. It looks like you were hoping never to read this.`, [['Show backup', 'open-backup']]);
    if (localStorage.getItem(SEEN_KEY) === key) return;
    localStorage.setItem(SEEN_KEY, key);
    if (prefs.backupNotify) core.showSystemNotification({ id: `backup-${key}`, title: head, body: text, level: 'error', link: '/?open=backup' });
  }

  async function load(fresh = false) {
    if (!state.backupEnabled) return;
    try {
      data = await api(`/api/backup${fresh ? '?fresh=1' : ''}`);
      render();
      if (data.checkedAt) announce();
    } catch { /* keep the last known state; the dashboard itself is unreachable */ }
  }

  async function loadLog() {
    const out = $('#backupLogText');
    if (!state.writesEnabled) { out.textContent = 'Sign in to read the log.'; return; }
    try { out.textContent = (await api('/api/admin/backup/log')).log || 'The log is empty.'; } catch (error) { out.textContent = error.message; }
    out.scrollTop = out.scrollHeight;
  }

  async function open() {
    if (!state.backupEnabled) return;
    openWindow('backup');
    render();
    await load(true);
    if (log.open) loadLog();
  }

  log.addEventListener('toggle', () => { if (log.open) loadLog(); });
  $('#backupRefresh').addEventListener('click', async () => { await load(true); if (log.open) loadLog(); });
  notify.checked = Boolean(prefs.backupNotify);
  notify.addEventListener('change', async () => {
    let on = notify.checked;
    let message = '';
    if (on) {
      if (!('Notification' in window) || !window.isSecureContext) { on = false; message = 'Notifications need the dashboard on https'; }
      else {
        await core.registerWorker();
        if (await Notification.requestPermission() !== 'granted') { on = false; message = 'Notifications are blocked by the browser'; }
      }
    }
    notify.checked = on;
    prefs.backupNotify = on;
    savePrefs();
    if (message) $('#backupStatus').textContent = message;
  });
  navigator.serviceWorker?.addEventListener?.('message', (event) => { if (event.data?.type === 'open-backup') open(); });

  function start() {
    if (!state.backupEnabled || started) return;
    started = true;
    if (prefs.backupNotify && 'Notification' in window && Notification.permission === 'granted') core.registerWorker();
    load();
    setTimeout(load, 3000); // the server may still be doing its first read
    setInterval(load, 60_000);
    document.addEventListener('visibilitychange', () => { if (!document.hidden) load(); });
    if (new URLSearchParams(location.search).get('open') === 'backup') {
      window.history.replaceState(null, '', location.pathname);
      open();
    }
  }

  return { open, load, start };
}
