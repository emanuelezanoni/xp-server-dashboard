import { createProxyMiddleware } from 'http-proxy-middleware';

export function createConfigBackedProxy(configStore) {
  const proxies = new Map();

  return (req, res, next) => {
    const service = configStore.get().services.find((item) => item.proxy && req.path.startsWith(item.path));
    if (!service) return next();

    const key = `${service.id}:${service.url}:${service.path}`;
    if (!proxies.has(key)) {
      proxies.set(key, createProxyMiddleware({
        target: service.url,
        changeOrigin: true,
        ws: true,
        xfwd: process.env.TRUST_PROXY === 'true',
        logLevel: 'warn',
        pathRewrite: (proxyPath) => proxyPath.replace(new RegExp(`^${escapeRegExp(service.path)}`), '/') || '/',
        onProxyReq(proxyReq) {
          proxyReq.setHeader('X-XP-Dashboard', 'xp-server-dashboard');
        },
      }));
    }

    return proxies.get(key)(req, res, next);
  };
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
