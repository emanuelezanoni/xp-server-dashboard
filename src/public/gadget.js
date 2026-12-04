// Stand-alone AI usage gadget (/gadget): the desktop gadget in its own small window, installable as an app.
// Same data and notifications as the dashboard; nothing else.
const core = await import(`./ai-core.js${new URL(import.meta.url).search}`);

const body = document.getElementById('gdBody');
const foot = document.getElementById('gdFoot');
const bell = document.getElementById('gdNotify');
let usage = null;

async function fetchJson(url) {
  const response = await fetch(url, { headers: { Accept: 'application/json' } });
  const data = response.headers.get('content-type')?.includes('json') ? await response.json() : null;
  if (!response.ok) throw new Error(data?.error || `HTTP ${response.status}`);
  return data;
}

function render() {
  body.innerHTML = core.gadgetBody(usage, core.aiPrefs());
  const pick = core.tightest(usage);
  foot.textContent = usage?.updatedAt ? `Updated ${new Date(usage.updatedAt).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })}${pick?.window.pace?.willLastToReset === false ? ' · ⚠️ running out early' : ''}` : '';
  document.title = pick ? `${Math.round(pick.window.usedPercent)}% · AI Usage` : 'AI Usage';
  const prefs = core.aiPrefs();
  const on = prefs.notify && 'Notification' in window && Notification.permission === 'granted';
  bell.classList.toggle('off', !on);
  bell.title = on ? 'Notifications on (click to turn off)' : 'Turn on notifications';
  bell.ariaLabel = bell.title;
}

async function load() {
  try {
    usage = await fetchJson('/api/admin/ai/usage');
    render();
    feed.poll(usage.lastEventId);
    if (usage.refreshing) setTimeout(load, 4000);
  } catch (error) {
    body.innerHTML = `<div class="gd-empty">⚠️ ${core.escapeHtml(error.message)}</div>`;
  }
}

const feed = core.createEventFeed({
  fetchJson,
  onEvents(_fresh, unseen) {
    const prefs = core.aiPrefs();
    if (!prefs.notify) return;
    const wanted = unseen.filter((event) => core.wantsEvent(event, prefs));
    for (const event of wanted.slice(-3)) core.showSystemNotification(event);
  },
});

bell.addEventListener('click', async () => {
  const prefs = core.aiPrefs();
  if (prefs.notify) { core.saveAiPrefs({ ...prefs, notify: false }); render(); return; }
  if (!('Notification' in window)) { foot.textContent = 'This browser cannot show notifications.'; return; }
  await core.registerWorker();
  const permission = Notification.permission === 'default' ? await Notification.requestPermission() : Notification.permission;
  core.saveAiPrefs({ ...prefs, notify: permission === 'granted' });
  if (permission !== 'granted') foot.textContent = 'Notifications are blocked for this site in the browser settings.';
  render();
});
document.getElementById('gdOpen').addEventListener('click', () => window.open('/?open=ai', 'xp-dashboard'));
body.addEventListener('click', () => window.open('/?open=ai', 'xp-dashboard'));

if (core.aiPrefs().notify) core.registerWorker();
await load();
feed.start(60_000);
setInterval(() => { if (!document.hidden) load(); }, 60_000);
setInterval(render, 30_000);
document.addEventListener('visibilitychange', () => { if (!document.hidden) load(); });
// Keep storage-backed preferences in sync with the dashboard tab (bars/remaining, reset style).
window.addEventListener('storage', (event) => { if (event.key === core.PREFS_KEY) render(); });
