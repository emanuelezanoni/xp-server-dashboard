const iconMap = {
  crab: '🦞', folder: '📁', chart: '📊', document: '📄', window: '🪟', home: '🏠', media: '🎛️', terminal: '💾', lock: '🔐'
};

const state = { status: {}, services: [], activeCategory: 'All', admin: [], selectedId: null, writesEnabled: false, saving: false };

const $ = (selector) => document.querySelector(selector);
const titleEl = $('#title');
const subtitleEl = $('#subtitle');
const gridEl = $('#serviceGrid');
const categoriesEl = $('#categories');
const allButton = $('#allButton');
const clippy = $('#clippy');
const clippyText = $('#clippyText');
const clippyImage = $('#clippyImage');
const startAvatarEl = $('#startAvatar');
const startTitleEl = $('#startTitle');
const startHintEl = $('#startHint');
const startButtonLabelEl = $('#startButtonLabel');
const taskTitleEl = $('#taskTitle');
const clockEl = $('#clock');
const authStatusEl = $('#authStatus');
const writeStatusEl = $('#writeStatus');
const manager = $('#manager');
const serviceForm = $('#serviceForm');
const adminServiceList = $('#adminServiceList');
const formStatus = $('#formStatus');

function serviceHref(service) {
  return service.proxy ? service.path : `/go/${encodeURIComponent(service.id)}`;
}

function statusOf(id) {
  return state.status[id]?.state || 'unknown';
}

async function loadStatus() {
  try {
    const result = await api('/api/status');
    state.status = result.status || {};
    renderServices();
  } catch {
    // Status is decorative; keep the last known dots.
  }
}

function renderEmptyState(visible) {
  if (visible.length) return '';
  return '<div class="empty-state"><strong>No shortcuts here.</strong><span>Clippy ate the YAML, or this category is empty.</span></div>';
}

function renderServices() {
  const visible = state.activeCategory === 'All'
    ? state.services
    : state.services.filter((service) => service.category === state.activeCategory);

  gridEl.innerHTML = visible.map((service) => `
    <a class="shortcut" href="${escapeAttr(serviceHref(service))}" ${service.proxy ? '' : 'target="_blank" rel="noreferrer"'} style="--accent:${escapeAttr(service.accent || '#245edb')}">
      <span class="shortcut-icon">${iconMap[service.icon] || iconMap.window}</span>
      <span class="shortcut-name">${escapeHtml(service.name)}</span>
      <small>${escapeHtml(service.description || service.category || '')}</small>
      <em>${service.proxy ? 'proxied' : 'launcher'}</em>
      <i class="status-dot ${escapeAttr(statusOf(service.id))}" title="${escapeAttr(statusOf(service.id))}" aria-label="status: ${escapeAttr(statusOf(service.id))}"></i>
    </a>
  `).join('') || renderEmptyState(visible);
}

function renderCategories() {
  const categories = [...new Set(state.services.map((service) => service.category || 'Services'))].sort();
  categoriesEl.innerHTML = categories.map((category) => `
    <button class="xp-button" type="button" data-category="${escapeAttr(category)}">${escapeHtml(category)}</button>
  `).join('');

  categoriesEl.querySelectorAll('button').forEach((button) => {
    button.addEventListener('click', () => setCategory(button.dataset.category));
  });
}

function renderAdminList() {
  adminServiceList.innerHTML = state.admin.map((service) => `
    <button class="admin-service ${service.id === state.selectedId ? 'selected' : ''}" type="button" data-id="${escapeAttr(service.id)}">
      <span>${iconMap[service.icon] || iconMap.window}</span>
      <strong>${escapeHtml(service.name)}</strong>
      <small>${escapeHtml(service.id)} · ${service.proxy ? 'proxied' : 'launcher'}</small>
    </button>
  `).join('');
  adminServiceList.querySelectorAll('button').forEach((button) => button.addEventListener('click', () => selectService(button.dataset.id)));
}

function selectService(id) {
  state.selectedId = id;
  const service = state.admin.find((item) => item.id === id) || blankService();
  for (const [key, value] of Object.entries(service)) {
    const field = serviceForm.elements[key];
    if (!field) continue;
    if (field.type === 'checkbox') field.checked = Boolean(value);
    else field.value = value ?? '';
  }
  serviceForm.querySelectorAll('input, select, button').forEach((el) => { el.disabled = !state.writesEnabled || state.saving; });
  serviceForm.elements.id.disabled = !state.writesEnabled || state.saving || Boolean(id);
  $('#deleteService').disabled = !state.writesEnabled || state.saving || !id;
  $('#moveUp').disabled = !state.writesEnabled || state.saving || !id;
  $('#moveDown').disabled = !state.writesEnabled || state.saving || !id;
  renderAdminList();
  setFormStatus(state.writesEnabled ? '' : 'Read-only mode: set Basic auth to edit.');
}

function blankService() {
  return { id: '', name: '', description: '', url: '', icon: 'window', category: 'Services', proxy: false, path: '', statusPath: '', accent: '' };
}

function formService() {
  const data = Object.fromEntries(new FormData(serviceForm).entries());
  data.proxy = serviceForm.elements.proxy.checked;
  data.path = data.path || `/proxy/${data.id}/`;
  return data;
}

async function loadConfig() {
  const config = await api('/api/config');
  document.title = config.title;
  titleEl.textContent = config.title;
  subtitleEl.textContent = config.subtitle;
  authStatusEl.textContent = config.authEnabled
    ? 'Security boundary: Basic auth + private network'
    : 'Security boundary: localhost/Tailscale/private network only';
  authStatusEl.classList.toggle('auth-enabled', Boolean(config.authEnabled));
  state.writesEnabled = Boolean(config.writesEnabled);
  writeStatusEl.textContent = state.writesEnabled
    ? 'Live editing enabled. Saves create YAML backups.'
    : config.configWritable === false
      ? 'Live editing disabled: config file is not writable by the server.'
      : 'Live editing locked until Basic auth is configured.';
  state.services = config.services || [];
  const theme = config.theme || {};
  document.body.dataset.wallpaper = theme.wallpaper || 'bliss';
  clippy.hidden = theme.clippy === false;
  clippyImage.src = theme.clippyImage || '/assets/clippy.png';
  startAvatarEl.textContent = theme.startAvatar || '🦞';
  startTitleEl.textContent = theme.startTitle || 'Administrator';
  subtitleEl.textContent = theme.startSubtitle || config.subtitle;
  startHintEl.textContent = theme.startHint || 'Click a shortcut to open the service. Proxied apps stay under this dashboard URL when enabled.';
  startButtonLabelEl.textContent = theme.startButton || 'start';
  taskTitleEl.textContent = theme.taskTitle || config.title;
  renderCategories();
  renderServices();
}

async function openManager() {
  manager.hidden = false;
  try {
    // The admin API (which includes upstream URLs) is only reachable with auth; otherwise show the public catalog read-only.
    const config = state.writesEnabled ? await api('/api/admin/config') : { services: state.services, writesEnabled: false };
    state.admin = config.services || [];
    state.writesEnabled = Boolean(config.writesEnabled);
    $('#newService').disabled = !state.writesEnabled;
    selectService(state.admin[0]?.id || null);
    clippySay(state.writesEnabled ? 'Service Manager is armed. Tiny YAML backups will be made.' : 'Editing is locked. Configure Basic auth; chaos needs a doorman.');
  } catch (error) {
    setFormStatus(error.message, true);
  }
}

async function saveService(event) {
  event.preventDefault();
  if (!state.writesEnabled || state.saving) return;
  const data = formService();
  const exists = state.admin.some((item) => item.id === state.selectedId);
  const url = exists ? `/api/admin/services/${encodeURIComponent(state.selectedId)}` : '/api/admin/services';
  const method = exists ? 'PUT' : 'POST';
  await withBusy(async () => {
    const result = await api(url, { method, body: JSON.stringify(data) });
    await refreshAfterWrite(result.service?.id || data.id, 'Saved. Backup created.');
  });
}

async function deleteService() {
  if (state.saving || !state.selectedId || !confirm(`Delete ${state.selectedId}? A backup will be created first.`)) return;
  await withBusy(async () => {
    await api(`/api/admin/services/${encodeURIComponent(state.selectedId)}`, { method: 'DELETE' });
    await refreshAfterWrite(null, 'Deleted. Backup created.');
  });
}

async function moveSelected(direction) {
  if (state.saving) return;
  const index = state.admin.findIndex((item) => item.id === state.selectedId);
  const next = index + direction;
  if (index < 0 || next < 0 || next >= state.admin.length) return;
  const services = state.admin.slice();
  [services[index], services[next]] = [services[next], services[index]];
  await withBusy(async () => {
    await api('/api/admin/services/reorder', { method: 'POST', body: JSON.stringify({ ids: services.map((service) => service.id) }) });
    await refreshAfterWrite(state.selectedId, 'Reordered. Backup created.');
  });
}

async function refreshAfterWrite(selectedId, message) {
  await loadConfig();
  const adminConfig = await api('/api/admin/config');
  state.admin = adminConfig.services || [];
  selectService(selectedId || state.admin[0]?.id || null);
  setFormStatus(message);
}

async function api(url, options = {}) {
  const response = await fetch(url, { headers: { 'Content-Type': 'application/json', ...(options.headers || {}) }, ...options });
  const type = response.headers.get('content-type') || '';
  const body = type.includes('application/json') ? await response.json() : await response.text();
  if (!response.ok) throw new Error(typeof body === 'string' ? body : body.error || `HTTP ${response.status}`);
  return body;
}

function setCategory(category) {
  state.activeCategory = category;
  document.querySelectorAll('.xp-button').forEach((button) => button.classList.remove('active'));
  if (category === 'All') allButton.classList.add('active');
  const categoryButton = categoriesEl.querySelector(`[data-category="${CSS.escape(category)}"]`);
  if (categoryButton) categoryButton.classList.add('active');
  renderServices();
  clippySay(category === 'All' ? 'Everything is visible. Terrifying efficiency.' : `Showing ${category}. Very organized. Suspiciously so.`);
}

function clippySay(text) {
  clippyText.textContent = text;
  clippy.classList.add('wiggle');
  window.setTimeout(() => clippy.classList.remove('wiggle'), 700);
}

function setFormStatus(text, error = false) {
  formStatus.textContent = text;
  formStatus.classList.toggle('error', error);
}

async function withBusy(task) {
  state.saving = true;
  manager.classList.add('saving');
  setFormStatus('Writing YAML backup…');
  selectService(state.selectedId);
  try {
    return await task();
  } finally {
    const statusText = formStatus.textContent;
    const statusWasError = formStatus.classList.contains('error');
    state.saving = false;
    manager.classList.remove('saving');
    selectService(state.selectedId);
    setFormStatus(statusText, statusWasError);
  }
}

function escapeHtml(value) {
  return String(value).replace(/[&<>'"]/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', "'": '&#39;', '"': '&quot;' }[char]));
}

function escapeAttr(value) {
  return escapeHtml(value).replace(/`/g, '&#96;');
}

function tick() {
  clockEl.textContent = new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit' }).format(new Date());
}

allButton.addEventListener('click', () => setCategory('All'));
clippyImage.addEventListener('error', () => {
  if (clippyImage.dataset.fallbackApplied) return;
  clippyImage.dataset.fallbackApplied = 'true';
  clippyImage.src = '/assets/clippy.svg';
});
clippy.addEventListener('click', () => clippySay('Tip: Basic auth unlocks live edits. Tailscale is useful, not a personality.'));
$('#manageButton').addEventListener('click', openManager);
$('#closeManager').addEventListener('click', () => { manager.hidden = true; });
$('#newService').addEventListener('click', () => {
  selectService(null);
  serviceForm.elements.id.focus();
});
serviceForm.elements.id.addEventListener('input', () => {
  serviceForm.elements.id.value = serviceForm.elements.id.value.toLowerCase().replace(/[^a-z0-9-]/g, '-');
  if (state.selectedId || serviceForm.elements.path.value.trim()) return;
  const id = serviceForm.elements.id.value.trim();
  serviceForm.elements.path.placeholder = id ? `/proxy/${id}/` : '/proxy/metrics/';
});
document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && !manager.hidden) manager.hidden = true;
});
serviceForm.addEventListener('submit', (event) => saveService(event).catch((error) => setFormStatus(error.message, true)));
$('#deleteService').addEventListener('click', () => deleteService().catch((error) => setFormStatus(error.message, true)));
$('#moveUp').addEventListener('click', () => moveSelected(-1).catch((error) => setFormStatus(error.message, true)));
$('#moveDown').addEventListener('click', () => moveSelected(1).catch((error) => setFormStatus(error.message, true)));

tick();
setInterval(tick, 15000);
await loadConfig();
loadStatus();
setInterval(loadStatus, 30000);
