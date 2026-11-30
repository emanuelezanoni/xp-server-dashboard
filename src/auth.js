import crypto from 'node:crypto';

const MAX_FAILURES = 10;

// TRUST_PROXY: "true" trusts any proxy; a list such as "uniquelocal" or "172.16.0.0/12" trusts only those hops
// (Express syntax). Behind Caddy this gives per-client rate limiting instead of one shared Caddy address.
export function trustProxySetting(value = process.env.TRUST_PROXY) {
  const raw = String(value ?? '').trim();
  if (!raw || raw === 'false' || raw === '0') return false;
  return raw === 'true' ? true : raw;
}

const FAILURE_WINDOW_MS = 5 * 60 * 1000;

export function createAuth({ username = '', password = '', allowUnauthenticatedWrites = false } = {}) {
  const enabled = Boolean(username && password);
  const writesEnabled = enabled || allowUnauthenticatedWrites;
  const failures = new Map();

  // Hash first so comparison is constant-time and independent of input length.
  function secureCompare(left, right) {
    const a = crypto.createHash('sha256').update(left).digest();
    const b = crypto.createHash('sha256').update(right).digest();
    return crypto.timingSafeEqual(a, b);
  }

  function credentialsValid(header = '') {
    const [scheme, encoded] = header.split(' ');
    if (scheme !== 'Basic' || !encoded) return false;
    const [user, ...passwordParts] = Buffer.from(encoded, 'base64').toString('utf8').split(':');
    const userOk = secureCompare(user || '', username);
    const passOk = secureCompare(passwordParts.join(':'), password);
    return userOk && passOk;
  }

  function lockedOut(ip) {
    const entry = failures.get(ip);
    if (!entry) return 0;
    if (Date.now() > entry.resetAt) {
      failures.delete(ip);
      return 0;
    }
    return entry.count >= MAX_FAILURES ? Math.ceil((entry.resetAt - Date.now()) / 1000) : 0;
  }

  function recordFailure(ip) {
    const entry = failures.get(ip);
    if (!entry || Date.now() > entry.resetAt) failures.set(ip, { count: 1, resetAt: Date.now() + FAILURE_WINDOW_MS });
    else entry.count += 1;
  }

  function unauthorized(res) {
    res.set('WWW-Authenticate', 'Basic realm="XP Server Dashboard", charset="UTF-8"');
    return res.status(401).send('Authentication required');
  }

  function middleware(req, res, next) {
    if (!enabled || req.path === '/api/health') return next();
    const wait = lockedOut(req.ip);
    if (wait) {
      res.set('Retry-After', String(wait));
      return res.status(429).send('Too many failed attempts');
    }
    if (credentialsValid(req.get('authorization'))) return next();
    if (req.get('authorization')) recordFailure(req.ip);
    return unauthorized(res);
  }

  // Raw check used for WebSocket upgrades, which never pass through Express middleware.
  function checkUpgrade(req) {
    if (!enabled) return true;
    const ip = req.socket.remoteAddress || '';
    if (lockedOut(ip)) return false;
    if (credentialsValid(req.headers.authorization)) return true;
    if (req.headers.authorization) recordFailure(ip);
    return false;
  }

  // Admin surface (catalog with upstream URLs, writes, reload) needs auth or an explicit localhost escape hatch.
  function requireAdmin(_req, res, next) {
    if (writesEnabled) return next();
    return res.status(403).json({ ok: false, error: 'Admin API is disabled until AUTH_USERNAME and AUTH_PASSWORD are set.' });
  }

  // Rejects cross-site state changes: browsers send Origin / Sec-Fetch-Site on non-GET requests.
  function sameOrigin(req, res, next) {
    if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();
    const fetchSite = req.get('sec-fetch-site');
    if (fetchSite && !['same-origin', 'none'].includes(fetchSite)) return res.status(403).json({ ok: false, error: 'Cross-site request blocked' });
    const origin = req.get('origin');
    if (origin) {
      let host = '';
      try { host = new URL(origin).host; } catch {}
      const expected = (trustProxySetting() && req.get('x-forwarded-host')) || req.get('host');
      if (host !== expected) return res.status(403).json({ ok: false, error: 'Cross-origin request blocked' });
    }
    return next();
  }

  return { enabled, writesEnabled, middleware, checkUpgrade, requireAdmin, requireWrite: requireAdmin, sameOrigin };
}
