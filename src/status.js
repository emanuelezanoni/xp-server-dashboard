// Background reachability probes for configured services. Probes only ever target URLs from the catalog.
export function createStatusMonitor(configStore, { intervalMs = 30000, timeoutMs = 3000, enabled = true } = {}) {
  const results = new Map();
  let timer = null;
  let running = false;

  async function probe(service) {
    const started = Date.now();
    const target = service.url + (service.statusPath || '');
    try {
      const response = await fetch(target, { method: 'GET', redirect: 'manual', signal: AbortSignal.timeout(timeoutMs) });
      response.body?.cancel().catch(() => {});
      // Any HTTP answer below 500 means something is listening (401/403 on a protected UI is still "up").
      return { state: response.status < 500 ? 'up' : 'down', ms: Date.now() - started, checkedAt: Date.now() };
    } catch {
      return { state: 'down', ms: Date.now() - started, checkedAt: Date.now() };
    }
  }

  async function refresh() {
    if (running) return;
    running = true;
    try {
      const { services } = configStore.get();
      const entries = await Promise.all(services.map(async (service) => [service.id, await probe(service)]));
      results.clear();
      for (const [id, result] of entries) results.set(id, result);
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
    return { enabled, status: out };
  }

  return { start, refresh, snapshot, probe };
}
