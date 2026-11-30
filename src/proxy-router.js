import { createProxyMiddleware } from 'http-proxy-middleware';
import { trustProxySetting } from './auth.js';

export function findProxiedService(services, requestPath) {
  let best = null;
  for (const service of services) {
    if (!service.proxy) continue;
    const bare = service.path.slice(0, -1);
    const matches = requestPath === bare || requestPath.startsWith(service.path);
    if (matches && (!best || service.path.length > best.path.length)) best = service;
  }
  return best;
}

export function createConfigBackedProxy(configStore) {
  const proxies = new Map();

  // WebSocket upgrades are handled by the caller (server.js) so they can be authenticated first.
  function proxyFor(service) {
    const key = `${service.id}:${service.url}:${service.path}`;
    if (!proxies.has(key)) {
      proxies.set(key, createProxyMiddleware({
        target: service.url,
        changeOrigin: true,
        ws: false,
        xfwd: Boolean(trustProxySetting()),
        logLevel: 'warn',
        pathRewrite: (proxyPath) => proxyPath.replace(new RegExp(`^${escapeRegExp(service.path.slice(0, -1))}`), '') || '/',
        onProxyReq(proxyReq) {
          proxyReq.setHeader('X-XP-Dashboard', 'xp-server-dashboard');
        },
      }));
    }
    return proxies.get(key);
  }

  function prune(services) {
    const live = new Set(services.filter((item) => item.proxy).map((item) => `${item.id}:${item.url}:${item.path}`));
    for (const key of proxies.keys()) if (!live.has(key)) proxies.delete(key);
  }

  function middleware(req, res, next) {
    const { services } = configStore.get();
    prune(services);
    const service = findProxiedService(services, req.path);
    if (!service) return next();
    if (req.path === service.path.slice(0, -1)) {
      const queryStart = req.originalUrl.indexOf('?');
      const query = queryStart >= 0 ? req.originalUrl.slice(queryStart) : '';
      return res.redirect(308, service.path + query);
    }
    return proxyFor(service)(req, res, next);
  }

  function upgrade(req, socket, head) {
    const pathname = new URL(req.url, 'http://localhost').pathname;
    const service = findProxiedService(configStore.get().services, pathname);
    if (!service) return socket.destroy();
    return proxyFor(service).upgrade(req, socket, head);
  }

  return Object.assign(middleware, { upgrade });
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
