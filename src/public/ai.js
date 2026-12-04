// AI Usage window (CodexBar): Usage, Performance, Events, Accounts and Options tabs, the desktop gadget,
// the tray glyph and notifications. Loaded by app.js, which hands over its helpers.

export function setupAi(ctx, core) {
  const { $, $$, api, timeAgo, state, prefs, savePrefs, openWindow, win, isOpen, balloon } = ctx;
  const { escapeHtml } = core;
  const attr = escapeHtml;

  const ai = {
    tab: 'usage', usage: null, providers: null, selected: null, filter: '', login: null, signin: null, signinTab: null, busy: false, timer: null,
    history: null, historyHours: 24, historyAt: 0, spark: null, sparkAt: 0, perfAccount: 'all', events: null, open: new Set(),
  };
  const AI_FEATURED = ['claude', 'codex', 'copilot'];
  const p = () => core.aiPrefs();

  /* ------------------------------------------------------------ window + tabs */

  async function openAi(tab) {
    if (!state.aiEnabled) return;
    openWindow('ai');
    aiTab(tab || ai.tab);
    if (!ai.usage) $('#aiUsage').innerHTML = '<div class="ai-empty">Asking CodexBar… (the first fetch can take a few seconds)</div>';
    await Promise.all([loadAiUsage(), loadAiProviders()]);
  }

  function aiTab(name) {
    ai.tab = name;
    $$('[data-ai-tab]').forEach((tab) => tab.classList.toggle('active', tab.dataset.aiTab === name));
    $$('[data-ai-page]').forEach((page) => { page.hidden = page.dataset.aiPage !== name; });
    if (name === 'performance') loadHistory();
    if (name === 'events') loadEvents();
    if (name === 'options') renderOptions();
    if (name === 'usage') loadSpark();
  }

  function aiSetStatus(text, error = false) {
    const node = $('#aiStatus');
    node.textContent = text;
    node.classList.toggle('error', error);
  }

  /* ------------------------------------------------------------ data */

  async function loadAiUsage(fresh = false) {
    try {
      if (fresh) aiSetStatus('Refreshing…');
      ai.usage = await api(`/api/admin/ai/usage${fresh ? '?fresh=1' : ''}`);
      renderEverywhere();
      if (ai.usage.refreshing) setTimeout(() => loadAiUsage(), 4000);
      feed.poll(ai.usage.lastEventId);
    } catch (error) {
      aiSetStatus(error.message, true);
    }
  }

  async function loadAiProviders(fresh = false) {
    try {
      const data = await api(`/api/admin/ai/providers${fresh ? '?fresh=1' : ''}`);
      ai.providers = data.providers || [];
      $('#aiVersion').textContent = data.version ? `CodexBar ${data.version}` : '';
      if (!ai.selected) ai.selected = ai.providers.find((item) => item.enabled || item.loginAccounts.length)?.id || 'claude';
      renderAiProviders();
    } catch (error) {
      $('#aiProviderDetail').innerHTML = `<div class="ai-empty error">⚠️ ${escapeHtml(error.message)}</div>`;
    }
  }

  async function loadSpark(force = false) {
    if (!force && ai.spark && Date.now() - ai.sparkAt < 5 * 60 * 1000) return;
    try {
      const data = await api('/api/admin/ai/history?hours=24');
      ai.spark = data;
      ai.sparkAt = Date.now();
      if (isOpen('ai') && ai.tab === 'usage') renderAiUsage();
    } catch { /* sparklines are a nicety */ }
  }

  async function loadHistory(force = false) {
    if (!force && ai.history && ai.history.hours === ai.historyHours && Date.now() - ai.historyAt < 60 * 1000) { renderPerformance(); return; }
    $('#aiPerf').innerHTML = ai.history ? $('#aiPerf').innerHTML : '<div class="ai-empty">Loading history…</div>';
    try {
      const data = await api(`/api/admin/ai/history?hours=${ai.historyHours}`);
      ai.history = { ...data, hours: ai.historyHours };
      ai.historyAt = Date.now();
      renderPerformance();
    } catch (error) {
      $('#aiPerf').innerHTML = `<div class="ai-empty error">⚠️ ${escapeHtml(error.message)}</div>`;
    }
  }

  async function loadEvents() {
    try {
      const data = await api('/api/admin/ai/events?after=0&limit=300');
      ai.events = data.events || [];
      renderEvents();
    } catch (error) {
      $('#aiEvents').innerHTML = `<div class="ai-empty error">⚠️ ${escapeHtml(error.message)}</div>`;
    }
  }

  const sparkKey = (entry, window) => `${entry.loginAccountId || `${entry.provider}:${entry.account || entry.email || 'default'}`}|${window.id || window.slot}`;
  const cardKey = (entry) => entry.loginAccountId || `${entry.provider}:${entry.account || entry.email || 'default'}`;

  /* ------------------------------------------------------------ Usage tab */

  function renderSummary(list) {
    const pick = core.tightest(ai.usage);
    const broken = list.filter((entry) => entry.error);
    if (broken.length) {
      return `<div class="ai-summary bad"><span class="ai-summary-icon">⛔</span><div><b>${broken.length === 1 ? `${escapeHtml(broken[0].name)} · ${escapeHtml(core.accountTitle(broken[0]))} needs attention` : `${broken.length} accounts need attention`}</b><span>Usage cannot be read until the sign-in is fixed.</span></div></div>`;
    }
    if (!pick) return '';
    const { entry, window } = pick;
    const pace = core.paceText(window);
    const tone = pace?.tone === 'bad' || window.usedPercent >= 90 ? 'bad' : window.usedPercent >= 75 || pace?.tone === 'warn' ? 'warn' : 'good';
    const icon = { bad: '⚠️', warn: '🟡', good: '✅' }[tone];
    const headline = tone === 'good'
      ? `Plenty of room on all ${list.length} account${list.length === 1 ? '' : 's'}`
      : `Tightest: ${entry.name} · ${core.accountTitle(entry)} · ${core.windowName(window)} at ${Math.round(window.usedPercent)}%`;
    const detail = tone === 'good'
      ? `Highest is ${entry.name} · ${core.accountTitle(entry)} · ${core.windowName(window)} at ${Math.round(window.usedPercent)}%, ${core.resetText(window, p().resetStyle)}.`
      : `${pace ? `${pace.text} (${core.resetText(window, p().resetStyle)}).` : `${core.resetText(window, p().resetStyle).replace(/^r/, 'R')}.`}`;
    return `<div class="ai-summary ${tone}"><span class="ai-summary-icon">${icon}</span><div><b>${escapeHtml(headline)}</b><span>${escapeHtml(detail)}</span></div></div>`;
  }

  function windowRow(entry, window, prefs) {
    if (window.synthetic) {
      return `<div class="ai-row idle"><span class="ai-row-name">${escapeHtml(core.windowName(window))}</span><span class="ai-row-idle">No active session · starts with your next message</span></div>`;
    }
    const pace = core.paceText(window);
    const series = ai.spark?.series?.find((item) => item.key === sparkKey(entry, window));
    const nowSec = Math.floor(Date.now() / 1000);
    const spark = series ? core.sparkline(series.points, { since: ai.spark.since, now: nowSec }) : '';
    const sparkTitle = spark ? core.sparkSpanText(series.points, ai.spark.since, nowSec) : '';
    const absolute = window.resetsAt ? new Date(window.resetsAt).toLocaleString() : window.resetDescription || '';
    const quota = window.quotaLimit ? ` · ${Math.round((window.quotaLimit * (window.usedPercent || 0)) / 100)} / ${window.quotaLimit}${window.quotaUnit ? ` ${window.quotaUnit}` : ''}` : '';
    return `<div class="ai-row">
      <span class="ai-row-name" title="${attr(core.windowSpan(window) ? `${core.windowSpan(window)} window` : '')}">${escapeHtml(core.windowName(window))}</span>
      ${core.meter(window.usedPercent, { expected: window.pace?.expectedUsedPercent, show: prefs.bars })}
      <span class="ai-row-pct">${escapeHtml(core.percentText(window.usedPercent, prefs.bars))}</span>
      <span class="ai-row-sub"><span class="ai-row-text">${pace ? `<span class="ai-pace ${pace.tone}">${escapeHtml(pace.text)}</span>` : ''}<span class="ai-reset" title="${attr(absolute)}">${escapeHtml(core.resetText(window, prefs.resetStyle))}${escapeHtml(quota)}</span></span>${spark ? `<span class="ai-spark-wrap" title="${attr(sparkTitle)}">${spark}</span>` : ''}</span>
    </div>`;
  }

  function bonusBlock(entry) {
    const credits = entry.resetCredits;
    if (!credits || (!credits.available && !credits.list?.length)) return '';
    const n = credits.available || 0;
    const next = credits.nextExpiresAt ? ` · next expires ${core.dateText(credits.nextExpiresAt)} (${core.duration((Date.parse(credits.nextExpiresAt) - Date.now()) / 1000)})` : '';
    const list = (credits.list || []).filter((credit) => credit.status === 'available').slice(0, 5)
      .map((credit) => `<li>${escapeHtml(credit.title || 'Limit reset')}${credit.expiresAt ? ` <small>until ${escapeHtml(core.dateText(credit.expiresAt))}</small>` : ''}</li>`).join('');
    const where = entry.provider === 'claude' ? 'claude.ai' : entry.provider === 'codex' ? 'ChatGPT' : entry.name;
    return `<div class="ai-bonus ${n ? '' : 'none'}"><span class="ai-bonus-icon">🎁</span><div class="ai-bonus-body"><div><b>${n ? `${n} bonus reset${n === 1 ? '' : 's'} available` : 'No bonus resets left'}</b>${escapeHtml(next)}</div>
      ${list ? `<ul>${list}</ul>` : ''}
      ${n && entry.manageUrl ? `<div class="ai-bonus-act"><a class="xp-button small" href="${attr(entry.manageUrl)}" target="_blank" rel="noreferrer">Use one on ${escapeHtml(where)} ↗</a><small>You redeem it on ${escapeHtml(where)}; CodexBar only reads the count.</small></div>` : ''}</div></div>`;
  }

  function moneyBlock(entry) {
    const parts = [];
    const c = entry.cost;
    if (c && (c.limit || c.used)) {
      const pct = c.limit ? (c.used / c.limit) * 100 : null;
      parts.push(`<div class="ai-money-row"><span>${escapeHtml(entry.provider === 'claude' ? 'Extra usage' : 'Spend')}${c.period ? ` <small>${escapeHtml(c.period)}</small>` : ''}</span>${pct != null ? core.meter(pct, { small: true }) : ''}<b>${escapeHtml(core.money(c.used ?? 0, c.currency))}${c.limit ? ` / ${escapeHtml(core.money(c.limit, c.currency))}` : ''}</b>${c.resetsAt ? `<small>resets ${escapeHtml(core.dateText(c.resetsAt))}</small>` : ''}</div>`);
    }
    if (c?.balance != null) parts.push(`<div class="ai-money-row"><span>Balance</span><b>${escapeHtml(core.money(c.balance, c.currency))}</b></div>`);
    const cr = entry.credits;
    if (cr?.limit?.limit) {
      parts.push(`<div class="ai-money-row"><span>${escapeHtml(cr.limit.title || 'Credits')}</span>${core.meter((cr.limit.used / cr.limit.limit) * 100, { small: true })}<b>${escapeHtml(String(Math.round(cr.limit.remaining ?? 0)))} left</b>${cr.limit.resetsAt ? `<small>resets ${escapeHtml(core.dateText(cr.limit.resetsAt))}</small>` : ''}</div>`);
    } else if (cr?.remaining != null) {
      parts.push(`<div class="ai-money-row"><span>Credits</span><b>${escapeHtml(cr.remaining.toFixed(cr.remaining < 100 ? 2 : 0))} left</b></div>`);
    }
    const o = entry.openai;
    if (o?.codeReviewRemainingPercent != null) parts.push(`<div class="ai-money-row"><span>Code review</span>${core.meter(100 - o.codeReviewRemainingPercent, { small: true })}<b>${Math.round(o.codeReviewRemainingPercent)}% left</b></div>`);
    if (entry.subscriptionRenewsAt) parts.push(`<div class="ai-money-row"><span>Plan</span><b>renews ${escapeHtml(core.dateText(entry.subscriptionRenewsAt))}</b></div>`);
    else if (entry.subscriptionExpiresAt) parts.push(`<div class="ai-money-row"><span>Plan</span><b>ends ${escapeHtml(core.dateText(entry.subscriptionExpiresAt))}</b></div>`);
    return parts.length ? `<div class="ai-money">${parts.join('')}</div>` : '';
  }

  function miniBars(points, unit = '') {
    if (!points?.length) return '';
    const max = Math.max(...points.map((point) => point.value), 1);
    const w = 6;
    const h = 34;
    const bars = points.map((point, i) => { const bh = Math.max(1, (point.value / max) * (h - 2)); return `<rect x="${i * (w + 1)}" y="${(h - bh).toFixed(1)}" width="${w}" height="${bh.toFixed(1)}"><title>${escapeHtml(point.label)}: ${escapeHtml(String(Math.round(point.value * 100) / 100))}${escapeHtml(unit)}</title></rect>`; }).join('');
    return `<svg class="ai-minibars" viewBox="0 0 ${points.length * (w + 1)} ${h}" height="${h}" preserveAspectRatio="none">${bars}</svg>`;
  }

  function detailsBlock(entry) {
    const out = [];
    for (const section of entry.details || []) {
      if (entry.resetCredits && /reset credit/i.test(section.title || '')) continue; // shown in the bonus block
      const rows = section.rows.map((row) => `<div class="ai-detail-row ${row.severity || ''}"><span>${escapeHtml(row.label)}</span>${row.progress ? core.meter((row.progress.used / row.progress.total) * 100, { small: true, expected: row.progress.expectedUsed != null ? (row.progress.expectedUsed / row.progress.total) * 100 : null }) : ''}<b>${escapeHtml(row.value)}</b>${row.secondary ? `<small>${escapeHtml(row.secondary)}</small>` : ''}</div>`).join('');
      const chart = section.chart ? `<div class="ai-chart"><small>${escapeHtml(section.chart.title || '')}</small>${miniBars(section.chart.points, section.chart.unit ? ` ${section.chart.unit}` : '')}</div>` : '';
      if (rows || chart) out.push(`<div class="ai-section">${section.title ? `<div class="ai-section-title">${escapeHtml(section.title)}</div>` : ''}${rows}${chart}</div>`);
    }
    const daily = entry.openai?.daily;
    if (daily?.length) out.push(`<div class="ai-section"><div class="ai-section-title">Credits used per day</div>${miniBars(daily.map((day) => ({ label: day.day, value: day.total })), ' credits')}</div>`);
    return out.join('');
  }

  // Every field CodexBar gave us for this account, as an XP property sheet.
  function propertySheet(entry) {
    const rows = [];
    const add = (label, value) => { if (value != null && value !== '') rows.push(`<tr><th>${escapeHtml(label)}</th><td>${escapeHtml(value)}</td></tr>`); };
    add('Provider', entry.name);
    add('Account', entry.account);
    add('Email', entry.email);
    add('Organization', entry.organization);
    add('Plan', entry.plan);
    add('Data source', entry.source);
    add('Provider CLI', entry.cliVersion);
    add('Confidence', entry.confidence);
    add('Measured', entry.updatedAt ? new Date(entry.updatedAt).toLocaleString() : null);
    for (const window of entry.windows || []) {
      add(`${core.windowName(window)} · used`, window.usedPercent != null ? `${window.usedPercent}%` : null);
      add(`${core.windowName(window)} · window`, core.windowSpan(window));
      add(`${core.windowName(window)} · resets`, window.resetsAt ? new Date(window.resetsAt).toLocaleString() : window.resetDescription);
      if (window.pace) {
        add(`${core.windowName(window)} · pace`, window.pace.summary);
        add(`${core.windowName(window)} · expected by now`, window.pace.expectedUsedPercent != null ? `${Math.round(window.pace.expectedUsedPercent)}%` : null);
        add(`${core.windowName(window)} · runs out in`, window.pace.etaSeconds != null ? core.duration(window.pace.etaSeconds) : null);
        add(`${core.windowName(window)} · run-out chance`, window.pace.runOutProbability != null ? `${Math.round(window.pace.runOutProbability * 100)}%` : null);
      }
      if (window.quotaLimit) add(`${core.windowName(window)} · allowance`, `${window.quotaLimit} ${window.quotaUnit || ''}`);
    }
    if (entry.resetCredits) add('Bonus resets', `${entry.resetCredits.available} available${entry.resetCredits.nextExpiresAt ? `, next expires ${new Date(entry.resetCredits.nextExpiresAt).toLocaleString()}` : ''}`);
    for (const credit of entry.resetCredits?.list || []) add(`Reset credit (${credit.status || '?'})`, `${credit.title || 'Limit reset'}${credit.expiresAt ? ` · expires ${new Date(credit.expiresAt).toLocaleString()}` : ''}${credit.redeemedAt ? ` · used ${new Date(credit.redeemedAt).toLocaleString()}` : ''}`);
    if (entry.cost) add('Spend', `${core.money(entry.cost.used ?? 0, entry.cost.currency)}${entry.cost.limit ? ` of ${core.money(entry.cost.limit, entry.cost.currency)}` : ''}${entry.cost.period ? ` (${entry.cost.period})` : ''}`);
    if (entry.cost?.personalUsed != null) add('Spend · yours', core.money(entry.cost.personalUsed, entry.cost.currency));
    if (entry.credits?.remaining != null) add('Credits left', String(entry.credits.remaining));
    for (const event of entry.credits?.events || entry.openai?.events || []) add(`Credits · ${new Date(event.date).toLocaleDateString()}`, `${event.creditsUsed} (${event.service || '?'})`);
    if (entry.openai?.purchaseUrl) add('Buy credits', entry.openai.purchaseUrl);
    add('Plan renews', entry.subscriptionRenewsAt ? new Date(entry.subscriptionRenewsAt).toLocaleDateString() : null);
    add('Plan ends', entry.subscriptionExpiresAt ? new Date(entry.subscriptionExpiresAt).toLocaleDateString() : null);
    for (const section of entry.details || []) for (const row of section.rows) add(`${section.title ? `${section.title} · ` : ''}${row.label}`, `${row.value}${row.secondary ? ` (${row.secondary})` : ''}`);
    if (entry.status) add('Provider status', `${entry.status.description || entry.status.indicator}${entry.status.updatedAt ? ` · ${new Date(entry.status.updatedAt).toLocaleString()}` : ''}`);
    add('Diagnostic', entry.diagnostic);
    return `<table class="ai-props"><tbody>${rows.join('')}</tbody></table>
      <div class="ai-inline"><button type="button" class="xp-button small" data-ai-copyjson="${attr(cardKey(entry))}">Copy as JSON</button>${entry.status?.url ? ` <a class="xp-button small" href="${attr(entry.status.url)}" target="_blank" rel="noreferrer">Status page ↗</a>` : ''}${entry.manageUrl ? ` <a class="xp-button small" href="${attr(entry.manageUrl)}" target="_blank" rel="noreferrer">Usage settings ↗</a>` : ''}${entry.openai?.purchaseUrl ? ` <a class="xp-button small" href="${attr(entry.openai.purchaseUrl)}" target="_blank" rel="noreferrer">Buy credits ↗</a>` : ''}</div>`;
  }

  function aiCard(entry) {
    const prefsNow = p();
    const title = core.accountTitle(entry);
    const ident = [entry.email && entry.email !== title ? entry.email : null, entry.organization].filter(Boolean);
    const key = cardKey(entry);
    const head = `<legend><img class="inline-icon" src="${attr(core.providerIcon(entry.provider))}" alt="" onerror="this.remove()" /> ${escapeHtml(entry.name)} <small>· ${escapeHtml(title)}</small>${entry.plan ? `<span class="ai-plan">${escapeHtml(entry.plan)}</span>` : ''}</legend>`;
    const identity = ident.length ? `<div class="ai-ident">${escapeHtml(ident.join(' · '))}</div>` : '';
    const dup = entry.duplicateOf ? `<div class="ai-warnline">⚠️ Same login as “${escapeHtml(entry.duplicateOf)}”. Sign out of the provider in your browser (or use a private window) before adding the other account.</div>` : '';
    if (entry.error) {
      return `<fieldset class="ai-card error" data-card="${attr(key)}">${head}${identity}<div class="ai-error">⚠️ ${escapeHtml(entry.error)}</div>
        <button type="button" class="xp-button small" data-ai-fix="${attr(entry.provider)}">Fix sign-in…</button></fieldset>`;
    }
    const outage = entry.status?.indicator && entry.status.indicator !== 'none' ? `<div class="ai-outage">🚧 ${escapeHtml(entry.status.description || 'Provider incident')}${entry.status.url ? ` · <a href="${attr(entry.status.url)}" target="_blank" rel="noreferrer">status page</a>` : ''}</div>` : '';
    const rows = (entry.windows || []).map((window) => windowRow(entry, window, prefsNow)).join('');
    const statusLight = !entry.status ? '' : entry.status.indicator === 'none' ? '🟢' : entry.status.indicator === 'minor' ? '🟡' : '🔴';
    const foot = `<div class="ai-foot"><span>${statusLight ? `<span title="${attr(entry.status?.description || '')}">${statusLight}</span> ` : ''}${entry.source ? `via ${escapeHtml(entry.source)}` : ''}${entry.updatedAt ? ` · measured ${escapeHtml(timeAgo(Date.parse(entry.updatedAt)))}` : ''}</span>
      <span><button type="button" class="link-button" data-ai-history="${attr(key)}">📈 History</button></span></div>`;
    const more = `<details class="ai-more" data-ai-more="${attr(key)}" ${ai.open.has(key) ? 'open' : ''}><summary>All data</summary>${propertySheet(entry)}</details>`;
    return `<fieldset class="ai-card" data-card="${attr(key)}">${head}${identity}${dup}${outage}${rows || '<div class="hint">No quota windows reported.</div>'}
      ${bonusBlock(entry)}${moneyBlock(entry)}${detailsBlock(entry)}${foot}${more}</fieldset>`;
  }

  function renderAiUsage() {
    const data = ai.usage || {};
    const list = data.providers || [];
    const box = $('#aiUsage');
    if (!data.enabledCount) {
      box.innerHTML = `<div class="ai-empty"><strong>No AI subscriptions connected yet.</strong><span>Sign in to Claude, ChatGPT or any other provider in the Accounts tab.</span>
        <button type="button" class="xp-button" data-ai-goto="accounts">Connect an account…</button></div>`;
    } else if (!list.length) {
      box.innerHTML = `<div class="ai-empty error">⚠️ ${escapeHtml(data.error || (data.refreshing ? 'Reading usage…' : 'CodexBar returned nothing.'))}</div>`;
    } else {
      const scroll = box.scrollTop;
      box.innerHTML = `${renderSummary(list)}<div class="ai-cards">${list.map(aiCard).join('')}</div>`;
      box.scrollTop = scroll;
    }
    const errors = list.filter((entry) => entry.error).length;
    aiSetStatus(`${list.length} account${list.length === 1 ? '' : 's'}${errors ? ` · ${errors} with errors` : ''} · updated ${data.updatedAt ? timeAgo(Date.parse(data.updatedAt)) : 'never'}${data.refreshing ? ' · refreshing…' : ''} · server checks every 5 min`, Boolean(errors && errors === list.length));
  }

  /* ------------------------------------------------------------ Performance tab */

  function renderPerformance() {
    const box = $('#aiPerf');
    const data = ai.history;
    if (!data) return;
    const accounts = new Map();
    for (const series of data.series) {
      const id = series.accountId || `${series.provider}:${series.account}`;
      if (!accounts.has(id)) accounts.set(id, { id, label: `${series.name} · ${series.account}`, series: [] });
      accounts.get(id).series.push(series);
    }
    const options = [`<option value="all">All accounts</option>`, ...[...accounts.values()].map((account) => `<option value="${attr(account.id)}" ${ai.perfAccount === account.id ? 'selected' : ''}>${escapeHtml(account.label)}</option>`)].join('');
    const ranges = [[24, '24 hours'], [168, '7 days'], [720, '30 days']].map(([hours, label]) => `<button type="button" class="xp-button small ${ai.historyHours === hours ? 'pressed' : ''}" data-ai-range="${hours}">${label}</button>`).join('');
    const toolbar = `<div class="tm-toolbar"><label>Account <select class="xp-input" data-ai-perf-account>${options}</select></label><span class="tm-ranges">${ranges}</span></div>`;
    const shown = [...accounts.values()].filter((account) => ai.perfAccount === 'all' || account.id === ai.perfAccount);
    if (!shown.length) {
      box.innerHTML = `${toolbar}<div class="ai-empty"><strong>No history yet.</strong><span>The server records every reading (every 5 minutes, even with no browser open). Come back in a little while.</span></div>`;
      return;
    }
    const live = new Map();
    for (const entry of ai.usage?.providers || []) for (const window of entry.windows || []) live.set(sparkKey(entry, window), window);
    const panels = shown.map((account) => {
      const graphs = account.series.sort((a, b) => (a.minutes || 0) - (b.minutes || 0)).map((series) => {
        const now = live.get(series.key);
        const current = now?.usedPercent ?? series.points.at(-1)?.[1];
        const peak = Math.max(...series.points.map((point) => point[1]));
        const meta = [`Now ${Math.round(current ?? 0)}%`, `Peak ${Math.round(peak)}%`, `${series.resets.length} reset${series.resets.length === 1 ? '' : 's'}`, now ? core.resetText(now, p().resetStyle) : ''].filter(Boolean).join(' · ');
        return `<div class="tm-panel">
          <fieldset class="tm-box"><legend>${escapeHtml(series.title)}</legend>${core.ledGauge(current)}</fieldset>
          <fieldset class="tm-box tm-wide"><legend>${escapeHtml(series.title)} usage history</legend>${core.historyGraph(series, { since: data.since, now: Math.floor(Date.now() / 1000) })}<div class="tm-meta">${escapeHtml(meta)}</div></fieldset>
        </div>`;
      }).join('');
      return `<section class="tm-account"><h4><img class="inline-icon" src="${attr(core.providerIcon(account.series[0].provider))}" alt="" onerror="this.remove()" /> ${escapeHtml(account.label)}</h4>${graphs}</section>`;
    }).join('');
    box.innerHTML = `${toolbar}${panels}<div class="tm-legend"><span class="tm-key line"></span> used % <span class="tm-key reset"></span> quota reset <span class="tm-key warn"></span> 90 %</div>`;
  }

  /* ------------------------------------------------------------ Events tab */

  const LEVEL_ICON = { info: 'ℹ️', warning: '⚠️', error: '⛔' };
  function renderEvents() {
    const box = $('#aiEvents');
    const list = [...(ai.events || [])].reverse();
    const prefsNow = p();
    const notifyState = !('Notification' in window) ? 'not supported by this browser'
      : prefsNow.notify && Notification.permission === 'granted' ? 'on' : Notification.permission === 'denied' ? 'blocked in the browser' : 'off';
    const head = `<div class="ai-events-head"><span>${list.length} event${list.length === 1 ? '' : 's'} recorded by the server · desktop notifications ${escapeHtml(notifyState)}</span><button type="button" class="xp-button small" data-ai-goto="options">Notification options…</button></div>`;
    if (!list.length) {
      box.innerHTML = `${head}<div class="ai-empty"><strong>Nothing happened yet.</strong><span>Limit warnings, resets, bonus resets and sign-in problems will be listed here.</span></div>`;
      return;
    }
    box.innerHTML = `${head}<table class="ai-events"><thead><tr><th>Type</th><th>Date</th><th>Time</th><th>Source</th><th>Description</th></tr></thead><tbody>${list.map((event) => {
      const at = new Date(event.at);
      return `<tr class="lvl-${attr(event.level)}"><td>${LEVEL_ICON[event.level] || 'ℹ️'} ${escapeHtml({ info: 'Information', warning: 'Warning', error: 'Error' }[event.level] || event.level)}</td>
        <td>${escapeHtml(at.toLocaleDateString())}</td><td>${escapeHtml(at.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' }))}</td>
        <td>${escapeHtml(`${event.name || event.provider}${event.account ? ` · ${event.account}` : ''}`)}</td>
        <td><b>${escapeHtml(event.title.replace(/^.*?: /, ''))}</b> ${escapeHtml(event.body || '')}${event.link ? ` <a href="${attr(event.link)}" target="_blank" rel="noreferrer">↗</a>` : ''}</td></tr>`;
    }).join('')}</tbody></table>`;
  }

  /* ------------------------------------------------------------ Options tab */

  function renderOptions() {
    const o = p();
    const supported = 'Notification' in window;
    const permission = supported ? Notification.permission : 'unsupported';
    const permissionText = !supported ? '❌ This browser cannot show notifications.'
      : !window.isSecureContext ? '❌ Notifications need the dashboard on https.'
        : permission === 'granted' ? '✔ Allowed by the browser.'
          : permission === 'denied' ? '⛔ Blocked: allow notifications for this site in the browser settings (padlock icon).'
            : 'The browser will ask for permission.';
    const check = (path, label, hint = '') => {
      const [group, key] = path.split('.');
      const on = key ? o[group][key] : o[group];
      return `<label class="checkbox"><input type="checkbox" data-ai-opt="${attr(path)}" ${on ? 'checked' : ''} /> ${label}${hint ? ` <small class="hint">${hint}</small>` : ''}</label>`;
    };
    $('#aiOptions').innerHTML = `
      <fieldset><legend>Notifications</legend>
        ${check('notify', '<b>Show desktop notifications</b>', 'also while this tab is in the background')}
        <div class="hint">${escapeHtml(permissionText)}</div>
        ${check('balloons', 'Show balloon tips in the dashboard')}
        <div class="ai-opt-grid">
          <span>Tell me when:</span>
          <div>
            <label class="checkbox"><input type="checkbox" data-ai-opt="kinds.limit" ${o.kinds.limit ? 'checked' : ''} /> a limit passes
              <select class="xp-input" data-ai-minlevel>${[50, 75, 90, 100].map((value) => `<option value="${value}" ${Number(o.minLevel) === value ? 'selected' : ''}>${value === 100 ? 'reached (100 %)' : `${value} %`}</option>`).join('')}</select></label>
            ${check('kinds.pace', 'at the current pace it runs out before the reset')}
            ${check('kinds.reset', 'a used-up limit resets (fresh quota)')}
            ${check('kinds.credit', 'a bonus reset becomes available or is about to expire')}
            ${check('kinds.auth', 'an account needs to sign in again')}
            ${check('kinds.status', 'the provider reports an outage')}
          </div>
        </div>
        <div class="ai-inline"><button type="button" class="xp-button" data-ai-testnotify>Send a test notification</button><span class="hint" id="aiNotifyResult"></span></div>
        <div class="hint">The server watches your accounts every 5 minutes even when no browser is open and keeps the events; an open dashboard tab (or the gadget window) turns them into notifications.</div>
      </fieldset>
      <fieldset><legend>Display</legend>
        <div class="ai-radio-row">Bars show <label><input type="radio" name="aiBars" value="used" ${o.bars === 'used' ? 'checked' : ''} data-ai-radio="bars" /> used</label><label><input type="radio" name="aiBars" value="remaining" ${o.bars === 'remaining' ? 'checked' : ''} data-ai-radio="bars" /> remaining</label></div>
        <div class="ai-radio-row">Reset times as <label><input type="radio" name="aiReset" value="countdown" ${o.resetStyle === 'countdown' ? 'checked' : ''} data-ai-radio="resetStyle" /> countdown (in 3 h)</label><label><input type="radio" name="aiReset" value="clock" ${o.resetStyle === 'clock' ? 'checked' : ''} data-ai-radio="resetStyle" /> clock time (17:30)</label></div>
      </fieldset>
      <fieldset><legend>Gadget</legend>
        <label class="checkbox"><input type="checkbox" data-ai-gadget ${prefs.aiGadget ? 'checked' : ''} /> Show the AI Usage gadget on the desktop</label>
        <div class="ai-inline"><button type="button" class="xp-button" data-ai-popout>Open the gadget in its own window</button></div>
        <div class="hint">The pop-out is a tiny page (<code>/gadget</code>) you can keep beside your work. In Chrome or Edge, open it and choose <b>⋮ → Cast, save and share → Install page as app</b> to get it as its own app with notifications.</div>
      </fieldset>`;
  }

  /* ------------------------------------------------------------ Accounts tab (sign-in) */

  const aiActive = (provider) => provider.enabled || provider.loginAccounts.some((account) => account.connected);

  function renderAiProviders() {
    const q = ai.filter.trim().toLowerCase();
    const list = (ai.providers || []).filter((provider) => !q || `${provider.name} ${provider.id}`.toLowerCase().includes(q))
      .sort((a, b) => (Number(aiActive(b)) - Number(aiActive(a))) || ((AI_FEATURED.indexOf(a.id) + 1 || 99) - (AI_FEATURED.indexOf(b.id) + 1 || 99)) || a.name.localeCompare(b.name));
    $('#aiProviderList').innerHTML = list.map((provider) => {
      const connected = provider.loginAccounts.length || provider.accounts.length || provider.hasApiKey || provider.hasCookie;
      return `<button type="button" class="ai-provider ${provider.id === ai.selected ? 'selected' : ''}" data-ai-provider="${attr(provider.id)}" role="option">
        <span class="ai-check ${aiActive(provider) ? 'on' : ''}" aria-hidden="true">${aiActive(provider) ? '✔' : ''}</span>
        <span>${escapeHtml(provider.name)}</span>${connected ? '<small title="Credentials stored">🔑</small>' : ''}</button>`;
    }).join('') || '<div class="hint">No match.</div>';
    renderAiDetail();
  }

  function aiSecretForm(kind, title, placeholder, stored) {
    return `<fieldset><legend>${escapeHtml(title)}</legend>
      <div class="ai-inline"><input class="xp-input" type="password" autocomplete="off" spellcheck="false" data-ai-input="${kind}" placeholder="${attr(stored ? 'Stored · paste a new value to replace it' : placeholder)}" />
      <button type="button" class="xp-button" data-ai-save="${kind}">Save</button>
      ${stored ? `<button type="button" class="xp-button danger" data-ai-clear="${kind === 'api-key' ? 'apiKey' : 'cookie'}">Remove</button>` : ''}</div>
      <div class="hint">${stored ? '✔ A value is stored. It is never shown again.' : 'Not set.'}</div></fieldset>`;
  }

  function renderAiDetail() {
    const provider = (ai.providers || []).find((item) => item.id === ai.selected);
    const pane = $('#aiProviderDetail');
    if (!provider) { pane.innerHTML = '<div class="ai-empty">Pick a provider on the left.</div>'; return; }
    const parts = [`<div class="ai-detail-head"><img class="ai-detail-icon" src="${attr(core.providerIcon(provider.id))}" alt="" onerror="this.remove()" /><div><h3>${escapeHtml(provider.name)}</h3></div></div>`];
    const manual = [];
    const enableBox = `<label class="checkbox"><input type="checkbox" data-ai-enable ${provider.enabled ? 'checked' : ''} /> ${provider.officialLogin ? 'Also read usage with the credentials below' : 'Show this provider in AI Usage'}</label>`;

    if (provider.officialLogin) {
      parts.push(`<fieldset><legend>Accounts</legend>${aiSigninAccounts(provider)}${aiSigninBox(provider)}</fieldset>`);
    } else if (provider.deviceLogin) {
      const login = ai.login?.provider === provider.id ? ai.login : null;
      parts.push(`<fieldset><legend>Sign in</legend>${login ? aiDeviceBox(login) : `<button type="button" class="xp-button primary ai-big" data-ai-device>Sign in with ${escapeHtml(provider.name)}…</button>`}</fieldset>`);
    }
    if (!provider.officialLogin) parts.push(enableBox);

    const tokenAccounts = provider.supportsAccounts ? `<fieldset><legend>${escapeHtml(provider.accountsTitle || 'Saved credentials')}</legend>
        ${provider.accounts.length ? `<table class="ai-accounts-table"><tbody>${provider.accounts.map((account) => `<tr><td>${escapeHtml(account.label)}${account.active ? ' <small>(active)</small>' : ''}</td>
        <td class="ai-actions"><button type="button" class="xp-button small" data-ai-replace="${attr(account.id)}">Replace…</button> <button type="button" class="xp-button small danger" data-ai-remove="${attr(account.id)}">Remove</button></td></tr>`).join('')}</tbody></table>` : ''}
        <div class="ai-inline"><input class="xp-input ai-label" data-ai-account-label placeholder="Name" maxlength="80" />
        <input class="xp-input" type="password" autocomplete="off" spellcheck="false" data-ai-account-token placeholder="Token or cookie" />
        <button type="button" class="xp-button" data-ai-add-account>Add</button></div></fieldset>` : '';
    const apiKey = provider.supportsApiKey ? aiSecretForm('api-key', provider.id === 'claude' ? 'Admin API key' : 'API key', 'Paste the key', provider.hasApiKey) : '';
    const cookie = provider.supportsCookie && !provider.stdinLogin ? aiSecretForm('cookie', 'Cookie header', 'name=value; other=value', provider.hasCookie) : '';
    const sources = ['auto', ...provider.sourceModes.filter((mode) => mode !== 'auto')];
    const source = sources.length > 2 ? `<label class="ai-inline">Data source <select class="xp-input" data-ai-source>${sources.map((mode) => `<option value="${attr(mode)}" ${mode === provider.source ? 'selected' : ''}>${escapeHtml(mode)}</option>`).join('')}</select></label>` : '';

    // What a normal person uses stays in sight: sign-in buttons, or an API key for API-only providers.
    // Tokens, cookies and source overrides are power tools: tucked away.
    const easy = !provider.officialLogin && !provider.deviceLogin && provider.supportsApiKey;
    if (easy) parts.push(apiKey);
    if (provider.stdinLogin) parts.push(aiSecretForm('login', 'Console session', 'Cookie header with sessionKey', false));
    if (provider.officialLogin) manual.push(enableBox);
    manual.push(tokenAccounts, easy ? '' : apiKey, cookie, source);
    const manualHtml = manual.filter(Boolean).join('');
    if (manualHtml) parts.push(`<details class="ai-advanced" ${provider.officialLogin || provider.deviceLogin || easy ? '' : 'open'}><summary>Other ways to connect</summary>${manualHtml}</details>`);
    if (!provider.officialLogin && !provider.deviceLogin && !provider.supportsAccounts && !provider.supportsApiKey && !provider.supportsCookie) {
      parts.push(`<div class="hint">${escapeHtml(provider.name)} can only be read from an app installed on the same computer, so it cannot be connected here.</div>`);
    }
    parts.push('<div class="ai-inline ai-test"><button type="button" class="xp-button" data-ai-test>Test now</button><span id="aiTestResult" class="hint"></span></div>');
    pane.innerHTML = parts.join('');
    $('[data-ai-signin-code]', pane)?.focus();
  }

  function aiSigninAccounts(provider) {
    if (!provider.loginAccounts.length) return '';
    const entries = (ai.usage?.providers || []).filter((entry) => entry.loginAccountId);
    return `<table class="ai-accounts-table"><tbody>${provider.loginAccounts.map((account) => {
      const seen = entries.find((entry) => entry.loginAccountId === account.id);
      const email = seen?.email || account.identity?.email || account.email || '';
      const org = seen?.organization || account.identity?.org || '';
      const plan = seen?.plan || account.identity?.plan || '';
      const name = account.label || email || `${provider.officialName} account`;
      const status = !account.connected ? '<span class="ai-bad">signed out</span>' : seen?.error ? '<span class="ai-bad">needs attention</span>' : seen?.duplicateOf ? `<span class="ai-bad" title="Same login as ${attr(seen.duplicateOf)}">duplicate</span>` : '<span class="ai-good">connected</span>';
      const sub = [account.label && email ? email : '', org].filter(Boolean).join(' · ');
      return `<tr><td><b>${escapeHtml(name)}</b>${plan ? ` <small>${escapeHtml(plan)}</small>` : ''}${sub ? `<br><small>${escapeHtml(sub)}</small>` : ''}</td><td>${status}</td>
        <td class="ai-actions"><button type="button" class="xp-button small" data-ai-rename="${attr(account.id)}">Rename…</button> <button type="button" class="xp-button small danger" data-ai-signout="${attr(account.id)}">Sign out</button></td></tr>`;
    }).join('')}</tbody></table>`;
  }

  function aiSigninBox(provider) {
    const s = ai.signin?.provider === provider.id ? ai.signin : null;
    const more = provider.loginAccounts.length ? 'Add another account' : `Sign in with ${provider.officialName}`;
    if (!s || (s.status === 'authorized' && s.seen)) {
      return `<button type="button" class="xp-button primary ai-big" data-ai-signin>${escapeHtml(more)}…</button>
        ${provider.loginAccounts.length && provider.officialLogin === 'code' ? `<div class="hint">For a different ${escapeHtml(provider.officialName)} account, sign out of claude.ai in your browser first (or use a private window).</div>` : ''}`;
    }
    const cancel = '<button type="button" class="xp-button small" data-ai-signin-cancel>Cancel</button>';
    if (s.status === 'authorized') return '<div class="ai-ok">✔ Signed in. Fetching usage…</div>';
    if (s.status === 'failed') return `<div class="ai-error">⚠️ ${escapeHtml(s.error || 'Sign-in failed')}</div><button type="button" class="xp-button primary" data-ai-signin>Try again</button>`;
    if (!s.url) return `<div class="ai-wait"><span class="ai-spinner"></span> Preparing the ${escapeHtml(provider.officialName)} sign-in… ${cancel}</div>`;
    if (s.mode === 'device') {
      return `<div class="ai-steps">
        <div class="ai-step"><span class="ai-step-n">1</span><span>Open <a href="${attr(s.url)}" target="_blank" rel="noreferrer">${escapeHtml(s.url.replace(/^https:\/\//, ''))}</a> and sign in.</span></div>
        <div class="ai-step"><span class="ai-step-n">2</span><span>Enter this code: <code class="ai-code" title="Click to copy" data-ai-copy="${attr(s.userCode)}">${escapeHtml(s.userCode)}</code></span></div>
        <div class="ai-wait"><span class="ai-spinner"></span> Waiting for you to approve… ${cancel}</div></div>`;
    }
    return `<div class="ai-steps">
      <div class="ai-step"><span class="ai-step-n">1</span><span><a class="xp-button primary" href="${attr(s.url)}" target="_blank" rel="noreferrer" data-ai-open>Open Claude sign-in</a> and click <b>Authorize</b>.</span></div>
      <div class="ai-step"><span class="ai-step-n">2</span><span>Claude shows a code: copy it and paste it here.</span></div>
      <div class="ai-inline"><input class="xp-input" data-ai-signin-code autocomplete="off" spellcheck="false" placeholder="Paste the code" ${s.status === 'verifying' ? 'disabled' : ''} />
        <button type="button" class="xp-button primary" data-ai-signin-finish ${s.status === 'verifying' ? 'disabled' : ''}>${s.status === 'verifying' ? 'Checking…' : 'Finish'}</button> ${cancel}</div>
      ${s.error ? `<div class="ai-error">⚠️ ${escapeHtml(s.error)}</div>` : ''}</div>`;
  }

  function aiDeviceBox(login) {
    if (login.status === 'authorized') return '<div class="ai-ok">✔ Signed in. Usage will show up on the next refresh.</div>';
    if (login.status === 'failed') return `<div class="ai-error">⚠️ ${escapeHtml(login.error || 'Sign-in failed')}</div><button type="button" class="xp-button" data-ai-device>Try again</button>`;
    if (!login.userCode) return '<div class="ai-wait"><span class="ai-spinner"></span> Asking for a code…</div>';
    return `<div class="ai-steps">
      <div class="ai-step"><span class="ai-step-n">1</span><span>Open <a href="${attr(login.verificationURI)}" target="_blank" rel="noreferrer">${escapeHtml(login.verificationURI.replace(/^https:\/\//, ''))}</a></span></div>
      <div class="ai-step"><span class="ai-step-n">2</span><span>Enter <code class="ai-code" title="Click to copy" data-ai-copy="${attr(login.userCode)}">${escapeHtml(login.userCode)}</code></span></div>
      <div class="ai-wait"><span class="ai-spinner"></span> Waiting for approval… <button type="button" class="xp-button small" data-ai-cancel>Cancel</button></div></div>`;
  }

  async function aiPollSignin() {
    clearTimeout(ai.signinTimer);
    const s = ai.signin;
    if (!s?.key) return;
    try {
      const progress = await api(`/api/admin/ai/login/${encodeURIComponent(s.key)}`);
      const hadUrl = Boolean(s.url);
      Object.assign(s, progress);
      // The tab opened on click (so no popup blocker) is pointed at the sign-in page as soon as it exists.
      if (!hadUrl && s.url && ai.signinTab && !ai.signinTab.closed) { try { ai.signinTab.location.href = s.url; } catch { /* closed */ } }
    } catch (error) {
      Object.assign(s, { status: 'failed', error: error.message });
    }
    const typing = document.activeElement?.matches?.('[data-ai-signin-code]') ? document.activeElement.value : null;
    renderAiDetail();
    if (typing != null) { const input = $('[data-ai-signin-code]'); if (input && !input.disabled) { input.value = typing; input.focus(); } }
    if (s.status === 'authorized') {
      await loadAiUsage(true);
      s.seen = true;
      await loadAiProviders();
      return;
    }
    if (s.status !== 'failed' && isOpen('ai')) ai.signinTimer = setTimeout(aiPollSignin, s.url ? 2000 : 700);
  }

  async function aiDo(label, fn) {
    if (ai.busy) return;
    ai.busy = true;
    win('ai').classList.add('saving');
    aiSetStatus(`${label}…`);
    try {
      await fn();
      await loadAiProviders();
      aiSetStatus(`${label}: done`);
      loadAiUsage(true);
    } catch (error) {
      aiSetStatus(`${label}: ${error.message}`, true);
    } finally {
      ai.busy = false;
      win('ai').classList.remove('saving');
    }
  }

  const aiPost = (path, body, method = 'POST') => api(`/api/admin/ai/providers/${encodeURIComponent(ai.selected)}${path}`, { method, body: JSON.stringify(body || {}) });

  async function aiPollLogin() {
    clearTimeout(ai.timer);
    if (!ai.login?.key) return;
    try {
      const progress = await api(`/api/admin/ai/login/${encodeURIComponent(ai.login.key)}`);
      ai.login = { ...ai.login, ...progress };
    } catch (error) {
      ai.login = { ...ai.login, status: 'failed', error: error.message };
    }
    renderAiDetail();
    if (ai.login.status === 'authorized') { loadAiProviders(); loadAiUsage(true); return; }
    if (ai.login.status !== 'failed' && isOpen('ai')) ai.timer = setTimeout(aiPollLogin, 2500);
  }

  /* ------------------------------------------------------------ gadget + tray */

  const gadget = document.createElement('section');
  gadget.id = 'aiGadget';
  gadget.className = 'desktop-gadget';
  gadget.hidden = true;
  gadget.setAttribute('aria-label', 'AI usage gadget');
  gadget.innerHTML = `<header class="titlebar gd-title" title="Drag to move, drop at a screen edge to dock · double-click to roll up">
      <div class="titlebar-title"><img class="titlebar-img" src="/assets/ai-usage.svg" alt="" /><span>AI Usage</span></div>
      <div class="window-buttons">
        <button type="button" class="wb wb-rollup" data-gd="roll" aria-label="Roll up" title="Roll up"></button>
        <button type="button" class="wb wb-popout" data-gd="popout" aria-label="Open in its own window" title="Open in its own window"></button>
        <button type="button" class="wb wb-close" data-gd="close" aria-label="Hide gadget" title="Hide gadget (View menu brings it back)"></button>
      </div>
    </header>
    <div class="gd-body" title="Open AI Usage"></div>`;
  $('#desktop').append(gadget);

  /* Docking. The gadget sits in a column at a screen edge (right by default, like the Vista sidebar) and that column
     is taken out of the work area: the main window, maximized or not, slides and narrows to keep clear of it.
     Dropped away from the edges it floats freely over the desktop instead. When the screen cannot fit the column
     next to a usable main window, the docked gadget steps aside; the tray icon keeps the numbers. */
  const DOCK_GAP = 12;
  const MIN_MAIN = 640;
  const SNAP = 56;
  const desktop = $('#desktop');
  const phone = matchMedia('(max-width: 760px)');

  function setDock(side, px) {
    desktop.style.setProperty('--dock-left', side === 'left' ? `${px}px` : '0px');
    desktop.style.setProperty('--dock-right', side === 'right' ? `${px}px` : '0px');
    if (side) document.body.dataset.dock = side;
    else delete document.body.dataset.dock;
    gadget.classList.toggle('docked', Boolean(side));
  }

  // Saved position: { edge: 'left'|'right', y } when docked, { x, y } when floating, nothing = docked right at the top.
  function gadgetPos() {
    const pos = prefs.aiGadgetPos;
    if (pos && (pos.edge === 'left' || pos.edge === 'right')) return { edge: pos.edge, y: Number(pos.y) || 0 };
    if (pos && Number.isFinite(pos.x) && Number.isFinite(pos.y)) {
      // Older builds saved only x/y: a gadget left against an edge counts as docked there.
      if (pos.x + 260 > desktop.clientWidth - SNAP) return { edge: 'right', y: pos.y };
      if (pos.x < SNAP) return { edge: 'left', y: pos.y };
      return { x: pos.x, y: pos.y };
    }
    return { edge: 'right', y: 0 };
  }

  function placeGadget() {
    gadget.classList.remove('no-room');
    // While the full AI window is open the gadget is hidden but keeps its column, so nothing behind the dialog jumps.
    if (!(state.aiEnabled && prefs.aiGadget) || phone.matches) { setDock(null, 0); return; }
    const width = desktop.clientWidth;
    const height = desktop.clientHeight;
    const gw = gadget.offsetWidth || 260;
    const pad = parseFloat(getComputedStyle(desktop).paddingTop) || 0;
    const pos = gadgetPos();
    const top = Math.min(height - 40, Math.max(pos.edge ? pad : 0, pos.y));
    gadget.style.right = 'auto';
    gadget.style.top = `${top}px`;
    if (!pos.edge) {
      gadget.style.left = `${Math.min(width - 80, Math.max(0, pos.x))}px`;
      setDock(null, 0);
      return;
    }
    const reserve = gw + DOCK_GAP * 2;
    if (width - reserve - pad < MIN_MAIN) {
      gadget.classList.add('no-room');
      setDock(null, 0);
      return;
    }
    gadget.style.left = `${pos.edge === 'right' ? width - gw - DOCK_GAP : DOCK_GAP}px`;
    setDock(pos.edge, reserve);
  }

  // The gadget is the AI window's mini mode: it steps aside while the full window is open.
  const aiWindowShown = () => isOpen('ai') && !win('ai').classList.contains('minimized');
  function renderGadget() {
    gadget.hidden = !(state.aiEnabled && prefs.aiGadget) || aiWindowShown();
    if (gadget.hidden) { placeGadget(); return; }
    gadget.classList.toggle('rolled', Boolean(prefs.aiGadgetRolled));
    const roll = $('[data-gd="roll"]', gadget);
    roll.className = `wb ${prefs.aiGadgetRolled ? 'wb-rolldown' : 'wb-rollup'}`;
    roll.title = roll.ariaLabel = prefs.aiGadgetRolled ? 'Roll down' : 'Roll up';
    const pick = core.tightest(ai.usage);
    $('.gd-title span', gadget).textContent = prefs.aiGadgetRolled && pick ? `AI · ${core.windowName(pick.window)} ${Math.round(pick.window.usedPercent)}%` : 'AI Usage';
    $('.gd-body', gadget).innerHTML = core.gadgetBody(ai.usage, p());
    placeGadget();
  }

  function renderTray() {
    const tray = $('#trayAi');
    if (!tray || !state.aiEnabled) return;
    if (ai.usage?.providers?.length) tray.innerHTML = core.trayIcon(ai.usage);
    tray.title = core.trayText(ai.usage);
  }

  function renderEverywhere() {
    renderTray();
    renderGadget();
    if (isOpen('ai')) {
      if (ai.tab === 'usage') renderAiUsage();
      else if (ai.tab === 'performance') renderPerformance();
      if (ai.tab === 'accounts' && ai.providers) renderAiDetail();
    }
  }

  gadget.addEventListener('click', (event) => {
    const action = event.target.closest('[data-gd]')?.dataset.gd;
    if (action === 'close') { prefs.aiGadget = false; savePrefs(); renderGadget(); ctx.renderMenuChecks?.(); return; }
    if (action === 'popout') { popOut(); return; }
    if (action === 'roll') { prefs.aiGadgetRolled = !prefs.aiGadgetRolled; savePrefs(); renderGadget(); return; }
    if (event.target.closest('.gd-body') && !gadget.dataset.dragged) openAi('usage');
  });

  gadget.addEventListener('dblclick', (event) => {
    if (!event.target.closest('.gd-title') || event.target.closest('button')) return;
    prefs.aiGadgetRolled = !prefs.aiGadgetRolled;
    savePrefs();
    renderGadget();
  });

  gadget.addEventListener('pointerdown', (event) => {
    const bar = event.target.closest('.gd-title');
    if (!bar || event.target.closest('button') || event.pointerType === 'touch') return;
    const rect = gadget.getBoundingClientRect();
    const dx = event.clientX - rect.left;
    const dy = event.clientY - rect.top;
    gadget.classList.add('dragging');
    const move = (e) => {
      gadget.style.left = `${Math.min(window.innerWidth - 80, Math.max(0, e.clientX - dx))}px`;
      gadget.style.top = `${Math.min(desktop.clientHeight - 40, Math.max(0, e.clientY - dy))}px`;
    };
    const up = () => {
      gadget.classList.remove('dragging');
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      const x = parseFloat(gadget.style.left) || 0;
      const y = parseFloat(gadget.style.top) || 0;
      if (Math.abs(x - rect.left) < 3 && Math.abs(y - rect.top) < 3) return;
      const gw = gadget.offsetWidth;
      const edge = x + gw > desktop.clientWidth - SNAP ? 'right' : x < SNAP ? 'left' : null;
      prefs.aiGadgetPos = edge ? { edge, y } : { x, y };
      savePrefs();
      placeGadget();
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  });

  function popOut() {
    window.open('/gadget', 'xp-ai-gadget', 'popup,width=330,height=420');
  }

  /* ------------------------------------------------------------ notifications */

  function handleEvents(fresh, unseen) {
    const o = p();
    const wanted = fresh.filter((event) => core.wantsEvent(event, o));
    if (ai.events) { ai.events.push(...fresh); if (isOpen('ai') && ai.tab === 'events') renderEvents(); }
    if (!wanted.length) return;
    if (o.balloons && !document.hidden) {
      const last = wanted.at(-1);
      balloon(wanted.length === 1 ? last.title : `${wanted.length} AI usage alerts`, wanted.length === 1 ? last.body : wanted.slice(-3).map((event) => event.title).join(' · '), last.level === 'error' ? 'down' : last.level === 'info' && last.kind === 'reset' ? 'up' : 'info');
    }
    if (o.notify) {
      const toShow = unseen.filter((event) => core.wantsEvent(event, o));
      for (const event of toShow.slice(-3)) core.showSystemNotification(event);
      if (toShow.length > 3) core.showSystemNotification({ id: `more-${toShow.at(-1).id}`, title: `${toShow.length - 3} more AI usage alerts`, body: 'Open AI Usage → Events for the full list.', level: 'info' });
    }
  }

  const feed = core.createEventFeed({ fetchJson: (url) => api(url), onEvents: handleEvents });

  async function enableNotifications(on) {
    const o = p();
    if (on) {
      if (!('Notification' in window)) { aiSetStatus('This browser cannot show notifications', true); on = false; }
      else {
        await core.registerWorker();
        const permission = Notification.permission === 'default' ? await Notification.requestPermission() : Notification.permission;
        if (permission !== 'granted') { aiSetStatus('Notifications are blocked by the browser', true); on = false; }
      }
    }
    core.saveAiPrefs({ ...o, notify: on });
    renderOptions();
  }

  /* ------------------------------------------------------------ events */

  const root = win('ai');
  root.addEventListener('click', (event) => {
    const t = event.target;
    const tab = t.closest('[data-ai-tab]');
    if (tab) return aiTab(tab.dataset.aiTab);
    const go = t.closest('[data-ai-goto]');
    if (go) return aiTab(go.dataset.aiGoto);
    const fix = t.closest('[data-ai-fix]');
    if (fix) { ai.selected = fix.dataset.aiFix; aiTab('accounts'); return renderAiProviders(); }
    const history = t.closest('[data-ai-history]');
    if (history) {
      const entry = (ai.usage?.providers || []).find((item) => cardKey(item) === history.dataset.aiHistory);
      ai.perfAccount = entry?.loginAccountId || (entry ? `${entry.provider}:${entry.account || entry.email || entry.name}` : 'all');
      return aiTab('performance');
    }
    const range = t.closest('[data-ai-range]');
    if (range) { ai.historyHours = Number(range.dataset.aiRange); return loadHistory(true); }
    const copyJson = t.closest('[data-ai-copyjson]');
    if (copyJson) {
      const entry = (ai.usage?.providers || []).find((item) => cardKey(item) === copyJson.dataset.aiCopyjson);
      navigator.clipboard?.writeText(JSON.stringify(entry, null, 2)).then(() => aiSetStatus('Copied as JSON')).catch(() => aiSetStatus('Clipboard not available', true));
      return undefined;
    }
    if (t.closest('[data-ai-testnotify]')) {
      const out = $('#aiNotifyResult');
      const sample = { id: `test-${Date.now()}`, title: 'Claude · Personal · Session: 90% used', body: 'This is what an alert looks like. Resets in 1 h 12 min.', level: 'warning', link: null };
      balloon(sample.title, sample.body, 'info');
      if (p().notify) core.showSystemNotification(sample).then((ok) => { out.textContent = ok ? '✔ Sent. If nothing appeared, check the system\'s Do Not Disturb / Focus mode.' : '⚠️ The browser refused it.'; });
      else out.textContent = 'Balloon shown. Tick “Show desktop notifications” to get system notifications too.';
      return undefined;
    }
    if (t.closest('[data-ai-popout]')) return popOut();
    const pick = t.closest('[data-ai-provider]');
    if (pick) { ai.selected = pick.dataset.aiProvider; return renderAiProviders(); }
    if (t.closest('#aiRefresh')) {
      loadAiProviders(true);
      if (ai.tab === 'performance') loadHistory(true);
      if (ai.tab === 'events') loadEvents();
      loadSpark(true);
      return loadAiUsage(true);
    }
    const pane = $('#aiProviderDetail');
    if (t.closest('[data-ai-save]')) {
      const kind = t.closest('[data-ai-save]').dataset.aiSave;
      const input = $(`[data-ai-input="${kind}"]`, pane);
      if (!input.value.trim()) return input.focus();
      const value = input.value;
      input.value = '';
      return aiDo(kind === 'login' ? 'Signing in' : 'Saving', () => aiPost(kind === 'login' ? '/login' : `/${kind}`, { value }));
    }
    const clear = t.closest('[data-ai-clear]');
    if (clear) return aiDo('Removing', () => aiPost('/clear', { which: clear.dataset.aiClear }));
    if (t.closest('[data-ai-add-account]')) {
      const label = $('[data-ai-account-label]', pane);
      const token = $('[data-ai-account-token]', pane);
      if (!token.value.trim()) return token.focus();
      const body = { label: label.value, token: token.value };
      token.value = '';
      return aiDo('Adding account', () => aiPost('/accounts', body));
    }
    const replace = t.closest('[data-ai-replace]');
    if (replace) {
      const token = window.prompt('Paste the new credential for this account. It replaces the stored one.');
      if (!token || !token.trim()) return undefined;
      return aiDo('Replacing credential', () => aiPost(`/accounts/${encodeURIComponent(replace.dataset.aiReplace)}`, { token }, 'PUT'));
    }
    const remove = t.closest('[data-ai-remove]');
    if (remove) {
      if (!window.confirm('Remove this account and its stored credential?')) return undefined;
      return aiDo('Removing account', () => aiPost(`/accounts/${encodeURIComponent(remove.dataset.aiRemove)}`, null, 'DELETE'));
    }
    if (t.closest('[data-ai-signin]')) {
      const provider = ai.selected;
      const item = ai.providers.find((candidate) => candidate.id === provider);
      ai.signinTab = window.open('about:blank', '_blank');
      if (ai.signinTab) ai.signinTab.document.write(`<title>Signing in…</title><p style="font:14px Tahoma,sans-serif;padding:20px">Opening the ${escapeHtml(item?.officialName || '')} sign-in…</p>`);
      ai.signin = { provider, status: 'starting', mode: item?.officialLogin };
      renderAiDetail();
      return aiPost('/signin', {}).then(({ key }) => { ai.signin.key = key; ai.signinTimer = setTimeout(aiPollSignin, 500); })
        .catch((error) => { ai.signinTab?.close(); Object.assign(ai.signin, { status: 'failed', error: error.message }); renderAiDetail(); });
    }
    if (t.closest('[data-ai-signin-finish]')) {
      const input = $('[data-ai-signin-code]', $('#aiProviderDetail'));
      const code = input.value.trim();
      if (!code) return input.focus();
      ai.signin.status = 'verifying';
      ai.signin.error = '';
      renderAiDetail();
      return api(`/api/admin/ai/login/${encodeURIComponent(ai.signin.key)}/code`, { method: 'POST', body: JSON.stringify({ code }) })
        .then(() => aiPollSignin())
        .catch((error) => { Object.assign(ai.signin, { status: 'waiting_code', error: error.message }); renderAiDetail(); });
    }
    if (t.closest('[data-ai-signin-cancel]')) {
      if (ai.signin?.key) api(`/api/admin/ai/login/${encodeURIComponent(ai.signin.key)}`, { method: 'DELETE' }).catch(() => {});
      ai.signinTab?.close();
      ai.signin = null;
      clearTimeout(ai.signinTimer);
      return renderAiDetail();
    }
    const copy = t.closest('[data-ai-copy]');
    if (copy) {
      navigator.clipboard?.writeText(copy.dataset.aiCopy).then(() => aiSetStatus('Code copied')).catch(() => {});
      return undefined;
    }
    const rename = t.closest('[data-ai-rename]');
    if (rename) {
      const label = window.prompt('Name for this account (e.g. Personal, Work):');
      if (label == null) return undefined;
      return aiDo('Renaming', () => api(`/api/admin/ai/signins/${encodeURIComponent(rename.dataset.aiRename)}`, { method: 'PUT', body: JSON.stringify({ label }) }));
    }
    const signout = t.closest('[data-ai-signout]');
    if (signout) {
      if (!window.confirm('Sign this account out and forget it on the server?')) return undefined;
      return aiDo('Signing out', () => api(`/api/admin/ai/signins/${encodeURIComponent(signout.dataset.aiSignout)}`, { method: 'DELETE' }));
    }
    if (t.closest('[data-ai-device]')) {
      const provider = ai.selected;
      ai.login = { provider, status: 'starting' };
      renderAiDetail();
      return aiPost('/login', {}).then(({ key }) => { ai.login = { provider, key, status: 'starting' }; ai.timer = setTimeout(aiPollLogin, 600); })
        .catch((error) => { ai.login = { provider, status: 'failed', error: error.message }; renderAiDetail(); });
    }
    if (t.closest('[data-ai-cancel]')) {
      if (ai.login?.key) api(`/api/admin/ai/login/${encodeURIComponent(ai.login.key)}`, { method: 'DELETE' }).catch(() => {});
      ai.login = null;
      clearTimeout(ai.timer);
      return renderAiDetail();
    }
    if (t.closest('[data-ai-test]')) {
      const out = $('#aiTestResult');
      out.textContent = 'Fetching…';
      const id = ai.selected;
      return api('/api/admin/ai/usage?fresh=1').then((data) => {
        ai.usage = data;
        renderEverywhere();
        const mine = (data.providers || []).filter((entry) => entry.provider === id);
        if (!mine.length) out.textContent = 'Nothing came back: is the provider switched on and signed in?';
        else out.innerHTML = mine.map((entry) => (entry.error ? `⚠️ ${escapeHtml(core.accountTitle(entry))}: ${escapeHtml(entry.error)}` : `✔ ${escapeHtml(core.accountTitle(entry))}: ${entry.windows.map((w) => `${escapeHtml(core.windowName(w))} ${Math.round(w.usedPercent ?? 0)}%`).join(', ') || 'connected'}`)).join('<br>');
      }).catch((error) => { out.textContent = `⚠️ ${error.message}`; });
    }
    return undefined;
  });

  root.addEventListener('toggle', (event) => {
    const more = event.target.closest?.('[data-ai-more]');
    if (!more) return;
    if (more.open) ai.open.add(more.dataset.aiMore);
    else ai.open.delete(more.dataset.aiMore);
  }, true);

  root.addEventListener('change', (event) => {
    const t = event.target;
    if (t.matches('[data-ai-enable]')) {
      const enabled = t.checked;
      aiDo(enabled ? 'Switching on' : 'Switching off', () => aiPost('/enabled', { enabled }));
    } else if (t.matches('[data-ai-source]')) {
      const source = t.value;
      aiDo('Changing source', () => aiPost('/source', { source }));
    } else if (t.matches('[data-ai-perf-account]')) {
      ai.perfAccount = t.value;
      renderPerformance();
    } else if (t.matches('[data-ai-opt]')) {
      const [group, key] = t.dataset.aiOpt.split('.');
      if (group === 'notify') { enableNotifications(t.checked); return; }
      const o = p();
      if (key) o[group] = { ...o[group], [key]: t.checked };
      else o[group] = t.checked;
      core.saveAiPrefs(o);
    } else if (t.matches('[data-ai-minlevel]')) {
      core.saveAiPrefs({ ...p(), minLevel: Number(t.value), kinds: { ...p().kinds, limit: true } });
      renderOptions();
    } else if (t.matches('[data-ai-radio]')) {
      core.saveAiPrefs({ ...p(), [t.dataset.aiRadio]: t.value });
      renderEverywhere();
    } else if (t.matches('[data-ai-gadget]')) {
      prefs.aiGadget = t.checked;
      savePrefs();
      renderGadget();
      ctx.renderMenuChecks?.();
    }
  });

  root.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && event.target.matches('[data-ai-signin-code]')) { event.preventDefault(); $('[data-ai-signin-finish]')?.click(); return; }
    if (event.key !== 'Enter' || !event.target.matches('input[type="password"]')) return;
    event.preventDefault();
    const form = event.target.closest('fieldset');
    $('[data-ai-save], [data-ai-add-account]', form)?.click();
  });
  $('#aiProviderFilter').addEventListener('input', (event) => { ai.filter = event.target.value; renderAiProviders(); });

  new MutationObserver(() => renderGadget()).observe(win('ai'), { attributes: true, attributeFilter: ['hidden', 'class'] });
  navigator.serviceWorker?.addEventListener?.('message', (event) => { if (event.data?.type === 'open-ai') openAi('events'); });
  window.addEventListener('resize', placeGadget);
  phone.addEventListener?.('change', placeGadget);

  /* ------------------------------------------------------------ lifecycle */

  let started = false;
  function start() {
    if (!state.aiEnabled) { gadget.hidden = true; placeGadget(); return; }
    renderGadget();
    if (started) return;
    started = true;
    loadAiUsage();
    if (p().notify && 'Notification' in window && Notification.permission === 'granted') core.registerWorker();
    feed.start(60_000);
    // Tray, gadget and open window follow the server's cached readings; the server itself refreshes every 5 min.
    setInterval(() => { if (!document.hidden) loadAiUsage(); }, 60_000);
    setInterval(() => { if (ai.usage) renderEverywhere(); }, 30_000);
    document.addEventListener('visibilitychange', () => { if (!document.hidden) loadAiUsage(); });
    if (new URLSearchParams(location.search).get('open') === 'ai') {
      window.history.replaceState(null, '', location.pathname);
      openAi('events');
    }
  }

  return {
    openAi,
    start,
    toggleGadget() { prefs.aiGadget = !prefs.aiGadget; savePrefs(); renderGadget(); if (isOpen('ai') && ai.tab === 'options') renderOptions(); },
  };
}
