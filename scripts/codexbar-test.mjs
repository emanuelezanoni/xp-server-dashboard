// CodexBar wrapper against a fake `codexbar` executable: catalog mapping, secrets in/out, token accounts,
// device login, usage slimming. CODEXBAR_REAL=/path/to/codexbar additionally smoke-tests a real binary.
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, stat, chmod, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createCodexBar } from '../src/codexbar.js';

const dir = await mkdtemp(path.join(tmpdir(), 'xp-codexbar-'));
const log = path.join(dir, 'calls.jsonl');
const fake = path.join(dir, 'codexbar');
await writeFile(fake, `#!/usr/bin/env node
const fs = require('fs');
const args = process.argv.slice(2);
let stdin = '';
try { stdin = fs.readFileSync(0, 'utf8'); } catch {}
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ args, stdin, config: process.env.CODEXBAR_CONFIG, home: process.env.HOME, leaked: Object.keys(process.env).filter((k) => k.startsWith('AUTH_')) }) + '\\n');
const cfgPath = process.env.CODEXBAR_CONFIG;
const read = () => { try { return JSON.parse(fs.readFileSync(cfgPath, 'utf8')); } catch { return { version: 1, providers: [] }; } };
const write = (c) => fs.writeFileSync(cfgPath, JSON.stringify(c), { mode: 0o600 });
const entry = (c, id) => { let e = c.providers.find((p) => p.id === id); if (!e) { e = { id }; c.providers.push(e); } return e; };
const flag = (name) => args[args.indexOf(name) + 1];
if (args[0] === '--version') { console.log('CodexBar 9.9.9'); process.exit(0); }
if (args[0] === 'config' && args[1] === 'providers') {
  console.log(JSON.stringify([
    { provider: 'claude', displayName: 'Claude', enabled: false, defaultEnabled: false, authentication: { supportsConfigAPIKey: true, supportsConfigCookieHeader: true, sourceModes: ['api','auto','cli','oauth','web'], environmentVariables: ['ANTHROPIC_ADMIN_KEY'], tokenAccounts: { title: 'Claude credentials', setupHint: 'sessionKey' } }, setup: { routes: [] } },
    { provider: 'codex', displayName: 'Codex', enabled: true, authentication: { supportsConfigAPIKey: false, supportsConfigCookieHeader: true, sourceModes: ['auto','web'] }, setup: { routes: [] } },
    { provider: 'copilot', displayName: 'Copilot', enabled: false, authentication: { supportsConfigAPIKey: true, loginCommand: 'codexbar config login --provider copilot', tokenAccounts: { title: 'GitHub accounts' } }, setup: { routes: [{ id: 'device-login', method: 'deviceCode', platforms: ['macOS','linux'] }] } },
  ]));
  process.exit(0);
}
if (args[0] === 'config' && (args[1] === 'enable' || args[1] === 'disable')) { const c = read(); entry(c, flag('--provider')).enabled = args[1] === 'enable'; write(c); console.log('{}'); process.exit(0); }
if (args[0] === 'config' && args[1] === 'set-api-key') {
  if (flag('--provider') === 'codex') { console.error('codex does not accept API keys'); process.exit(1); }
  const c = read(); const e = entry(c, flag('--provider')); e.apiKey = stdin.trim(); e.enabled = true; write(c); console.log('{}'); process.exit(0);
}
if (args[0] === 'config' && args[1] === 'set-cookie') { const c = read(); const e = entry(c, flag('--provider')); e.cookieHeader = stdin.trim(); e.cookieSource = 'manual'; e.enabled = true; write(c); console.log('{}'); process.exit(0); }
if (args[0] === 'config' && args[1] === 'clear-credential') { const c = read(); const e = entry(c, flag('--provider')); delete e.apiKey; delete e.cookieHeader; write(c); console.log('{"cleared":["apiKey"]}'); process.exit(0); }
if (args[0] === 'config' && args[1] === 'login') {
  console.log(JSON.stringify({ status: 'authorization_pending', userCode: 'ABCD-EFGH', verificationURI: 'https://github.com/login/device', expiresIn: 900 }));
  setTimeout(() => { const c = read(); entry(c, 'copilot').enabled = true; write(c); console.log(JSON.stringify({ status: 'authorized' })); process.exit(0); }, 300);
  return;
}
if (args[0] === 'usage') {
  const c = read();
  const defaults = { codex: true };
  const on = [...new Set([...Object.keys(defaults), ...c.providers.map((p) => p.id)])].filter((id) => c.providers.find((p) => p.id === id)?.enabled ?? defaults[id]);
  const pick = args.includes('--provider') ? [flag('--provider')] : on;
  const out = [];
  for (const id of pick) {
    const accounts = c.providers.find((p) => p.id === id)?.tokenAccounts?.accounts || [];
    const list = args.includes('--all-accounts') ? accounts : [accounts[0] || null];
    for (const account of list) {
      if (account && account.token.includes('bad')) { out.push({ provider: id, account: account.label, source: 'web', error: { kind: 'provider', code: 1, message: 'Unauthorized: sessionKey=sk-ant-sid01-SECRET rejected' } }); continue; }
      out.push({ provider: id, account: account ? account.label : undefined, source: 'web', status: { indicator: 'none', description: 'Operational' },
        usage: { primary: { usedPercent: 42, windowMinutes: 300, resetsAt: '2030-01-01T00:00:00Z' }, secondary: { usedPercent: 91, windowMinutes: 10080, resetsAt: '2030-01-03T00:00:00Z' }, tertiary: null,
          updatedAt: '2030-01-01T00:00:00Z', identity: cfgPath.includes('/accounts/') ? { loginMethod: 'Pro' } : { accountEmail: 'me@example.com', loginMethod: 'Max 5x' }, rawSecret: 'sk-ant-sid01-SHOULD-NOT-LEAK' },
        pace: { primary: { summary: 'On track' } } });
    }
  }
  console.log(JSON.stringify(out));
  process.exit(out.length && out.every((e) => e.error) ? 1 : 0);
}
console.error('unknown command ' + args.join(' '));
process.exit(1);
`);
await chmod(fake, 0o755);

const configPath = path.join(dir, 'state', 'codexbar', 'config.json');
process.env.AUTH_PASSWORD = 'dashboard-secret';
const cb = createCodexBar({ bin: fake, configPath, refreshMs: 60_000 });
assert.equal(await cb.prepare(), true);
assert.equal(cb.version, '9.9.9');

// Catalog: capabilities come from the CLI metadata, secrets never.
let list = await cb.providers();
const claude = list.find((p) => p.id === 'claude');
assert.equal(claude.supportsAccounts, true);
assert.equal(claude.supportsApiKey, true);
assert.equal(list.find((p) => p.id === 'copilot').deviceLogin, true);
assert.equal(list.find((p) => p.id === 'codex').supportsApiKey, false);
assert.equal(list.find((p) => p.id === 'codex').enabled, false, 'first run switches default-on providers off');
await cb.setEnabled('codex', true);

// API key goes in through stdin, never argv; the catalog only says "stored".
await cb.setApiKey('claude', '  sk-ant-admin01-KEY  ');
let calls = (await readFile(log, 'utf8')).trim().split('\n').map((line) => JSON.parse(line));
const setKey = calls.find((c) => c.args[1] === 'set-api-key');
assert.ok(!setKey.args.join(' ').includes('sk-ant-admin01-KEY'), 'secret must not be on the command line');
assert.equal(setKey.stdin, 'sk-ant-admin01-KEY');
assert.ok(calls.every((c) => c.leaked.length === 0), 'dashboard env (AUTH_*) must not reach the CLI');
assert.ok(calls.every((c) => c.config === configPath && c.home.startsWith(path.dirname(configPath))));
list = await cb.providers();
assert.equal(list.find((p) => p.id === 'claude').hasApiKey, true);
assert.ok(!JSON.stringify(list).includes('sk-ant-admin01-KEY'), 'catalog must not leak the key');
await assert.rejects(cb.setApiKey('codex', 'x'), /does not take an API key/);
await assert.rejects(cb.setCookie('claude', 'a\nb'), /single line/);
await assert.rejects(cb.setEnabled('../etc', true), /Unknown provider/);
await cb.clearCredential('claude', 'apiKey');
assert.equal((await cb.providers()).find((p) => p.id === 'claude').hasApiKey, false);

// Two Claude subscriptions as token accounts: written privately, manual cookie mode, labels unique.
await cb.addAccount('claude', { label: 'Personal', token: 'sk-ant-sid01-AAA' });
await cb.addAccount('claude', { label: 'Work', token: 'sk-ant-sid01-bad' });
await assert.rejects(cb.addAccount('claude', { label: 'work', token: 'x' }), /already exists/);
const mode = (await stat(configPath)).mode & 0o777;
assert.equal(mode, 0o600, 'CodexBar config must stay 0600');
const saved = JSON.parse(await readFile(configPath, 'utf8'));
const claudeEntry = saved.providers.find((p) => p.id === 'claude');
assert.equal(claudeEntry.tokenAccounts.accounts.length, 2);
assert.equal(claudeEntry.cookieSource, 'manual');
assert.equal(claudeEntry.enabled, true);
list = await cb.providers();
const accounts = list.find((p) => p.id === 'claude').accounts;
assert.deepEqual(accounts.map((a) => a.label), ['Personal', 'Work']);
assert.ok(!JSON.stringify(accounts).includes('sk-ant'), 'accounts list must not carry tokens');

// Usage: one --all-accounts call for Claude (2 accounts), the general call skips it; output is slimmed.
const usage = await cb.snapshot({ fresh: true });
const claudeRows = usage.providers.filter((e) => e.provider === 'claude');
assert.deepEqual(claudeRows.map((e) => e.account), ['Personal', 'Work']);
assert.equal(claudeRows[0].windows.length, 2);
assert.equal(claudeRows[0].windows[1].usedPercent, 91);
assert.equal(claudeRows[0].plan, 'Max 5x');
assert.equal(claudeRows[0].windows[0].pace.summary, 'On track');
assert.equal(claudeRows[0].email, 'me@example.com');
assert.match(claudeRows[1].error, /Unauthorized/);
assert.ok(!JSON.stringify(usage).includes('SECRET') && !JSON.stringify(usage).includes('SHOULD-NOT-LEAK'), 'usage must not leak secrets');
assert.equal(usage.providers.filter((e) => e.provider === 'codex').length, 1);

// Replace / remove account.
await cb.updateAccount('claude', accounts[1].id, { token: 'sk-ant-sid01-BBB', label: 'Work 2' });
await cb.removeAccount('claude', accounts[0].id);
list = await cb.providers();
assert.deepEqual(list.find((p) => p.id === 'claude').accounts.map((a) => a.label), ['Work 2']);
assert.equal(JSON.parse(await readFile(configPath, 'utf8')).providers.find((p) => p.id === 'claude').tokenAccounts.accounts[0].token, 'sk-ant-sid01-BBB');

// Device login: code surfaces, then authorized.
const { key } = await cb.startDeviceLogin('copilot');
await new Promise((resolve) => setTimeout(resolve, 150));
let login = cb.loginState(key);
assert.equal(login.userCode, 'ABCD-EFGH');
assert.equal(login.verificationURI, 'https://github.com/login/device');
await new Promise((resolve) => setTimeout(resolve, 500));
login = cb.loginState(key);
assert.equal(login.status, 'authorized');
assert.equal('child' in login, false);
await assert.rejects(cb.startDeviceLogin('claude'), /no device login/);

// Official sign-in: fake `script`, `claude` and `codex` that behave like the real ones (URL, code prompt, creds file).
const fakeScript = path.join(dir, 'script');
await writeFile(fakeScript, '#!/bin/sh\n# script -qfec "<command>" /dev/null\nexec sh -c "$2"\n');
const fakeClaude = path.join(dir, 'claude');
await writeFile(fakeClaude, `#!/usr/bin/env node
const fs = require('fs'); const path = require('path');
const args = process.argv.slice(2);
if (args[0] === 'auth' && args[1] === 'login') {
  process.stdout.write("If the browser didn't open, visit:\\r\\n\\u001b]8;;https://claude.ai/oauth/authorize?z-TEST\\u0007https://claude.ai/oauth/authorize?z-TEST\\u001b]8;;\\u0007\\r\\nPaste code here if prompted > ");
  process.stdin.on('data', (d) => {
    const code = String(d).trim();
    process.stdout.write('\\r\\nSigning in…\\r\\n');
    if (!code.startsWith('good#')) { process.stdout.write("Couldn't log in: That code wasn't accepted.\\r\\n"); process.exit(1); }
    fs.mkdirSync(path.join(process.env.HOME, '.claude'), { recursive: true });
    fs.writeFileSync(path.join(process.env.HOME, '.claude.json'), JSON.stringify({ oauthAccount: { accountUuid: 'u-1', emailAddress: code.slice(5) + '@example.com', organizationName: 'Org ' + code.slice(5) } }));
    fs.writeFileSync(path.join(process.env.HOME, '.claude', '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: 'sk-ant-oat01-SECRET', refreshToken: 'sk-ant-ort01-SECRET', expiresAt: Date.now() + 3600e3 } }));
    process.stdout.write('Login successful.\\r\\n'); process.exit(0);
  });
  return;
}
if (args[0] === 'auth' && args[1] === 'logout') { fs.rmSync(path.join(process.env.HOME, '.claude'), { recursive: true, force: true }); process.exit(0); }
process.exit(0);
`);
const fakeCodex = path.join(dir, 'codex');
await writeFile(fakeCodex, `#!/usr/bin/env node
const fs = require('fs'); const path = require('path');
if (process.argv[2] === 'login') {
  console.log('1. Open this link in your browser and sign in to your account\\n   https://auth.openai.com/codex/device\\n\\n2. Enter this one-time code (expires in 15 minutes)\\n   F4B7-8VPSY\\n');
  const claims = Buffer.from(JSON.stringify({ email: 'Codex@Example.com', 'https://api.openai.com/auth': { chatgpt_plan_type: 'plus' } })).toString('base64url');
  setTimeout(() => { fs.mkdirSync(process.env.CODEX_HOME, { recursive: true }); fs.writeFileSync(path.join(process.env.CODEX_HOME, 'auth.json'), JSON.stringify({ tokens: { access_token: 'x', id_token: 'h.' + claims + '.sig', refresh_token: 'SECRET-refresh' } })); process.exit(0); }, 300);
  return;
}
process.exit(0);
`);
for (const file of [fakeScript, fakeClaude, fakeCodex]) await chmod(file, 0o755);
const cb2 = createCodexBar({ bin: fake, configPath: path.join(dir, 'state2', 'codexbar', 'config.json'), claudeBin: fakeClaude, codexBin: fakeCodex, scriptBin: fakeScript });
await cb2.prepare();
let catalog2 = await cb2.providers();
assert.equal(catalog2.find((p) => p.id === 'claude').officialLogin, 'code');
assert.equal(catalog2.find((p) => p.id === 'codex').officialLogin, 'device');
assert.equal(catalog2.find((p) => p.id === 'copilot').officialLogin, null);
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(fn, ms = 4000) { const end = Date.now() + ms; while (Date.now() < end) { const v = await fn(); if (v) return v; await wait(50); } throw new Error('timeout'); }

// Claude: URL appears, a wrong code fails cleanly and leaves nothing behind.
let signin = await cb2.startOfficialLogin('claude');
await until(() => cb2.loginState(signin.key).status === 'waiting_code');
assert.equal(cb2.loginState(signin.key).url, 'https://claude.ai/oauth/authorize?z-TEST');
assert.throws(() => cb2.submitLoginCode(signin.key, 'two words'), /exactly as shown/);
cb2.submitLoginCode(signin.key, 'bad#code');
await until(() => cb2.loginState(signin.key).status === 'failed');
assert.match(cb2.loginState(signin.key).error, /wasn't accepted/);
assert.equal((await cb2.loginAccounts()).length, 0, 'failed sign-in leaves no account');

// Claude: right code → connected account, two of them, usage per account, no secrets anywhere.
for (const label of ['Personal', 'Work']) {
  signin = await cb2.startOfficialLogin('claude', label);
  await until(() => cb2.loginState(signin.key).status === 'waiting_code');
  cb2.submitLoginCode(signin.key, `good#${label.toLowerCase()}`);
  await until(() => cb2.loginState(signin.key).status === 'authorized');
}
let signed = await cb2.loginAccounts();
assert.deepEqual(signed.map((a) => [a.provider, a.label, a.connected]), [['claude', 'Personal', true], ['claude', 'Work', true]]);
assert.ok(signed[0].expiresAt > Date.now());
const home2 = path.join(dir, 'state2', 'codexbar', 'accounts', signed[0].id);
assert.equal((await stat(home2)).mode & 0o777, 0o700, 'account home is private');

// Codex: device code surfaces, approval finishes by itself.
signin = await cb2.startOfficialLogin('codex');
await until(() => cb2.loginState(signin.key).userCode === 'F4B7-8VPSY');
assert.equal(cb2.loginState(signin.key).url, 'https://auth.openai.com/codex/device');
await until(() => cb2.loginState(signin.key).status === 'authorized');
signed = await cb2.loginAccounts();
assert.equal(signed.filter((a) => a.provider === 'codex').length, 1);

catalog2 = await cb2.providers();
assert.equal(catalog2.find((p) => p.id === 'claude').loginAccounts.length, 2);
const snap2 = await cb2.snapshot({ fresh: true });
const claudeCards = snap2.providers.filter((e) => e.provider === 'claude');
assert.deepEqual(claudeCards.map((e) => e.account).sort(), ['Personal', 'Work']);
assert.ok(claudeCards.every((e) => e.loginAccountId && e.windows.length === 2));
assert.equal(snap2.providers.filter((e) => e.provider === 'codex').length, 1);
assert.ok(!JSON.stringify([snap2, catalog2]).includes('SECRET'), 'no tokens in API output');
// Identity comes from the provider CLI's own files even when CodexBar's usage JSON has no email.
assert.deepEqual(claudeCards.map((e) => [e.account, e.email, e.organization]).sort(), [['Personal', 'personal@example.com', 'Org personal'], ['Work', 'work@example.com', 'Org work']]);
const codexCard = snap2.providers.find((e) => e.provider === 'codex' && e.loginAccountId);
assert.equal(codexCard.email, 'codex@example.com');
assert.equal(codexCard.account, 'codex@example.com', 'unnamed account is called by its email');
assert.ok(claudeCards.every((e) => !e.duplicateOf));
const remembered = (await cb2.loginAccounts()).find((a) => a.label === 'Personal');
assert.equal(remembered.identity.email, 'personal@example.com', 'identity is remembered in account.json');
// The same login twice (browser still signed in to the first account) is flagged.
signin = await cb2.startOfficialLogin('claude', 'Again');
await until(() => cb2.loginState(signin.key).status === 'waiting_code');
cb2.submitLoginCode(signin.key, 'good#personal');
await until(() => cb2.loginState(signin.key).status === 'authorized');
const snapDup = await cb2.snapshot({ fresh: true });
assert.equal(snapDup.providers.find((e) => e.account === 'Again').duplicateOf, 'Personal');
await cb2.removeLoginAccount((await cb2.loginAccounts()).find((a) => a.label === 'Again').id);
const calls2 = (await readFile(log, 'utf8')).trim().split('\n').map((line) => JSON.parse(line)).filter((c) => c.config?.includes('accounts'));
assert.ok(calls2.length >= 3 && calls2.every((c) => c.home === path.dirname(c.config)), 'each account fetch uses its own home + config');

await cb2.renameLoginAccount(signed[0].id, 'Main');
await cb2.removeLoginAccount(signed[1].id);
signed = await cb2.loginAccounts();
assert.deepEqual(signed.filter((a) => a.provider === 'claude').map((a) => a.label), ['Main']);
await assert.rejects(cb2.removeLoginAccount('../../etc'), /not found/);

// Everything CodexBar reports is mapped through an allow-list: rich fields survive, ids and secrets do not.
const rich = cb._internals.entryView({
  provider: 'codex', account: 'Main', source: 'oauth', version: '0.99.0',
  status: { indicator: 'minor', description: 'Degraded', updatedAt: '2030-01-01T00:00:00Z', url: 'https://status.openai.com/' },
  rateWindowLabels: { primary: '5h limit' },
  usage: {
    primary: { usedPercent: 80, windowMinutes: 300, resetsAt: '2030-01-01T05:00:00Z' },
    secondary: { usedPercent: 10, windowMinutes: 10080, resetsAt: '2030-01-07T00:00:00Z', isSyntheticPlaceholder: false },
    extraRateWindows: [{ id: 'opus', title: 'Opus weekly', window: { usedPercent: 33, windowMinutes: 10080, resetsAt: '2030-01-07T00:00:00Z' }, usageKnown: true }],
    providerCost: { used: 3.5, limit: 50, currencyCode: 'EUR', period: 'Monthly', updatedAt: '2030-01-01T00:00:00Z' },
    details: [{ title: 'Limit Reset Credits', rows: [{ label: 'Available', value: '2 available', progress: { used: 1, total: 4 }, severity: 'warning' }], chart: { kind: 'bars', title: 'Daily', points: [{ label: 'Mon', value: 3 }] } }],
    codexResetCredits: { availableCount: 2, updatedAt: '2030-01-01T00:00:00Z', credits: [{ id: 'codex-reset-credit-v1-SECRETID', reset_type: 'weekly', status: 'available', granted_at: '2030-01-01T00:00:00Z', expires_at: '2030-01-09T00:00:00Z', title: 'Weekly reset' }] },
    identity: { accountEmail: 'Main@Example.com', accountOrganization: 'Acme', loginMethod: 'pro', accountID: 'acct-SECRETID' },
    subscriptionRenewsAt: '2030-02-01T00:00:00Z', updatedAt: '2030-01-01T00:00:00Z', dataConfidence: 'exact',
  },
  pace: { primary: { stage: 'ahead', deltaPercent: 30, expectedUsedPercent: 50, willLastToReset: false, etaSeconds: 3600, summary: '30% in deficit' } },
  credits: { remaining: 112.4, events: [{ id: 'evt-SECRETID', date: '2030-01-01T00:00:00Z', service: 'CLI', creditsUsed: 5 }], updatedAt: '2030-01-01T00:00:00Z' },
  resetCredits: { available: 2, nextExpiresAt: '2030-01-09T00:00:00Z' },
  openaiDashboard: { signedInEmail: 'main@example.com', accountID: 'acct-SECRETID', codeReviewRemainingPercent: 70, creditsPurchaseURL: 'javascript:alert(1)', dailyBreakdown: [{ day: '2030-01-01', totalCreditsUsed: 5, services: [{ service: 'CLI', creditsUsed: 5 }] }], creditEvents: [], updatedAt: '2030-01-01T00:00:00Z' },
});
assert.deepEqual(rich.windows.map((w) => [w.id, w.label, w.usedPercent]), [['primary', '5h limit', 80], ['secondary', null, 10], ['x-opus', 'Opus weekly', 33]]);
assert.equal(rich.windows[0].pace.willLastToReset, false);
assert.equal(rich.windows[0].pace.etaSeconds, 3600);
assert.deepEqual([rich.email, rich.organization, rich.plan, rich.confidence], ['main@example.com', 'Acme', 'pro', 'exact']);
assert.equal(rich.resetCredits.available, 2);
assert.equal(rich.resetCredits.list[0].expiresAt, '2030-01-09T00:00:00Z');
assert.equal(rich.cost.currency, 'EUR');
assert.equal(rich.details[0].rows[0].severity, 'warning');
assert.equal(rich.details[0].chart.points.length, 1);
assert.equal(rich.openai.codeReviewRemainingPercent, 70);
assert.equal(rich.openai.purchaseUrl, null, 'only https links pass');
assert.equal(rich.status.url, 'https://status.openai.com/');
assert.equal(rich.manageUrl, 'https://chatgpt.com/codex/settings/usage');
assert.equal(rich.credits.events.length, 1);
assert.ok(!JSON.stringify(rich).includes('SECRETID'), 'account and credit ids never leave the server');

// Error text is scrubbed of anything token-shaped.
assert.equal(cb._internals.cleanError('bad sessionKey=sk-ant-sid01-XYZ; token=abc'), 'bad sessionKey=…; token=…');

// Missing binary: disabled gracefully.
const missing = createCodexBar({ bin: path.join(dir, 'nope'), configPath: path.join(dir, 'x', 'config.json') });
assert.equal(await missing.prepare(), false);
await assert.rejects(missing.snapshot(), /not found/);

// Optional: real binary smoke (local only, never in CI).
if (process.env.CODEXBAR_REAL) {
  const real = createCodexBar({ bin: process.env.CODEXBAR_REAL, configPath: path.join(dir, 'real', 'config.json') });
  assert.equal(await real.prepare(), true);
  let providers = await real.providers();
  assert.ok(providers.length > 50, 'real catalog lists the providers');
  const c = providers.find((p) => p.id === 'claude');
  assert.ok(c.supportsAccounts && c.supportsCookie && c.supportsApiKey);
  await real.addAccount('claude', { label: 'Test', token: 'sk-ant-sid01-fake' });
  assert.equal(providers.filter((p) => p.enabled).length, 0, 'fresh config: nothing on');
  const snap = await real.snapshot({ fresh: true });
  assert.equal(snap.providers.length, 1);
  assert.equal(snap.providers[0].account, 'Test');
  assert.ok(snap.providers[0].error, 'fake credential gives an error, not a crash');
  console.log(`real codexbar ${real.version}: ${providers.length} providers, claude error: ${snap.providers[0].error.slice(0, 80)}`);
}

await rm(dir, { recursive: true, force: true });
console.log('codexbar-test ok');
