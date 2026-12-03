const TLS_ANSWERED = new Set([
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'SELF_SIGNED_CERT_IN_CHAIN',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
  'CERT_HAS_EXPIRED',
  'ERR_TLS_CERT_ALTNAME_INVALID',
]);

// Background reachability probes for configured services. Probes only ever target URLs from the catalog.
export function createStatusMonitor(configStore, { intervalMs = 30000, timeoutMs = 3000, enabled = true } = {}) {
  const results = new Map();
  let timer = null;
  let running = false;
  let lastRun = null;

  async function probe(service) {
    // Local services live on the viewer's device: only the browser can check them.
    if (service.local) return { state: 'local', checkedAt: Date.now() };
    // Bookmarks point at sites elsewhere on the internet: not this server's business to watch.
    if (service.bookmark) return { state: 'bookmark', checkedAt: Date.now() };
    const started = Date.now();
    const target = service.url + (service.statusPath || '');
    try {
      const response = await fetch(target, { method: 'GET', redirect: 'manual', signal: AbortSignal.timeout(timeoutMs) });
      response.body?.cancel().catch(() => {});
      // Any HTTP answer below 500 means something is listening (401/403 on a protected UI is still "up").
      return { state: response.status < 500 ? 'up' : 'down', code: response.status, ms: Date.now() - started, checkedAt: Date.now() };
    } catch (error) {
      // A TLS certificate complaint means a server answered the handshake: self-signed admin UIs (Portainer, Syncthing) are up.
      const code = error?.cause?.code || error?.code || '';
      const state = TLS_ANSWERED.has(code) ? 'up' : 'down';
      return { state, code: null, error: state === 'up' ? 'self-signed TLS' : (code || error?.name || 'unreachable'), ms: Date.now() - started, checkedAt: Date.now() };
    }
  }

  let again = false;
  async function refresh() {
    // A catalog edit during a run must not wait for the next interval: run once more afterwards.
    if (running) { again = true; return; }
    running = true;
    try {
      do {
        again = false;
        const { services } = configStore.get();
        const entries = await Promise.all(services.map(async (service) => [service.id, await probe(service)]));
        results.clear();
        for (const [id, result] of entries) results.set(id, result);
        lastRun = Date.now();
      } while (again);
    } finally {
      running = false;
    }
  }

  function start() {
    if (!enabled || timer) return;
    refresh();
    timer = setInterval(refresh, intervalMs);
    timer.unref();
  }

  function snapshot() {
    const out = {};
    for (const service of configStore.get().services) out[service.id] = results.get(service.id) || { state: 'unknown' };
    return { enabled, intervalMs, checkedAt: lastRun, status: out };
  }

  return { start, refresh, snapshot, probe };
}
