import crypto from 'node:crypto';

export function createAuth({ username = '', password = '', allowUnauthenticatedWrites = false } = {}) {
  const enabled = Boolean(username && password);

  function secureCompare(left, right) {
    const leftBuffer = Buffer.from(left);
    const rightBuffer = Buffer.from(right);
    return leftBuffer.length === rightBuffer.length && crypto.timingSafeEqual(leftBuffer, rightBuffer);
  }

  function unauthorized(res) {
    res.set('WWW-Authenticate', 'Basic realm="XP Server Dashboard", charset="UTF-8"');
    return res.status(401).send('Authentication required');
  }

  function middleware(req, res, next) {
    if (!enabled || req.path === '/api/health') return next();
    const header = req.get('authorization') || '';
    const [scheme, encoded] = header.split(' ');
    if (scheme !== 'Basic' || !encoded) return unauthorized(res);
    const [user, ...passwordParts] = Buffer.from(encoded, 'base64').toString('utf8').split(':');
    if (secureCompare(user || '', username) && secureCompare(passwordParts.join(':') || '', password)) return next();
    return unauthorized(res);
  }

  function requireWrite(req, res, next) {
    if (enabled || allowUnauthenticatedWrites) return next();
    return res.status(403).json({ ok: false, error: 'Writes are disabled until AUTH_USERNAME and AUTH_PASSWORD are set.' });
  }

  return { enabled, middleware, requireWrite };
}
