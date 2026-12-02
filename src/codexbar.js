// AI subscription usage through the official CodexBar CLI (github.com/steipete/CodexBar).
// The dashboard never talks to the providers itself: every fetch and every login goes through the bundled
// `codexbar` binary and its own config file, so a CodexBar upgrade (new providers, fixed endpoints) is just a
// version bump in the Dockerfile. Secrets live only in that config file (0600); nothing here returns them.
import fs from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import path from 'node:path';

const LOGIN_TTL_MS = 15 * 60 * 1000;
const PROVIDER_ID = /^[a-z0-9-]{1,40}$/;

export function createCodexBar({
  bin = process.env.CODEXBAR_BIN || '/opt/codexbar/codexbar',
  configPath = process.env.CODEXBAR_CONFIG || '',
  homeDir = process.env.CODEXBAR_HOME || '',
  refreshMs = (Number(process.env.CODEXBAR_REFRESH_SECONDS) || 300) * 1000,
  timeoutMs = 90_000,
  spawnImpl = spawn,
} = {}) {
  const enabled = Boolean(configPath) && process.env.CODEXBAR !== 'false';
  const home = homeDir || (configPath ? path.join(path.dirname(configPath), 'home') : '');
  let available = null; // null = not checked yet
  let version = '';
  let catalog = null;
  let catalogAt = 0;
  let usage = { providers: [], updatedAt: null, error: null };
  let inflight = null;
  let lock = Promise.resolve();
  const logins = new Map();

  // Every config mutation (CLI or direct JSON edit) runs one at a time.
  function serialized(fn) {
    const run = lock.then(fn, fn);
    lock = run.catch(() => {});
    return run;
  }

  function run(args, { stdin = null, timeout = timeoutMs } = {}) {
    return new Promise((resolve) => {
      const env = { PATH: process.env.PATH || '/usr/bin:/bin', HOME: home, CODEXBAR_CONFIG: configPath, NO_COLOR: '1' };
      for (const key of ['HTTPS_PROXY', 'HTTP_PROXY', 'NO_PROXY', 'https_proxy', 'http_proxy', 'no_proxy', 'TZ', 'SSL_CERT_FILE']) {
        if (process.env[key]) env[key] = process.env[key];
      }
      let child;
      try {
        child = spawnImpl(bin, args, { env, cwd: home, stdio: ['pipe', 'pipe', 'pipe'] });
      } catch (error) {
        resolve({ code: -1, stdout: '', stderr: String(error.message) });
        return;
      }
      let stdout = '';
      let stderr = '';
      const timer = setTimeout(() => child.kill('SIGTERM'), timeout);
      child.stdout.on('data', (chunk) => { if (stdout.length < 4_000_000) stdout += chunk; });
      child.stderr.on('data', (chunk) => { if (stderr.length < 200_000) stderr += chunk; });
      child.on('error', (error) => { clearTimeout(timer); resolve({ code: -1, stdout, stderr: String(error.message) }); });
      child.on('close', (code) => { clearTimeout(timer); resolve({ code, stdout, stderr }); });
      if (stdin != null) child.stdin.end(stdin);
      else child.stdin.end();
    });
  }

  function parseJson(text) {
    const trimmed = String(text || '').trim();
    if (!trimmed) return null;
    try { return JSON.parse(trimmed); } catch { /* fall through */ }
    // Some commands print one JSON object per line.
    const lines = trimmed.split('\n').map((line) => { try { return JSON.parse(line); } catch { return null; } }).filter(Boolean);
    return lines.length ? lines : null;
  }

  // CLI errors can quote upstream responses; keep them short and never echo anything token-shaped.
  function cleanError(text) {
    return String(text || '')
      .replace(/sk-ant-[A-Za-z0-9_-]+/g, 'sk-ant-…')
      .replace(/(sessionKey|token|cookie)=([^;\s]+)/gi, '$1=…')
      .replace(/\u001b\[[0-9;]*m/g, '')
      .trim()
      .slice(0, 400);
  }

  async function prepare() {
    if (!enabled) return false;
    await fs.mkdir(path.dirname(configPath), { recursive: true, mode: 0o700 });
    await fs.mkdir(home, { recursive: true, mode: 0o700 });
    const result = await run(['--version'], { timeout: 15_000 });
    available = result.code === 0;
    version = available ? result.stdout.trim().replace(/^CodexBar\s*/i, '') : '';
    // First run: CodexBar switches some providers on by default (Codex). Nothing is signed in on a fresh
    // server, so start with everything off and let the Accounts tab switch on what gets a login.
    if (available && !(await fs.stat(configPath).catch(() => null))) {
      const list = await providers().catch(() => []);
      for (const provider of list.filter((item) => item.enabled)) await run(['config', 'disable', '--provider', provider.id, '--json'], { timeout: 30_000 });
      if (!(await fs.stat(configPath).catch(() => null))) await writeConfig({ version: 1, providers: [] });
    }
    return available;
  }

  async function ensureReady() {
    if (!enabled) throw Object.assign(new Error('CodexBar is disabled on this server'), { status: 404 });
    if (available === null) await prepare();
    if (!available) throw Object.assign(new Error(`CodexBar CLI not found at ${bin}`), { status: 503 });
  }

  async function readConfig() {
    try {
      const text = await fs.readFile(configPath, 'utf8');
      return text.trim() ? JSON.parse(text) : { version: 1, providers: [] };
    } catch (error) {
      if (error.code === 'ENOENT') return { version: 1, providers: [] };
      throw error;
    }
  }

  // Same discipline as the CLI: private temp file, 0600 before any byte, atomic rename.
  async function writeConfig(config) {
    const dir = path.dirname(configPath);
    const tmp = path.join(dir, `.config.${process.pid}.${Date.now()}.tmp`);
    const handle = await fs.open(tmp, 'wx', 0o600);
    try {
      await handle.writeFile(`${JSON.stringify(config, null, 2)}\n`);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await fs.rename(tmp, configPath);
  }

  function providerEntry(config, id) {
    if (!Array.isArray(config.providers)) config.providers = [];
    let entry = config.providers.find((item) => item.id === id);
    if (!entry) {
      entry = { id };
      config.providers.push(entry);
    }
    return entry;
  }

  // Provider catalog straight from the CLI: names, supported login routes, token-account support.
  async function providers({ fresh = false } = {}) {
    await ensureReady();
    if (!catalog || fresh || Date.now() - catalogAt > 10 * 60 * 1000) {
      const result = await run(['config', 'providers', '--json'], { timeout: 30_000 });
      const parsed = parseJson(result.stdout);
      if (!Array.isArray(parsed)) throw new Error(cleanError(result.stderr) || 'codexbar config providers failed');
      catalog = parsed;
      catalogAt = Date.now();
    }
    const config = await readConfig();
    const stored = new Map((config.providers || []).map((entry) => [entry.id, entry]));
    return catalog.map((item) => {
      const entry = stored.get(item.provider) || {};
      const auth = item.authentication || {};
      const setup = item.setup || {};
      const accounts = Array.isArray(entry.tokenAccounts?.accounts) ? entry.tokenAccounts.accounts : [];
      return {
        id: item.provider,
        name: item.displayName || item.provider,
        enabled: entry.enabled ?? item.enabled ?? item.defaultEnabled ?? false,
        source: entry.source || 'auto',
        sourceModes: auth.sourceModes || [],
        supportsApiKey: Boolean(auth.supportsConfigAPIKey),
        supportsCookie: Boolean(auth.supportsConfigCookieHeader),
        supportsAccounts: Boolean(auth.tokenAccounts),
        accountsTitle: auth.tokenAccounts?.title || '',
        accountsHint: auth.tokenAccounts?.setupHint || '',
        loginCommand: auth.loginCommand || '',
        deviceLogin: (setup.routes || []).some((route) => route.method === 'deviceCode' && (route.platforms || []).includes('linux')),
        stdinLogin: item.provider === 'claudeplatform',
        environmentVariables: auth.environmentVariables || [],
        routes: (setup.routes || []).map((route) => ({ id: route.id, method: route.method, hint: route.hint || '', platforms: route.platforms || [] })),
        hasApiKey: Boolean(entry.apiKey),
        hasCookie: Boolean(entry.cookieHeader),
        accounts: accounts.map((account, index) => ({
          id: String(account.id || index),
          label: String(account.label || `Account ${index + 1}`),
          addedAt: account.addedAt || null,
          active: index === (entry.tokenAccounts?.activeIndex ?? 0),
        })),
      };
    });
  }

  async function assertProvider(id) {
    if (!PROVIDER_ID.test(String(id || ''))) throw Object.assign(new Error('Unknown provider'), { status: 400 });
    const list = await providers();
    const provider = list.find((item) => item.id === id);
    if (!provider) throw Object.assign(new Error('Unknown provider'), { status: 404 });
    return provider;
  }

  async function cliAction(args, { stdin = null } = {}) {
    const result = await run(args, { stdin, timeout: 60_000 });
    if (result.code !== 0) {
      const parsed = parseJson(result.stdout);
      const message = (Array.isArray(parsed) ? parsed.at(-1)?.error : parsed?.error?.message || parsed?.error) || result.stderr || `exit ${result.code}`;
      throw Object.assign(new Error(cleanError(typeof message === 'string' ? message : JSON.stringify(message))), { status: 400 });
    }
    return parseJson(result.stdout);
  }

  function invalidate() {
    usage = { ...usage, stale: true };
  }

  async function setEnabled(id, on) {
    await assertProvider(id);
    await serialized(() => cliAction(['config', on ? 'enable' : 'disable', '--provider', id, '--json']));
    invalidate();
  }

  async function setSource(id, source) {
    const provider = await assertProvider(id);
    if (!(source === 'auto' || provider.sourceModes.includes(source))) throw Object.assign(new Error('Unsupported source'), { status: 400 });
    await serialized(() => cliAction(['config', 'set-source', '--provider', id, '--source', source, '--json']));
    invalidate();
  }

  function secretValue(value) {
    const text = String(value ?? '').trim();
    if (!text || text.length > 16_384 || /[\r\n]/.test(text)) throw Object.assign(new Error('Paste a single line'), { status: 400 });
    return text;
  }

  async function setApiKey(id, value) {
    const provider = await assertProvider(id);
    if (!provider.supportsApiKey) throw Object.assign(new Error(`${provider.name} does not take an API key`), { status: 400 });
    await serialized(() => cliAction(['config', 'set-api-key', '--provider', id, '--stdin', '--json'], { stdin: secretValue(value) }));
    invalidate();
  }

  async function setCookie(id, value) {
    const provider = await assertProvider(id);
    if (!provider.supportsCookie) throw Object.assign(new Error(`${provider.name} does not take a cookie`), { status: 400 });
    await serialized(() => cliAction(['config', 'set-cookie', '--provider', id, '--stdin', '--json'], { stdin: secretValue(value) }));
    invalidate();
  }

  async function clearCredential(id, which = 'all') {
    await assertProvider(id);
    const args = ['config', 'clear-credential', '--provider', id, '--json'];
    if (which === 'apiKey') args.push('--api-key');
    if (which === 'cookie') args.push('--cookie');
    await serialized(() => cliAction(args));
    invalidate();
  }

  // Token accounts (several logins for one provider, e.g. two Claude subscriptions). The CLI has no command
  // for these, so we edit its documented config schema directly and let `config validate` check the result.
  async function addAccount(id, { label, token }) {
    const provider = await assertProvider(id);
    if (!provider.supportsAccounts) throw Object.assign(new Error(`${provider.name} has no multi-account support`), { status: 400 });
    const cleanLabel = String(label || '').trim().slice(0, 80) || `Account ${provider.accounts.length + 1}`;
    const secret = secretValue(token);
    await serialized(async () => {
      const config = await readConfig();
      const entry = providerEntry(config, id);
      const accounts = entry.tokenAccounts?.accounts || [];
      if (accounts.some((account) => String(account.label).toLowerCase() === cleanLabel.toLowerCase())) {
        throw Object.assign(new Error(`An account called “${cleanLabel}” already exists`), { status: 409 });
      }
      const now = Math.floor(Date.now() / 1000);
      entry.tokenAccounts = { version: 1, activeIndex: entry.tokenAccounts?.activeIndex ?? 0, accounts: [...accounts, { id: randomUUID().toUpperCase(), label: cleanLabel, token: secret, addedAt: now }] };
      entry.enabled = true;
      // Claude: sessionKey/cookie accounts need the manual cookie source (OAuth tokens route themselves).
      if (id === 'claude' && !/^sk-ant-oat/.test(secret)) entry.cookieSource = 'manual';
      await writeConfig(config);
    });
    invalidate();
  }

  async function updateAccount(id, accountId, { label, token, active }) {
    await assertProvider(id);
    await serialized(async () => {
      const config = await readConfig();
      const entry = providerEntry(config, id);
      const accounts = entry.tokenAccounts?.accounts || [];
      const index = accounts.findIndex((account) => String(account.id) === String(accountId));
      if (index < 0) throw Object.assign(new Error('Account not found'), { status: 404 });
      if (label != null && String(label).trim()) accounts[index].label = String(label).trim().slice(0, 80);
      if (token != null && String(token).trim()) accounts[index].token = secretValue(token);
      if (active) entry.tokenAccounts.activeIndex = index;
      await writeConfig(config);
    });
    invalidate();
  }

  async function removeAccount(id, accountId) {
    await assertProvider(id);
    await serialized(async () => {
      const config = await readConfig();
      const entry = providerEntry(config, id);
      const accounts = entry.tokenAccounts?.accounts || [];
      const index = accounts.findIndex((account) => String(account.id) === String(accountId));
      if (index < 0) throw Object.assign(new Error('Account not found'), { status: 404 });
      accounts.splice(index, 1);
      const active = entry.tokenAccounts.activeIndex ?? 0;
      entry.tokenAccounts = accounts.length ? { ...entry.tokenAccounts, accounts, activeIndex: Math.min(active > index ? active - 1 : active, accounts.length - 1) } : null;
      await writeConfig(config);
    });
    invalidate();
  }

  // Interactive logins the CLI drives itself: device code (Copilot) and validated cookie import (Claude Platform).
  function sweepLogins() {
    for (const [key, login] of logins) if (Date.now() - login.startedAt > LOGIN_TTL_MS) { login.child?.kill('SIGTERM'); logins.delete(key); }
  }

  async function startDeviceLogin(id) {
    const provider = await assertProvider(id);
    if (!provider.deviceLogin) throw Object.assign(new Error(`${provider.name} has no device login`), { status: 400 });
    sweepLogins();
    for (const [key, login] of logins) if (login.provider === id) { login.child?.kill('SIGTERM'); logins.delete(key); }
    const key = randomUUID();
    const login = { provider: id, startedAt: Date.now(), status: 'starting', userCode: '', verificationURI: '', expiresIn: null, error: '' };
    const env = { PATH: process.env.PATH || '/usr/bin:/bin', HOME: home, CODEXBAR_CONFIG: configPath, NO_COLOR: '1' };
    const child = spawnImpl(bin, ['config', 'login', '--provider', id, '--json'], { env, cwd: home, stdio: ['ignore', 'pipe', 'pipe'] });
    login.child = child;
    let buffer = '';
    child.stdout.on('data', (chunk) => {
      buffer += chunk;
      let newline;
      while ((newline = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        if (!line) continue;
        try {
          const event = JSON.parse(line);
          if (event.status) login.status = event.status;
          if (event.userCode) login.userCode = String(event.userCode);
          if (event.verificationURI) login.verificationURI = String(event.verificationURI);
          if (event.expiresIn) login.expiresIn = Number(event.expiresIn);
          if (event.error) login.error = cleanError(event.error);
        } catch { /* ignore non-JSON lines */ }
      }
    });
    let stderr = '';
    child.stderr.on('data', (chunk) => { if (stderr.length < 20_000) stderr += chunk; });
    child.on('close', (code) => {
      login.child = null;
      if (login.status !== 'authorized' && login.status !== 'failed') {
        login.status = code === 0 ? 'authorized' : 'failed';
        if (code !== 0 && !login.error) login.error = cleanError(stderr) || `exit ${code}`;
      }
      if (login.status === 'authorized') invalidate();
    });
    child.on('error', (error) => { login.status = 'failed'; login.error = cleanError(error.message); });
    logins.set(key, login);
    return { key };
  }

  function loginState(key) {
    sweepLogins();
    const login = logins.get(String(key || ''));
    if (!login) return null;
    const { child: _child, ...state } = login;
    return state;
  }

  function cancelLogin(key) {
    const login = logins.get(String(key || ''));
    if (!login) return false;
    login.child?.kill('SIGTERM');
    logins.delete(String(key));
    return true;
  }

  async function stdinLogin(id, value) {
    const provider = await assertProvider(id);
    if (!provider.stdinLogin) throw Object.assign(new Error(`${provider.name} has no validated import`), { status: 400 });
    const events = await serialized(() => cliAction(['config', 'login', '--provider', id, '--stdin', '--json'], { stdin: secretValue(value) }));
    const list = Array.isArray(events) ? events : [events];
    const failed = list.find((event) => event?.status === 'failed');
    if (failed) throw Object.assign(new Error(cleanError(failed.error) || 'Login rejected'), { status: 400 });
    invalidate();
  }

  // Only what the usage window needs: no credentials, no raw upstream bodies.
  function slimWindow(window) {
    if (!window || typeof window !== 'object') return null;
    return {
      usedPercent: Number.isFinite(window.usedPercent) ? window.usedPercent : null,
      windowMinutes: window.windowMinutes ?? null,
      resetsAt: window.resetsAt || null,
      resetDescription: window.resetDescription || null,
      label: window.label || null,
    };
  }

  function slimEntry(entry) {
    const u = entry.usage || {};
    const identity = u.identity || {};
    const labels = entry.rateWindowLabels || u.rateWindowLabels || {};
    return {
      provider: entry.provider,
      account: entry.account || null,
      source: entry.source || null,
      error: entry.error ? cleanError(entry.error.message || entry.error) : null,
      email: identity.accountEmail || u.accountEmail || null,
      plan: identity.loginMethod || u.loginMethod || null,
      updatedAt: u.updatedAt || null,
      windows: ['primary', 'secondary', 'tertiary']
        .map((slot) => ({ slot, label: labels[slot] || null, ...slimWindow(u[slot]) }))
        .filter((window) => window.usedPercent != null || window.resetsAt),
      extra: (u.extraRateWindows || u.extraWindows || []).map(slimWindow).filter(Boolean).slice(0, 6),
      pace: entry.pace ? Object.fromEntries(Object.entries(entry.pace).map(([slot, pace]) => [slot, pace?.summary || null])) : null,
      credits: entry.credits && Number.isFinite(entry.credits.remaining) ? { remaining: entry.credits.remaining } : null,
      cost: u.providerCost && typeof u.providerCost === 'object'
        ? { used: u.providerCost.used ?? null, limit: u.providerCost.limit ?? null, balance: u.providerCost.balance ?? null, currency: u.providerCost.currencyCode || 'USD', period: u.providerCost.period || null }
        : null,
      details: (u.details || []).slice(0, 6).map((section) => ({
        title: section.title || null,
        rows: (section.rows || []).slice(0, 12).map((row) => ({ label: String(row.label ?? ''), value: String(row.value ?? ''), secondary: row.secondaryValue != null ? String(row.secondaryValue) : null })),
      })),
      subscriptionRenewsAt: u.subscriptionRenewsAt || entry.subscriptionRenewsAt || null,
      status: entry.status ? { indicator: entry.status.indicator || null, description: entry.status.description || null } : null,
    };
  }

  async function fetchUsage() {
    await ensureReady();
    const list = await providers();
    const active = list.filter((provider) => provider.enabled);
    const multi = new Set(active.filter((provider) => provider.accounts.length > 1).map((provider) => provider.id));
    const jobs = [];
    // `--provider` takes one value, so: one call for all enabled providers (the CLI fans out 3 at a time,
    // active account only) plus one `--all-accounts` call per provider with several token accounts.
    if (active.length > multi.size) jobs.push(run(['usage', '--json', '--status']).then((result) => ({ result, skip: multi })));
    for (const id of multi) jobs.push(run(['usage', '--json', '--status', '--provider', id, '--all-accounts']).then((result) => ({ result, skip: null })));
    const results = await Promise.all(jobs);
    const entries = [];
    let lastError = null;
    for (const { result, skip } of results) {
      const parsed = parseJson(result.stdout);
      const found = Array.isArray(parsed) ? parsed.flat() : parsed && typeof parsed === 'object' ? [parsed] : [];
      entries.push(...found.filter((entry) => !skip?.has(entry?.provider)));
      if (!found.length && result.code !== 0) lastError = cleanError(result.stderr) || `exit ${result.code}`;
    }
    const names = new Map(list.map((provider) => [provider.id, provider.name]));
    const slim = entries.filter((entry) => entry && entry.provider).map((entry) => ({ ...slimEntry(entry), name: names.get(entry.provider) || entry.provider }));
    usage = { providers: slim, updatedAt: new Date().toISOString(), error: slim.length ? null : lastError, enabledCount: active.length, version };
    return usage;
  }

  async function snapshot({ fresh = false } = {}) {
    await ensureReady();
    const age = usage.updatedAt ? Date.now() - Date.parse(usage.updatedAt) : Infinity;
    if (fresh || usage.stale || age > refreshMs) {
      inflight ||= fetchUsage().finally(() => { inflight = null; });
      // Serve the last good numbers while a background refresh runs, unless there are none yet or it was asked for.
      if (fresh || !usage.updatedAt || usage.stale) await inflight.catch((error) => { usage = { ...usage, error: cleanError(error.message), stale: false }; });
    }
    return { ...usage, refreshing: Boolean(inflight) };
  }

  return {
    get enabled() { return enabled; },
    get available() { return available; },
    get version() { return version; },
    prepare,
    providers,
    snapshot,
    setEnabled,
    setSource,
    setApiKey,
    setCookie,
    clearCredential,
    addAccount,
    updateAccount,
    removeAccount,
    startDeviceLogin,
    loginState,
    cancelLogin,
    stdinLogin,
    _internals: { slimEntry, cleanError, parseJson },
  };
}
