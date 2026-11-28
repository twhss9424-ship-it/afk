/**
 * SkyCastle Panel — AFK earner + auto-renewal (real browser session)
 *
 * Env vars:
 *   REMEMBER_TOKEN            (required) value of the `remember_token` cookie
 *   AFK_URL                   optional: full URL of the AFK Earnings page (auto-detected from the sidebar if unset)
 *   RENEW_HOURS_BEFORE        renew when this many hours (or fewer) are left (default 2) — needs exact times from the panel API
 *   RENEW_DAYS_BEFORE         fallback when only a date (no time) is available: renew this many days before (default 1)
 *   RENEW_DRY_RUN=true        log what would be renewed, but never click
 *   DISCORD_AFK_WEBHOOK       optional: AFK logs → Discord
 *   DISCORD_RENEWAL_WEBHOOK   optional: renewal logs → Discord
 *   DISCORD_WEBHOOK           optional: send everything to one channel
 *   AFK_DISCORD_INTERVAL_MIN  how often the routine AFK status line is posted to Discord (default 10)
 */
const http = require('http');
const https = require('https');

const TOKEN = process.env.REMEMBER_TOKEN;
const BASE = (process.env.PANEL_BASE || 'https://panel.skycastle.us').replace(/\/$/, '');
const HOST = new URL(BASE).hostname;
const PORT = process.env.PORT || 10000;
const AFK_URL_ENV = process.env.AFK_URL || '';
const RENEW_DAYS_BEFORE = parseInt(process.env.RENEW_DAYS_BEFORE || '1', 10);
const RENEW_HOURS_BEFORE = parseFloat(process.env.RENEW_HOURS_BEFORE || '2');
const RENEW_DRY_RUN = process.env.RENEW_DRY_RUN === 'true';

const AFK_TICK_MS = (parseInt(process.env.AFK_TICK_SEC || '30', 10) || 30) * 1000;
const RENEW_CHECK_MS = 15 * 60 * 1000;
const BROWSER_RESTART_MS = 3 * 60 * 60 * 1000;
const PAGE_WORK_STALE_MS = (parseInt(process.env.PAGE_WORK_STALE_SEC || '150', 10) || 150) * 1000; // if the page itself hasn't pinged /work for this long, we ping it ourselves
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36';

const STATUS_PATH = '/api/user/billingafk/status';
const WORK_PATH = '/api/user/billingafk/work';

// ==================== DISCORD LOGGING ====================
const DISCORD_AFK_URL = process.env.DISCORD_AFK_WEBHOOK || process.env.DISCORD_WEBHOOK ||
  'https://discord.com/api/webhooks/1576272350612295750/ud3I2ZmlEl6_PKZzWS-IlL3aFN0NWfpWxDHwVhfot78HH63uUnmJ6GTxwHXjwy62D7GW';
const DISCORD_RENEW_URL = process.env.DISCORD_RENEWAL_WEBHOOK || process.env.DISCORD_WEBHOOK ||
  'https://discord.com/api/webhooks/1576272487166124154/G_5x5fHZ8lXxh8thl1YmoAW77l1C2cPT9W6wXkBHLNoobuNXCpFuoSf7R28o-SvQzgFQ';
const AFK_DISCORD_INTERVAL_MS = (parseInt(process.env.AFK_DISCORD_INTERVAL_MIN || '10', 10) || 10) * 60 * 1000;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function postWebhook(urlStr, content) {
  return new Promise((resolve) => {
    let u;
    try { u = new URL(urlStr); } catch (e) { return resolve({ status: 0 }); }
    const data = JSON.stringify({ content, username: 'SkyCastle Bot', allowed_mentions: { parse: [] } });
    const req = https.request(
      {
        hostname: u.hostname,
        path: u.pathname + u.search,
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) }
      },
      (res) => {
        let body = '';
        res.on('data', (c) => (body += c));
        res.on('end', () => {
          let retry = 0;
          if (res.statusCode === 429) {
            try { retry = (JSON.parse(body).retry_after || 1) * 1000; } catch (e) { retry = 2000; }
          }
          resolve({ status: res.statusCode, retry });
        });
      }
    );
    req.on('error', () => resolve({ status: 0 }));
    req.setTimeout(10000, () => req.destroy());
    req.write(data);
    req.end();
  });
}

class DiscordQueue {
  constructor(url, { send = postWebhook, delay = 600, flushAfter = 4000 } = {}) {
    Object.assign(this, { url, send, delay, flushAfter, buf: [], timer: null, sending: false });
  }
  push(line) {
    if (!this.url) return;
    this.buf.push(String(line).replace(/```/g, "'''").slice(0, 1500));
    if (this.buf.length > 300) this.buf.shift();
    if (!this.timer) this.timer = setTimeout(() => this.flush(), this.flushAfter);
  }
  async flush() {
    this.timer = null;
    if (this.sending || !this.url) return;
    this.sending = true;
    try {
      while (this.buf.length) {
        let chunk = '';
        while (this.buf.length && chunk.length + this.buf[0].length + 1 < 1900) chunk += this.buf.shift() + '\n';
        const content = '```\n' + chunk + '```';
        let r = await this.send(this.url, content);
        if (r.status === 429) {
          await sleep(r.retry || 2000);
          r = await this.send(this.url, content);
        }
        if (this.delay) await sleep(this.delay);
      }
    } finally {
      this.sending = false;
    }
  }
}

const afkQueue = new DiscordQueue(DISCORD_AFK_URL);
const renewQueue = new DiscordQueue(DISCORD_RENEW_URL);
const RENEW_TAGS = /^\[RENEW\b/;
const AFK_TAGS = /^\[(AFK|BROWSER|START)\b/;
let lastAfkDiscord = 0;

function log(msg, opts = {}) {
  console.log(`[${new Date().toISOString()}] ${msg}`);
  if (opts.discord === false) return;
  const q = RENEW_TAGS.test(msg) ? renewQueue : AFK_TAGS.test(msg) ? afkQueue : null;
  if (q) q.push(`SC ${new Date().toISOString().slice(11, 19)}Z ${msg}`);
}

// ==================== PURE HELPERS (unit-tested) ====================
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

// "Due Nov 29" / "Due on Nov 29, 2026" / "Overdue Nov 27"  →  { daysLeft, label } or null
function parseDue(text, now = new Date()) {
  const m = text.match(/due\s+(?:on\s+)?([A-Za-z]{3,9})\.?\s+(\d{1,2})(?:,?\s*(\d{4}))?/i);
  if (!m) return null;
  const mi = MONTHS.indexOf(m[1].slice(0, 3).toLowerCase());
  if (mi < 0) return null;
  const year = m[3] ? +m[3] : now.getUTCFullYear();
  let due = Date.UTC(year, mi, +m[2]);
  if (!m[3] && due < now.getTime() - 180 * 864e5) due = Date.UTC(year + 1, mi, +m[2]); // "Due Jan 2" seen in December
  const today = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  return { daysLeft: Math.round((due - today) / 864e5), dueMs: due, label: m[0] };
}

// ---- exact due time from the panel's own API (the page itself only shows a date) ----
function toMs(v) {
  if (v == null || v === '' || typeof v === 'boolean') return null;
  if (typeof v === 'number') return v > 1e12 ? v : v > 1e9 ? v * 1000 : null;
  if (typeof v !== 'string') return null;
  let t = v.trim();
  if (/^\d{10,13}$/.test(t)) return toMs(Number(t));
  if (!/^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}/.test(t)) return null; // needs a time of day, a bare date isn't precise enough
  t = t.replace(' ', 'T');
  if (!/(Z|[+-]\d{2}:?\d{2})$/i.test(t)) t += 'Z'; // API timestamps without a zone are UTC
  const ms = Date.parse(t);
  return isNaN(ms) ? null : ms;
}

const DUE_KEYS = ['renewal_due_at', 'renewal_due', 'next_renewal_at', 'renews_at', 'due_at', 'renewal_date', 'due_date', 'expires_at', 'expire_at', 'due'];

function extractDue(srv, now = Date.now()) {
  const holders = [srv, srv && srv.renewal, srv && srv.billing, srv && srv.attributes, srv && srv.attributes && srv.attributes.renewal]
    .filter((o) => o && typeof o === 'object');
  const sane = (ms) => ms !== null && ms > now - 400 * 864e5 && ms < now + 400 * 864e5;
  for (const key of DUE_KEYS) {
    for (const h of holders) {
      const ms = toMs(h[key]);
      if (sane(ms)) return { ms, key };
    }
  }
  for (const h of holders) {
    for (const [k, v] of Object.entries(h)) {
      if (/(renew|due)/i.test(k)) {
        const ms = toMs(v);
        if (sane(ms)) return { ms, key: k };
      }
    }
  }
  return null;
}

function parseServersPayload(json) {
  const d = json && json.data !== undefined ? json.data : json;
  if (Array.isArray(d)) return d;
  if (d && Array.isArray(d.data)) return d.data;
  if (d && Array.isArray(d.servers)) return d.servers;
  return [];
}

function findApiServer(list, name, cardCount) {
  if (!Array.isArray(list) || !list.length) return null;
  const n = String(name).trim().toLowerCase();
  const byName = list.find((s) => String(s.name || '').trim().toLowerCase() === n);
  if (byName) return byName;
  return list.length === 1 && cardCount === 1 ? list[0] : null;
}

function fmtHours(h) {
  const mins = Math.round(Math.abs(h) * 60);
  const txt = `${Math.floor(mins / 60)}h ${mins % 60}m`;
  return h < 0 ? `${txt} OVERDUE` : txt;
}

const RENEW_BTN_RE = /\d+\s*credits?\W{1,6}(?:in\s+)?\d+\s*(?:days?|hours?|hrs?|d|h)\b/i; // "1 credit · 3 days" / "1 credits · in 36h" (separator can be any symbol)

// ==================== BROWSER ====================
let browser = null;
let context = null;
let afkPage = null;
let afkUrl = AFK_URL_ENV;
let browserStartTime = Date.now();
let starting = false;
let ticking = false;
let renewing = false;
let lastStartClick = 0;
let lastPageWork = 0;
let afkStartedAt = 0;
let lastPageWorkStatus = null;
let lastFallbackWork = 0;
let loggedServerFields = false;
let fallbackCount = 0;
const renewAttempts = {}; // name → timestamp (guards against repeatedly spending credits)

async function initBrowser() {
  // Keep the downloaded browser inside node_modules, so it survives from Render's build step to runtime
  if (!process.env.PLAYWRIGHT_BROWSERS_PATH) process.env.PLAYWRIGHT_BROWSERS_PATH = '0';
  let chromium;
  try {
    ({ chromium } = require('playwright'));
  } catch (e) {
    log('[START] ❌ The "playwright" package is not installed → put package.json (with playwright + postinstall) next to server.js and redeploy');
    throw e;
  }
  log('[BROWSER] Launching...');
  if (browser) { try { await browser.close(); } catch (e) {} }

  try {
    browser = await chromium.launch({
      headless: true,
      args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu', '--disable-extensions', '--mute-audio', '--no-first-run']
    });
  } catch (e) {
    if (/Executable doesn't exist/i.test(e.message)) {
      log('[START] ❌ Chromium was not downloaded → package.json needs the "postinstall" script; redeploy with "Clear build cache & deploy"');
    } else if (/shared libraries|Host system is missing dependencies|libnss|libgbm/i.test(e.message)) {
      log('[START] ❌ This host is missing Linux libraries Chromium needs → use the Docker runtime (Dockerfile is in the bundle)');
    } else {
      log(`[START] ❌ Browser failed to launch: ${String(e.message).split('\n')[0]}`);
    }
    throw e;
  }
  context = await browser.newContext({ userAgent: UA, viewport: { width: 1280, height: 720 } });

  // images/fonts/media aren't needed → saves RAM and bandwidth on small hosts
  await context.route('**/*', (route) => {
    const t = route.request().resourceType();
    return t === 'image' || t === 'media' || t === 'font' ? route.abort() : route.continue();
  });

  await context.addCookies([{ name: 'remember_token', value: TOKEN, domain: HOST, path: '/', secure: BASE.startsWith('https'), httpOnly: true }]);
  browserStartTime = Date.now();
  log('[BROWSER] Ready');
}

async function getPageState(page) {
  return await page.evaluate(() => ({
    title: document.title,
    text: document.body?.innerText?.slice(0, 40000) || '',
    url: location.href
  }));
}

function looksBlocked(state) {
  return /crowdsec|you have been blocked|access denied|attention required/i.test(`${state.title || ''} ${(state.text || '').slice(0, 1500)}`);
}

function isLoginPage(state) {
  return (
    /\/(login|signin|auth)\b/i.test(state.url || '') ||
    (/\b(sign in|log in|login)\b/i.test(state.text || '') && !/servers|dashboard/i.test(state.text || ''))
  );
}

async function waitForText(page, regex, timeout = 20000) {
  try {
    await page.waitForFunction(
      ([src, flags]) => new RegExp(src, flags).test(document.body?.innerText || ''),
      [regex.source, regex.flags],
      { timeout }
    );
    return true;
  } catch (e) {
    return false;
  }
}

// fetch() from inside the page, so it carries the real browser session
async function apiCall(page, path, method = 'GET', fallback = false, body = {}) {
  return await page.evaluate(async ({ path, method, fallback, body }) => {
    try {
      const headers = { Accept: 'application/json' };
      if (method !== 'GET') headers['Content-Type'] = 'application/json';
      headers['X-Requested-With'] = 'XMLHttpRequest';
      if (fallback) headers['X-Fallback'] = '1';
      const r = await fetch(path, { method, headers, body: method === 'GET' ? undefined : JSON.stringify(body), credentials: 'same-origin' });
      let json = null;
      try { json = await r.json(); } catch (e) {}
      return { status: r.status, json };
    } catch (e) {
      return { status: 0, json: null, err: String(e) };
    }
  }, { path, method, fallback, body }).catch((e) => ({ status: 0, json: null, err: e.message }));
}

// ==================== AFK ====================
async function findAfkUrl() {
  if (afkUrl) return afkUrl;
  const page = await context.newPage();
  try {
    await page.goto(`${BASE}/dashboard/servers`, { waitUntil: 'domcontentloaded', timeout: 45000 });
    await waitForText(page, /AFK Earnings/i, 20000);
    const href = await page.evaluate(() => {
      const a = [...document.querySelectorAll('a')].find((x) => /afk earnings/i.test(x.innerText || ''));
      return a ? a.href : null;
    });
    if (href) { afkUrl = href; log(`[AFK] Found AFK page → ${afkUrl}`); return afkUrl; }
    const el = page.getByText(/AFK Earnings/i).first();
    if (await el.isVisible().catch(() => false)) {
      await el.click();
      await page.waitForTimeout(3000);
      if (page.url() !== `${BASE}/dashboard/servers`) { afkUrl = page.url(); log(`[AFK] Found AFK page → ${afkUrl}`); return afkUrl; }
    }
    const st = await getPageState(page);
    if (isLoginPage(st)) log('[AFK] ❌ NOT LOGGED IN (REMEMBER_TOKEN expired?)');
    else log('[AFK] ⚠ Could not find the "AFK Earnings" link. Set AFK_URL to the page address.');
    return null;
  } finally {
    await page.close().catch(() => {});
  }
}

async function findStartButton(page) {
  const all = page.locator('button, [role="button"], a');
  for (const re of [/start.*(afk|earn|session)|(afk|earn).*start/i, /^\s*start\b/i]) {
    const loc = all.filter({ hasText: re }).filter({ hasNotText: /stop|restart|server/i });
    const n = await loc.count().catch(() => 0);
    for (let i = 0; i < n; i++) {
      const el = loc.nth(i);
      if ((await el.isVisible().catch(() => false)) && (await el.isEnabled().catch(() => false))) return el;
    }
  }
  return null;
}

async function clickStart(page) {
  const btn = await findStartButton(page);
  if (!btn) return false;
  const label = ((await btn.textContent().catch(() => '')) || '').trim().replace(/\s+/g, ' ');
  lastStartClick = Date.now();
  log(`[AFK] Clicking "${label}"`);
  await btn.click().catch((e) => log(`[AFK] Click failed: ${e.message}`));
  await page.waitForTimeout(4000);
  return true;
}

async function startAFK() {
  if (starting) return false;
  starting = true;
  try {
    log('[AFK] Starting...');
    if (afkPage) { await afkPage.close().catch(() => {}); afkPage = null; }

    const url = await findAfkUrl();
    if (!url) return false;

    afkPage = await context.newPage();
    // Track whether the PAGE ITSELF is sending the periodic /work heartbeat
    afkPage.on('response', (r) => {
      try {
        if (!r.url().includes(WORK_PATH) || r.request().headers()['x-fallback']) return;
        lastPageWork = Date.now();
        lastPageWorkStatus = r.status();
      } catch (e) {}
    });

    await afkPage.goto(url, { waitUntil: 'domcontentloaded', timeout: 45000 });
    afkStartedAt = Date.now();
    await waitForText(afkPage, /afk|earn|credit/i, 20000);
    await afkPage.waitForTimeout(3000);

    const st = await getPageState(afkPage);
    if (isLoginPage(st)) {
      log('[AFK] ❌ NOT LOGGED IN — update REMEMBER_TOKEN (copy the remember_token cookie again)');
      return false;
    }
    if (looksBlocked(st)) {
      log('[AFK] ⚠ The panel is showing a block page (WAF/CrowdSec) for this IP');
      return false;
    }
    await afkPage.bringToFront().catch(() => {});

    const status = await apiCall(afkPage, STATUS_PATH);
    log(`[AFK] Status API: http=${status.status} data=${JSON.stringify(status.json?.data ?? status.json ?? status.err).slice(0, 300)}`);

    if (!status.json?.data?.session_active) {
      if (!(await clickStart(afkPage))) {
        const lines = st.text.split('\n').map((l) => l.trim()).filter(Boolean).slice(0, 25);
        log(`[AFK] ⚠ No Start button found. Page text: ${JSON.stringify(lines)}`);
      }
    }
    const after = await apiCall(afkPage, STATUS_PATH);
    log(`[AFK] ${after.json?.data?.session_active ? '✅ Session active — staying on the page' : '⚠ Session not confirmed active yet (will retry)'}`);
    return true;
  } catch (e) {
    log(`[AFK] Start error: ${e.message}`);
    return false;
  } finally {
    starting = false;
  }
}

async function afkTick() {
  if (!context || starting || ticking) return;
  ticking = true;
  try {
    if (Date.now() - browserStartTime > BROWSER_RESTART_MS) {
      if (renewing) return;
      log('[BROWSER] Scheduled restart to prevent memory issues...');
      await initBrowser();
      await startAFK();
      return;
    }
    if (!afkPage || afkPage.isClosed()) {
      log('[AFK] Page closed → recreating...');
      await startAFK();
      return;
    }
    if (!afkPage.url().startsWith(BASE) || /\/(login|signin|auth)\b/i.test(afkPage.url())) {
      log(`[AFK] Page drifted to ${afkPage.url()} → reloading AFK page`);
      await startAFK();
      return;
    }

    await afkPage.mouse.move(100 + Math.random() * 800, 100 + Math.random() * 400).catch(() => {});

    const st = await apiCall(afkPage, STATUS_PATH);
    if (st.status === 401 || st.status === 403) {
      log('[AFK] ❌ NOT LOGGED IN — update REMEMBER_TOKEN');
      return;
    }
    const d = st.json?.data;
    if (d && d.is_enabled === false) { log('[AFK] ⚠ AFK rewards are disabled on the panel right now'); return; }
    const active = d ? !!d.session_active : null; // null = status API unreadable

    // Session dropped, or the page is showing a Start button → click it again
    const startBtn = await findStartButton(afkPage);
    if ((active === false || startBtn) && Date.now() - lastStartClick > 120000) {
      log(`[AFK] ${active === false ? 'Session not active' : 'Start button visible'} → starting`);
      if (!(await clickStart(afkPage)) && active === false) {
        log('[AFK] No Start button → reloading page');
        await startAFK();
        return;
      }
    }

    // If the page itself isn't sending heartbeats, send them from here (≥65s apart, the server's rate limit)
    const pageStale = Date.now() - Math.max(lastPageWork, afkStartedAt) > PAGE_WORK_STALE_MS;
    if (active !== false && pageStale && Date.now() - lastFallbackWork > 65000) {
      lastFallbackWork = Date.now();
      fallbackCount++;
      const w = await apiCall(afkPage, WORK_PATH, 'POST', true, { minutes_afk: 1 });
      const wd = w.json?.data || {};
      log(
        `[AFK] Heartbeat (page not sending its own) → http=${w.status}` +
          (w.status === 200
            ? ` | +${wd.credits_awarded ?? '?'} credits | balance ${wd.total_credits ?? '?'} | afk minutes ${wd.total_afk_time ?? '?'}`
            : ` ${w.json?.message ?? w.err ?? ''}`),
        { discord: fallbackCount % 10 === 1 || w.status !== 200 }
      );
      const code = w.json?.error_code || w.json?.code;
      if (code === 'NO_ACTIVE_SESSION') await clickStart(afkPage);
    }

    const ago = lastPageWork ? `${Math.round((Date.now() - lastPageWork) / 1000)}s ago (http ${lastPageWorkStatus})` : 'never';
    let line = `[AFK] ${active === null ? '? status unreadable' : active ? '✅ active' : '⚠ inactive'}`;
    if (d?.user_credits != null) line += ` | balance ${d.user_credits}`;
    if (d?.credits_per_minute != null) line += ` | ${d.credits_per_minute} c/min`;
    const today = d?.daily_usage?.credits_earned_today;
    if (today != null) line += ` | today +${today}`;
    line += ` | page heartbeat: ${ago}`;
    if (fallbackCount) line += ` | own heartbeats: ${fallbackCount}`;
    const toDiscord = Date.now() - lastAfkDiscord >= AFK_DISCORD_INTERVAL_MS || active === false;
    if (toDiscord) lastAfkDiscord = Date.now();
    log(line, { discord: toDiscord });
  } catch (e) {
    log(`[AFK] Error: ${e.message}`);
    try { await startAFK(); } catch (e2) { log(`[AFK] Recovery failed: ${e2.message}`); }
  } finally {
    ticking = false;
  }
}

// ==================== RENEWAL ====================
// Reads every server card that has a renewal button like "1 credit · 3 days"
async function readRenewCards(page) {
  return await page.evaluate((reSrc) => {
    const re = new RegExp(reSrc, 'i');
    const btns = [...document.querySelectorAll('button, a, [role="button"]')].filter((b) =>
      re.test((b.innerText || '').replace(/\s+/g, ' '))
    );
    return btns.map((b, i) => {
      b.setAttribute('data-sc-renew', String(i));
      let card = b;
      for (let k = 0; k < 12 && card.parentElement; k++) {
        card = card.parentElement;
        const t = card.innerText || '';
        if (/renewal/i.test(t) && /node/i.test(t) && /software/i.test(t)) break;
      }
      const lines = (card.innerText || '').split('\n').map((l) => l.trim()).filter(Boolean);
      const skipWord = /^(live|offline|online|running|stopped|starting|suspended|expired)$/i;
      return {
        i,
        name: lines.find((l) => !skipWord.test(l) && l.length < 40) || `server${i}`,
        text: lines.join(' | ').slice(0, 400),
        btn: (b.innerText || '').trim().replace(/\s+/g, ' '),
        disabled: !!(b.disabled || b.getAttribute('aria-disabled') === 'true')
      };
    });
  }, RENEW_BTN_RE.source);
}

async function grabMessages(page) {
  const st = await getPageState(page).catch(() => ({ text: '' }));
  return st.text
    .split('\n').map((l) => l.trim())
    .filter((l) => l.length > 3 && l.length < 140 && !/^[A-Z ]{3,14}$/.test(l) && /(renew|success|insufficient|not enough|failed|error|credit|already|too early)/i.test(l))
    .slice(0, 6);
}

async function confirmDialog(page) {
  const dlg = page
    .locator('[role="dialog"], [class*="modal" i], .swal2-popup')
    .locator('button')
    .filter({ hasText: /confirm|renew|yes|ok|proceed|pay|continue/i })
    .filter({ hasNotText: /cancel|close|no\b/i })
    .last();
  if (await dlg.isVisible().catch(() => false)) {
    log(`[RENEW] Confirming: "${((await dlg.textContent().catch(() => '')) || '').trim()}"`);
    await dlg.click().catch(() => {});
    await page.waitForTimeout(3000);
  }
}

async function checkRenewal() {
  if (renewing || !context) return;
  renewing = true;
  log('[RENEW] Checking...');
  const page = await context.newPage();
  try {
    await page.goto(`${BASE}/dashboard/servers`, { waitUntil: 'domcontentloaded', timeout: 45000 });
    await waitForText(page, /renewal|no servers|create server/i, 20000);
    await page.waitForTimeout(2500);

    const st = await getPageState(page);
    if (isLoginPage(st)) { log('[RENEW] ❌ NOT LOGGED IN — update REMEMBER_TOKEN'); return; }

    if (looksBlocked(st)) { log('[RENEW] ⚠ The panel is showing a block page (WAF/CrowdSec) for this IP'); return; }

    const cards = await readRenewCards(page);
    if (!cards.length) {
      const lines = st.text.split('\n').map((l) => l.trim()).filter((l) => /renew|due|credit|day/i.test(l)).slice(0, 12);
      log(`[RENEW] ⚠ No renewal button found on the server list. Relevant lines: ${JSON.stringify(lines)}`);
      return;
    }

    // The page only shows a date ("Due Nov 29"); the panel's API may have the exact time
    const apiRes = await apiCall(page, '/api/user/servers');
    const apiServers = parseServersPayload(apiRes.json);
    if (!loggedServerFields) {
      loggedServerFields = true;
      if (apiServers.length) {
        const first = apiServers[0];
        const dueish = Object.entries(first).filter(([k]) => /(renew|due|expire)/i.test(k)).map(([k, v]) => `${k}=${JSON.stringify(v).slice(0, 60)}`);
        log(`[RENEW] Server API fields: ${Object.keys(first).sort().join(', ')}\n  due-related: ${dueish.join(' | ') || '(none)'}`);
      } else {
        log(`[RENEW] Server API gave nothing (http ${apiRes.status}) → using the dates shown on the page`);
      }
    }

    for (const card of cards) {
      const tag = `[RENEW:${card.name}]`;
      const due = parseDue(card.text);
      const overdue = /overdue|expired|suspended/i.test(card.text);
      const apiDue = extractDue(findApiServer(apiServers, card.name, cards.length) || {});
      const hoursLeft = apiDue ? (apiDue.ms - Date.now()) / 3.6e6 : null;
      const when = apiDue
        ? `due in ${fmtHours(hoursLeft)} (API: ${apiDue.key})`
        : due ? `${due.label} → ${due.daysLeft}d left (date only)` : 'no due date';
      log(`${tag} ${when} | button: "${card.btn}"${card.disabled ? ' [disabled]' : ''}`);

      let isDue;
      if (overdue) isDue = true;
      else if (hoursLeft !== null) isDue = hoursLeft <= RENEW_HOURS_BEFORE;
      else if (due) isDue = due.daysLeft <= RENEW_DAYS_BEFORE;
      else { log(`${tag} ⚠ Couldn't read the due date → skipping. Card text: ${card.text}`); continue; }

      if (!isDue) {
        log(`${tag} ⏳ Not due yet (renewing at ≤ ${hoursLeft !== null ? `${RENEW_HOURS_BEFORE}h` : `${RENEW_DAYS_BEFORE}d`} left). Skipping.`);
        continue;
      }
      if (card.disabled) { log(`${tag} ⚠ Renew button is disabled → site not allowing renewal yet`); continue; }
      if (Date.now() - (renewAttempts[card.name] || 0) < 3 * 3600 * 1000) {
        log(`${tag} ⚠ Already tried to renew in the last 3h but it didn't take effect → not spending credits again yet`);
        continue;
      }
      if (RENEW_DRY_RUN) { log(`${tag} 🧪 DRY RUN — would click "${card.btn}"`); continue; }

      log(`${tag} ✅ Renewal due → clicking "${card.btn}"`);
      renewAttempts[card.name] = Date.now();
      const fresh = (await readRenewCards(page)).find((c) => c.name === card.name) || card;
      await page.locator(`[data-sc-renew="${fresh.i}"]`).first().click({ timeout: 10000 });
      await page.waitForTimeout(3000);
      await confirmDialog(page);

      const msgs = await grabMessages(page);
      if (msgs.length) log(`${tag} Page messages:\n  ${msgs.join('\n  ')}`);

      // Verify: reload and see if the due date moved forward
      await page.reload({ waitUntil: 'domcontentloaded', timeout: 45000 });
      await waitForText(page, /renewal/i, 20000);
      await page.waitForTimeout(2500);
      const after = (await readRenewCards(page)).find((c) => c.name === card.name);
      const afterDue = after ? parseDue(after.text) : null;
      const afterApi = extractDue(findApiServer(parseServersPayload((await apiCall(page, '/api/user/servers')).json), card.name, cards.length) || {});
      const movedExact = !!(afterApi && apiDue && afterApi.ms > apiDue.ms + 3600e3);
      const movedDate = !!(afterDue && (!due || afterDue.dueMs > due.dueMs));
      if (movedExact || movedDate) {
        log(`${tag} ✅ Renewed — ${afterApi ? `now due in ${fmtHours((afterApi.ms - Date.now()) / 3.6e6)}` : `${afterDue.label} (${afterDue.daysLeft}d left)`}`);
        delete renewAttempts[card.name];
      } else {
        log(`${tag} ⚠ Clicked, but the due date didn't change (now: ${afterApi ? fmtHours((afterApi.ms - Date.now()) / 3.6e6) : afterDue ? afterDue.label : 'unreadable'}). Not enough credits?`);
      }
    }
  } catch (e) {
    log(`[RENEW] ERROR: ${e.message}`);
  } finally {
    renewing = false;
    await page.close().catch(() => {});
  }
}

// ==================== MAIN ====================
async function main() {
  log(`[START] 🚀 SkyCastle bot online (renew ≤ ${RENEW_HOURS_BEFORE}h before due${RENEW_DRY_RUN ? ', DRY RUN' : ''})`);
  log(`[START] Discord logging → afk: ${DISCORD_AFK_URL ? 'ON' : 'off'} | renewal: ${DISCORD_RENEW_URL ? 'ON' : 'off'}`, { discord: false });
  await initBrowser();
  const ok = await startAFK();
  if (!ok) log('[AFK] Initial start failed — the 30s watchdog will keep retrying');
  await checkRenewal();
  setInterval(checkRenewal, RENEW_CHECK_MS);
  setInterval(afkTick, AFK_TICK_MS);
}

if (require.main === module) {
  if (!TOKEN) {
    console.error('[FATAL] REMEMBER_TOKEN env var is not set');
    process.exit(1);
  }
  const server = http.createServer((q, s) => s.end('alive'));
  server.listen(PORT, () => log(`[SERVER] listening on ${PORT}`, { discord: false }));

  process.on('unhandledRejection', (e) => log(`[START] ❌ Unhandled error: ${e && e.message ? e.message : e}`));
  process.on('uncaughtException', (e) => log(`[START] ❌ Uncaught exception: ${e && e.message ? e.message : e}`));
  process.on('SIGTERM', async () => {
    log('[START] 🛑 SIGTERM received — shutting down');
    if (browser) await browser.close().catch(() => {});
    await Promise.all([afkQueue.flush(), renewQueue.flush()]).catch(() => {});
    server.close(() => process.exit(0));
  });

  main();
}

module.exports = { parseDue, RENEW_BTN_RE, DiscordQueue, toMs, extractDue, parseServersPayload, findApiServer, fmtHours };
