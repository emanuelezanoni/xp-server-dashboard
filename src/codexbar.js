// AI subscription usage through the official CodexBar CLI (github.com/steipete/CodexBar).
// The dashboard never talks to the providers itself: every fetch and every login goes through the bundled
// `codexbar` binary and its own config file, so a CodexBar upgrade (new providers, fixed endpoints) is just a
// version bump in the Dockerfile. Secrets live only in that config file (0600); nothing here returns them.
import fs from 'node:fs/promises';
import { constants as fsConstants } from 'node:fs';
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
  claudeBin = process.env.CLAUDE_BIN || '/opt/ai/bin/claude',
  codexBin = process.env.CODEX_BIN || '/opt/ai/bin/codex',
  scriptBin = process.env.SCRIPT_BIN || 'script',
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
  const listeners = new Set();

  // Every config mutation (CLI or direct JSON edit) runs one at a time.
  function serialized(fn) {
    const run = lock.then(fn, fn);
    lock = run.catch(() => {});
    return run;
  }

  // Only what the tools need: the dashboard's own secrets (AUTH_PASSWORD…) never reach a child process.
  function childEnv(extra = {}) {
    const env = { PATH: [path.dirname(claudeBin), path.dirname(codexBin), process.env.PATH || '/usr/bin:/bin'].join(':'), HOME: home, CODEXBAR_CONFIG: configPath, NO_COLOR: '1' };
    for (const key of ['HTTPS_PROXY', 'HTTP_PROXY', 'NO_PROXY', 'https_proxy', 'http_proxy', 'no_proxy', 'TZ', 'SSL_CERT_FILE']) {
      if (process.env[key]) env[key] = process.env[key];
    }
    return { ...env, ...extra };
  }

  function run(args, { stdin = null, timeout = timeoutMs, env: extra = {}, command = bin } = {}) {
    return new Promise((resolve) => {
      const env = childEnv(extra);
      let child;
      try {
        child = spawnImpl(command, args, { env, cwd: env.HOME, stdio: ['pipe', 'pipe', 'pipe'] });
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
    await checkOfficial();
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
    const logged = await loginAccounts();
    return catalog.map((item) => {
      const entry = stored.get(item.provider) || {};
      const auth = item.authentication || {};
      const setup = item.setup || {};
      const accounts = Array.isArray(entry.tokenAccounts?.accounts) ? entry.tokenAccounts.accounts : [];
      return {
        id: item.provider,
        name: item.displayName || item.provider,
        enabled: Boolean(entry.enabled ?? item.enabled ?? item.defaultEnabled ?? false),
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
        officialLogin: officialAvailable[item.provider] ? OFFICIAL[item.provider].mode : null,
        officialName: OFFICIAL[item.provider]?.name || null,
        loginAccounts: logged.filter((account) => account.provider === item.provider),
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
    const child = spawnImpl(bin, ['config', 'login', '--provider', id, '--json'], { env: childEnv(), cwd: home, stdio: ['ignore', 'pipe', 'pipe'] });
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


  // ---- Official sign-in (the way the CodexBar app does it): each account is a private home directory where the
  // provider's own CLI logs in, exactly as on a laptop. CodexBar then reads that login (OAuth) from the same home.
  // Claude: `claude auth login` prints an authorize URL, Anthropic shows a code after approval, the user pastes it.
  // ChatGPT/Codex: `codex login --device-auth` prints a URL and a one-time code; approval alone finishes it.
  const accountsDir = configPath ? path.join(path.dirname(configPath), 'accounts') : '';
  const OFFICIAL = {
    claude: { name: 'Claude', bin: claudeBin, args: ['auth', 'login', '--claudeai'], cred: ['.claude', '.credentials.json'], mode: 'code' },
    codex: { name: 'ChatGPT', bin: codexBin, args: ['login', '--device-auth'], cred: ['.codex', 'auth.json'], mode: 'device' },
  };
  const officialAvailable = {};
  const ACCOUNT_ID = /^[0-9a-f-]{36}$/;

  async function checkOfficial() {
    for (const [id, tool] of Object.entries(OFFICIAL)) {
      officialAvailable[id] = Boolean(await fs.access(tool.bin, fsConstants.X_OK).then(() => true).catch(() => false));
    }
  }

  const accountDir = (id) => path.join(accountsDir, id);
  const credPath = (provider, dir) => path.join(dir, ...OFFICIAL[provider].cred);
  const accountEnv = (provider, dir) => ({ HOME: dir, CODEX_HOME: path.join(dir, '.codex'), CODEXBAR_CONFIG: path.join(dir, 'codexbar.json'), BROWSER: '/bin/false', DISABLE_AUTOUPDATER: '1' });

  async function readJson(file) {
    try { return JSON.parse(await fs.readFile(file, 'utf8')); } catch { return null; }
  }

  async function loginAccounts() {
    if (!accountsDir) return [];
    const names = await fs.readdir(accountsDir).catch(() => []);
    const list = [];
    for (const id of names.filter((name) => ACCOUNT_ID.test(name))) {
      const dir = accountDir(id);
      const meta = await readJson(path.join(dir, 'account.json'));
      if (!meta || meta.pending || !OFFICIAL[meta.provider]) continue;
      const cred = await readJson(credPath(meta.provider, dir));
      // Only non-secret facts leave this function: expiry, never the tokens.
      const expiresAt = meta.provider === 'claude' ? Number(cred?.claudeAiOauth?.expiresAt) || null : null;
      const identity = meta.identity || {};
      list.push({ id, provider: meta.provider, label: meta.label || '', email: identity.email || '', identity, createdAt: meta.createdAt || null, connected: Boolean(cred), expiresAt });
    }
    return list.sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
  }

  async function startOfficialLogin(provider, label = '') {
    await ensureReady();
    const tool = OFFICIAL[provider];
    if (!tool) throw Object.assign(new Error('No official sign-in for this provider'), { status: 400 });
    if (!officialAvailable[provider]) throw Object.assign(new Error(`${tool.name} sign-in tool is not installed in this image`), { status: 503 });
    sweepLogins();
    for (const [key, login] of logins) if (login.provider === provider && login.kind === 'official') { login.child?.kill('SIGTERM'); logins.delete(key); }
    const accountId = randomUUID();
    const dir = accountDir(accountId);
    await fs.mkdir(dir, { recursive: true, mode: 0o700 });
    await fs.mkdir(path.join(dir, '.codex'), { recursive: true, mode: 0o700 }); // Codex refuses a missing CODEX_HOME
    await fs.writeFile(path.join(dir, 'account.json'), JSON.stringify({ provider, label: String(label || '').trim().slice(0, 80), pending: true, createdAt: Date.now() }), { mode: 0o600 });
    const key = randomUUID();
    const login = { kind: 'official', provider, accountId, mode: tool.mode, startedAt: Date.now(), status: 'starting', url: '', userCode: '', error: '' };
    // The CLIs want a terminal; util-linux `script` gives them one. Command string is built from fixed paths only.
    const command = [tool.bin, ...tool.args].join(' ');
    const child = spawnImpl(scriptBin, ['-qfec', command, '/dev/null'], { env: childEnv({ ...accountEnv(provider, dir), TERM: 'dumb', COLUMNS: '500' }), cwd: dir, stdio: ['pipe', 'pipe', 'pipe'] });
    login.child = child;
    let text = '';
    const onData = (chunk) => {
      if (text.length > 100_000) return;
      text += chunk;
      const plain = text.replace(/\u001b\]8;;[^\u0007]*\u0007/g, '').replace(/\u001b\[[0-9;?]*[A-Za-z]/g, '').replace(/\r/g, '');
      const url = provider === 'claude'
        ? /https:\/\/claude\.ai\/oauth\/authorize\?\S+/.exec(plain)?.[0]
        : /https:\/\/auth\.openai\.com\/\S+/.exec(plain)?.[0];
      if (url) login.url = url;
      if (provider === 'codex') {
        const code = /one-time code[^\n]*\n\s*([A-Z0-9]{4}-[A-Z0-9]{4,6})/i.exec(plain)?.[1] || /\b([A-Z0-9]{4}-[A-Z0-9]{5})\b/.exec(plain)?.[1];
        if (code) login.userCode = code;
      }
      const failure = /Couldn't log in:\s*([^\n]+)/i.exec(plain)?.[1] || /\b(?:Error|error):\s*([^\n]+)/.exec(plain)?.[1];
      if (failure) login.error = cleanError(failure);
      if (login.status === 'starting' && login.url && (provider === 'codex' ? login.userCode : /Paste code/i.test(plain))) {
        login.status = provider === 'claude' ? 'waiting_code' : 'waiting_approval';
      }
      if (/Signing in/i.test(plain) && login.status === 'waiting_code') login.status = 'verifying';
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    child.on('error', (error) => { login.status = 'failed'; login.error = cleanError(error.message); });
    child.on('close', async (code) => {
      login.child = null;
      const cred = await readJson(credPath(provider, dir));
      if (code === 0 && cred) {
        const metaPath = path.join(dir, 'account.json');
        const meta = (await readJson(metaPath)) || {};
        await fs.writeFile(metaPath, JSON.stringify({ ...meta, pending: false, connectedAt: Date.now() }), { mode: 0o600 });
        await writeAccountConfig(provider, dir);
        login.status = 'authorized';
        invalidate();
      } else {
        login.status = 'failed';
        if (!login.error) login.error = code === null ? 'Sign-in cancelled' : 'Sign-in did not complete';
        await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
      }
    });
    logins.set(key, login);
    return { key };
  }

  async function writeAccountConfig(provider, dir) {
    const file = path.join(dir, 'codexbar.json');
    await fs.writeFile(file, `${JSON.stringify({ version: 1, providers: [{ id: provider, enabled: true }] }, null, 2)}\n`, { mode: 0o600 });
  }

  function submitLoginCode(key, code) {
    const login = logins.get(String(key || ''));
    if (!login || login.kind !== 'official' || !login.child) throw Object.assign(new Error('This sign-in is no longer running; start again'), { status: 404 });
    const text = String(code ?? '').trim();
    if (!text || text.length > 4000 || /[\r\n\s]/.test(text)) throw Object.assign(new Error('Paste the code exactly as shown'), { status: 400 });
    login.error = '';
    login.status = 'verifying';
    login.child.stdin.write(`${text}\r`);
    return { ok: true };
  }

  async function removeLoginAccount(accountId) {
    if (!ACCOUNT_ID.test(String(accountId || ''))) throw Object.assign(new Error('Account not found'), { status: 404 });
    const dir = accountDir(accountId);
    const meta = await readJson(path.join(dir, 'account.json'));
    if (!meta) throw Object.assign(new Error('Account not found'), { status: 404 });
    // Best effort: let the provider's CLI sign out (revokes where supported), then forget the home.
    const tool = OFFICIAL[meta.provider];
    if (tool && officialAvailable[meta.provider]) {
      await run(meta.provider === 'claude' ? ['auth', 'logout'] : ['logout'], { command: tool.bin, env: accountEnv(meta.provider, dir), timeout: 20_000 }).catch(() => {});
    }
    await fs.rm(dir, { recursive: true, force: true });
    invalidate();
  }

  async function renameLoginAccount(accountId, label) {
    if (!ACCOUNT_ID.test(String(accountId || ''))) throw Object.assign(new Error('Account not found'), { status: 404 });
    const file = path.join(accountDir(accountId), 'account.json');
    const meta = await readJson(file);
    if (!meta) throw Object.assign(new Error('Account not found'), { status: 404 });
    await fs.writeFile(file, JSON.stringify({ ...meta, label: String(label || '').trim().slice(0, 80) }), { mode: 0o600 });
    invalidate();
  }

  // Claude access tokens are short-lived. Let Claude Code renew its own login ahead of expiry, so CodexBar always
  // reads a fresh token and never has to rotate the refresh token behind Claude Code's back. `auth status` is also
  // the fallback for who the account is when Claude Code's own config has no profile yet.
  const statusCheckedAt = new Map();
  async function claudeAuthStatus(account, { force = false } = {}) {
    if (!officialAvailable.claude) return null;
    const last = statusCheckedAt.get(account.id) || 0;
    if (!force && Date.now() - last < 60 * 60 * 1000) return null;
    statusCheckedAt.set(account.id, Date.now());
    const result = await run(['auth', 'status', '--json'], { command: claudeBin, env: accountEnv('claude', accountDir(account.id)), timeout: 30_000 }).catch(() => null);
    const parsed = parseJson(result?.stdout);
    return parsed && !Array.isArray(parsed) ? parsed : null;
  }

  async function keepFresh(account) {
    if (account.provider !== 'claude' || !account.expiresAt || !officialAvailable.claude) return;
    if (account.expiresAt - Date.now() > 30 * 60 * 1000) return;
    await claudeAuthStatus(account, { force: true });
  }

  const text = (value, max = 200) => (typeof value === 'string' && value.trim() ? value.trim().slice(0, max) : null);
  const looksLikeEmail = (value) => (text(value) && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value.trim()) ? value.trim().toLowerCase() : null);

  function jwtClaims(token) {
    const part = String(token || '').split('.')[1];
    if (!part) return null;
    try { return JSON.parse(Buffer.from(part, 'base64url').toString('utf8')); } catch { return null; }
  }

  // Who an account is, from the provider CLI's own files in that account's home: no network, nothing secret kept.
  // CodexBar looks the Claude email up in a fire-and-forget request that a one-shot CLI run often exits before, so
  // without this the email shows up for one account and not the other depending on timing.
  async function localIdentity(account) {
    const dir = accountDir(account.id);
    if (account.provider === 'claude') {
      const oauth = (await readJson(path.join(dir, '.claude.json')))?.oauthAccount || {};
      let found = { email: looksLikeEmail(oauth.emailAddress), org: text(oauth.organizationName, 120), name: text(oauth.displayName, 120) };
      if (!found.email) {
        const status = await claudeAuthStatus(account);
        if (status) found = { ...found, email: looksLikeEmail(status.email || status.emailAddress || status.account?.email), org: found.org || text(status.orgName || status.organizationName, 120), plan: text(status.subscriptionType || status.planTier, 60) };
      }
      return found;
    }
    if (account.provider === 'codex') {
      const tokens = (await readJson(path.join(dir, '.codex', 'auth.json')))?.tokens || {};
      const claims = jwtClaims(tokens.id_token) || {};
      const auth = claims['https://api.openai.com/auth'] || {};
      return { email: looksLikeEmail(claims.email), plan: text(auth.chatgpt_plan_type, 60), org: null, name: text(claims.name, 120) };
    }
    return {};
  }

  // Remember identity facts in the account's metadata so they stay put across refreshes and restarts.
  async function rememberIdentity(account, found) {
    const file = path.join(accountDir(account.id), 'account.json');
    const meta = await readJson(file);
    if (!meta) return;
    const next = { ...(meta.identity || {}) };
    for (const key of ['email', 'org', 'plan', 'name']) if (found[key]) next[key] = found[key];
    if (JSON.stringify(next) === JSON.stringify(meta.identity || {})) return;
    await fs.writeFile(file, JSON.stringify({ ...meta, identity: next }), { mode: 0o600 });
  }

  async function fetchLoginAccount(account) {
    const dir = accountDir(account.id);
    await keepFresh(account);
    if (!(await fs.stat(path.join(dir, 'codexbar.json')).catch(() => null))) await writeAccountConfig(account.provider, dir);
    const [result, local] = await Promise.all([
      run(['usage', '--json', '--status', '--provider', account.provider], { env: accountEnv(account.provider, dir) }),
      localIdentity(account).catch(() => ({})),
    ]);
    const parsed = parseJson(result.stdout);
    const found = Array.isArray(parsed) ? parsed.flat() : parsed && typeof parsed === 'object' ? [parsed] : [];
    const reported = found.map((entry) => looksLikeEmail(entry?.usage?.identity?.accountEmail || entry?.usage?.accountEmail)).find(Boolean);
    const identity = { ...(account.identity || {}), ...Object.fromEntries(Object.entries(local).filter(([, v]) => v)), ...(reported ? { email: reported } : {}) };
    await rememberIdentity(account, identity).catch(() => {});
    const base = { account: account.label || identity.email || OFFICIAL[account.provider].name, loginAccountId: account.id, knownIdentity: identity };
    if (!found.length) return [{ provider: account.provider, ...base, error: { message: cleanError(result.stderr) || `exit ${result.code}` } }];
    return found.map((entry) => ({ ...entry, ...base }));
  }

  // ---- What leaves the server: an explicit allow-list of CodexBar's usage JSON. No credentials, no account IDs,
  // no raw upstream bodies; strings are capped, URLs must be https, arrays are bounded.
  const num = (value) => (typeof value === 'number' && Number.isFinite(value) ? value : null);
  const when = (value) => (typeof value === 'string' && !Number.isNaN(Date.parse(value)) ? value : typeof value === 'number' && Number.isFinite(value) ? new Date(value > 1e12 ? value : value * 1000).toISOString() : null);
  const https = (value) => { const url = text(value, 500); return url && /^https:\/\/[^\s"'<>]+$/.test(url) ? url : null; };
  const bool = (value) => (typeof value === 'boolean' ? value : null);

  function windowView(window, extra = {}) {
    if (!window || typeof window !== 'object') return null;
    return {
      usedPercent: num(window.usedPercent),
      windowMinutes: num(window.windowMinutes),
      resetsAt: when(window.resetsAt),
      resetDescription: text(window.resetDescription, 120),
      label: text(window.title, 80),
      quotaLimit: num(window.quotaLimit),
      quotaUnit: text(window.quotaUnit, 40),
      nextRegenPercent: num(window.nextRegenPercent),
      synthetic: Boolean(window.isSyntheticPlaceholder),
      ...extra,
    };
  }

  function paceView(pace) {
    if (!pace || typeof pace !== 'object') return null;
    return {
      stage: text(pace.stage, 40),
      deltaPercent: num(pace.deltaPercent),
      expectedUsedPercent: num(pace.expectedUsedPercent),
      willLastToReset: bool(pace.willLastToReset),
      etaSeconds: num(pace.etaSeconds),
      runOutProbability: num(pace.runOutProbability),
      summary: text(pace.summary, 200),
    };
  }

  function creditEvents(list, max = 30) {
    return (Array.isArray(list) ? list : []).slice(0, max).map((event) => ({ date: when(event?.date), service: text(event?.service, 60), creditsUsed: num(event?.creditsUsed) })).filter((event) => event.date);
  }

  function detailSection(section) {
    const chart = section?.chart && typeof section.chart === 'object' ? {
      kind: section.chart.kind === 'line' ? 'line' : 'bars',
      title: text(section.chart.title, 80),
      unit: text(section.chart.unit, 20),
      points: (Array.isArray(section.chart.points) ? section.chart.points : []).slice(-120).map((point) => ({ label: String(point?.label ?? '').slice(0, 40), value: num(point?.value) ?? 0 })),
    } : null;
    return {
      title: text(section?.title, 120),
      rows: (Array.isArray(section?.rows) ? section.rows : []).slice(0, 24).map((row) => ({
        label: String(row?.label ?? '').slice(0, 120),
        value: String(row?.value ?? '').slice(0, 120),
        secondary: row?.secondaryValue != null ? String(row.secondaryValue).slice(0, 120) : null,
        severity: ['warning', 'critical'].includes(row?.severity) ? row.severity : null,
        progress: row?.progress && num(row.progress.total) ? { used: num(row.progress.used) ?? 0, total: num(row.progress.total), expectedUsed: num(row.progress.expectedUsed) } : null,
      })),
      chart: chart?.points.length ? chart : null,
    };
  }

  // Where the provider lets you act on what is shown (use a saved reset, buy credits, check the plan).
  const MANAGE = {
    claude: 'https://claude.ai/settings/usage',
    codex: 'https://chatgpt.com/codex/settings/usage',
    copilot: 'https://github.com/settings/copilot',
  };

  function entryView(entry) {
    const u = entry.usage || {};
    const identity = u.identity || {};
    const known = entry.knownIdentity || {};
    const labels = entry.rateWindowLabels || u.rateWindowLabels || {};
    const windows = [];
    for (const slot of ['primary', 'secondary', 'tertiary']) {
      const view = windowView(u[slot], { id: slot, slot, pace: paceView(entry.pace?.[slot]) });
      if (!view) continue;
      if (labels[slot]) view.label = text(labels[slot], 80);
      windows.push(view);
    }
    for (const named of (Array.isArray(u.extraRateWindows) ? u.extraRateWindows : []).slice(0, 12)) {
      const view = windowView(named?.window, { id: `x-${String(named?.id ?? windows.length).replace(/[^A-Za-z0-9_-]/g, '').slice(0, 40)}`, slot: 'extra', pace: null, usageKnown: named?.usageKnown !== false });
      if (!view) continue;
      if (named?.title) view.label = text(named.title, 80);
      windows.push(view);
    }
    const credits = entry.credits && typeof entry.credits === 'object' ? {
      remaining: num(entry.credits.remaining),
      available: bool(entry.credits.creditsAvailable),
      limit: entry.credits.codexCreditLimit ? {
        title: text(entry.credits.codexCreditLimit.title, 80),
        used: num(entry.credits.codexCreditLimit.used),
        limit: num(entry.credits.codexCreditLimit.limit),
        remaining: num(entry.credits.codexCreditLimit.remaining),
        resetsAt: when(entry.credits.codexCreditLimit.resetsAt),
      } : null,
      events: creditEvents(entry.credits.events, 20),
    } : null;
    const codexCredits = (Array.isArray(u.codexResetCredits?.credits) ? u.codexResetCredits.credits : []).slice(0, 50).map((credit) => ({
      status: text(credit?.status, 20),
      title: text(credit?.title, 120),
      description: text(credit?.description, 200),
      grantedAt: when(credit?.grantedAt ?? credit?.granted_at),
      expiresAt: when(credit?.expiresAt ?? credit?.expires_at),
      redeemedAt: when(credit?.redeemedAt ?? credit?.redeemed_at),
    }));
    const resetCredits = entry.resetCredits || codexCredits.length ? {
      available: num(entry.resetCredits?.available) ?? codexCredits.filter((credit) => credit.status === 'available').length,
      nextExpiresAt: when(entry.resetCredits?.nextExpiresAt),
      list: codexCredits,
    } : null;
    const cost = u.providerCost && typeof u.providerCost === 'object' ? {
      used: num(u.providerCost.used),
      limit: num(u.providerCost.limit),
      personalUsed: num(u.providerCost.personalUsed),
      balance: num(u.providerCost.balance),
      currency: text(u.providerCost.currencyCode, 8) || 'USD',
      period: text(u.providerCost.period, 40),
      resetsAt: when(u.providerCost.resetsAt),
    } : null;
    const dash = entry.openaiDashboard && typeof entry.openaiDashboard === 'object' ? entry.openaiDashboard : null;
    const openai = dash ? {
      codeReviewRemainingPercent: num(dash.codeReviewRemainingPercent),
      codeReview: windowView(dash.codeReviewLimit),
      creditsRemaining: num(dash.creditsRemaining),
      plan: text(dash.accountPlan, 60),
      purchaseUrl: https(dash.creditsPurchaseURL),
      subscriptionRenewsAt: when(dash.subscriptionRenewsAt),
      subscriptionExpiresAt: when(dash.subscriptionExpiresAt),
      daily: (Array.isArray(dash.dailyBreakdown) ? dash.dailyBreakdown : []).slice(-31).map((day) => ({
        day: text(day?.day, 20),
        total: num(day?.totalCreditsUsed) ?? 0,
        services: (Array.isArray(day?.services) ? day.services : []).slice(0, 12).map((service) => ({ service: text(service?.service, 60), creditsUsed: num(service?.creditsUsed) ?? 0 })),
      })).filter((day) => day.day),
      events: creditEvents(dash.creditEvents, 30),
      updatedAt: when(dash.updatedAt),
    } : null;
    const email = looksLikeEmail(identity.accountEmail || u.accountEmail) || known.email || looksLikeEmail(dash?.signedInEmail) || null;
    return {
      provider: entry.provider,
      account: entry.account || null,
      loginAccountId: entry.loginAccountId || null,
      source: text(entry.source, 40),
      cliVersion: text(entry.version, 40),
      error: entry.error ? cleanError(entry.error.message || entry.error) : null,
      diagnostic: entry.diagnostic ? cleanError(entry.diagnostic) : null,
      email,
      organization: text(identity.accountOrganization || u.accountOrganization, 120) || known.org || null,
      plan: text(identity.loginMethod || u.loginMethod, 60) || openai?.plan || known.plan || null,
      updatedAt: when(u.updatedAt),
      confidence: text(u.dataConfidence, 20),
      windows: windows.filter((window) => window.usedPercent != null || window.resetsAt),
      credits,
      resetCredits,
      cost,
      openai,
      details: (Array.isArray(u.details) ? u.details : []).slice(0, 8).map(detailSection),
      subscriptionRenewsAt: when(u.subscriptionRenewsAt || entry.subscriptionRenewsAt) || openai?.subscriptionRenewsAt || null,
      subscriptionExpiresAt: when(u.subscriptionExpiresAt) || openai?.subscriptionExpiresAt || null,
      status: entry.status ? { indicator: text(entry.status.indicator, 20), description: text(entry.status.description, 200), updatedAt: when(entry.status.updatedAt), url: https(entry.status.url) } : null,
      manageUrl: MANAGE[entry.provider] || null,
      ageSeconds: num(entry.ageSeconds),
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
    const signedIn = (await loginAccounts()).filter((account) => account.connected);
    const results = await Promise.all(jobs);
    const entries = [];
    for (const batch of await Promise.all(signedIn.map((account) => fetchLoginAccount(account).catch((error) => [{ provider: account.provider, account: account.label, loginAccountId: account.id, knownIdentity: account.identity, error: { message: error.message } }])))) entries.push(...batch);
    let lastError = null;
    for (const { result, skip } of results) {
      const parsed = parseJson(result.stdout);
      const found = Array.isArray(parsed) ? parsed.flat() : parsed && typeof parsed === 'object' ? [parsed] : [];
      entries.push(...found.filter((entry) => !skip?.has(entry?.provider)));
      if (!found.length && result.code !== 0) lastError = cleanError(result.stderr) || `exit ${result.code}`;
    }
    const names = new Map(list.map((provider) => [provider.id, provider.name]));
    const views = entries.filter((entry) => entry && entry.provider).map((entry) => ({ ...entryView(entry), name: names.get(entry.provider) || entry.provider }));
    // Two sign-ins that turn out to be the same login (browser still signed in to the first one) get flagged.
    const seen = new Map();
    for (const view of views) {
      if (!view.email || !view.loginAccountId) continue;
      const key = `${view.provider}|${view.email}`;
      if (seen.has(key)) view.duplicateOf = seen.get(key);
      else seen.set(key, view.account);
    }
    usage = { providers: views, updatedAt: new Date().toISOString(), error: views.length ? null : lastError, enabledCount: active.length + signedIn.length, version };
    for (const listener of listeners) { try { listener(usage); } catch (error) { console.warn(`AI usage listener failed: ${error.message}`); } }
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
    startOfficialLogin,
    submitLoginCode,
    removeLoginAccount,
    renameLoginAccount,
    loginAccounts,
    onUpdate(listener) { listeners.add(listener); return () => listeners.delete(listener); },
    get current() { return usage; },
    _internals: { entryView, cleanError, parseJson, jwtClaims },
  };
}
