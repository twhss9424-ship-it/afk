/**
 * SkyCastle Panel — AFK earner + auto-renewal (real browser session)
 *
 * Env vars:
 *   REMEMBER_TOKEN            (required) value of the `remember_token` cookie
 *   AFK_URL                   optional: full URL of the AFK Earnings page (auto-detected from the sidebar if unset)
 *   RENEW_HOURS_BEFORE        renew when this many hours (or fewer) are left (default 2) — needs exact times from the panel API
 *   DATE_ONLY_MARGIN_H        when only a date (no time of day) is exposed: safety margin in hours (default 12)
 *   RENEW_DRY_RUN=true        log what would be renewed, but never click
 *   DISCORD_AFK_WEBHOOK       optional: AFK logs → Discord
 *   DISCORD_RENEWAL_WEBHOOK   optional: renewal logs → Discord
 *   DISCORD_WEBHOOK           optional: send everything to one channel
 *   AFK_DISCORD_INTERVAL_MIN  how often the routine AFK status line is posted to Discord (default 10)
 */
const http = require('http');
const https = require('https');
const fs = require('fs');
const { spawn } = require('child_process');

const TOKEN = process.env.REMEMBER_TOKEN;
const BASE = (process.env.PANEL_BASE || 'https://panel.skycastle.us').replace(/\/$/, '');
const HOST = new URL(BASE).hostname;
const PORT = process.env.PORT || 10000;
const AFK_URL_ENV = process.env.AFK_URL || '';
const RENEW_DAYS_BEFORE = parseInt(process.env.RENEW_DAYS_BEFORE || '1', 10);
const RENEW_HOURS_BEFORE = parseFloat(process.env.RENEW_HOURS_BEFORE || '2');
// If the panel only shows a DATE (no time of day), assume the real expiry could be up to this many hours earlier than that date starts (timezone uncertainty)
const DATE_ONLY_MARGIN_H = parseFloat(process.env.DATE_ONLY_MARGIN_H || '12');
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
  const deep = (o, depth, path) => {
    if (!o || typeof o !== 'object' || depth > 3) return null;
    for (const [k, v] of Object.entries(o)) {
      if (v && typeof v === 'object') {
        const r = deep(v, depth + 1, `${path}${k}.`);
        if (r) return r;
      } else if (/(renew|due|expir)/i.test(k)) {
        const ms = toMs(v);
        if (sane(ms)) return { ms, key: `${path}${k}` };
      }
    }
    return null;
  };
  return deep(srv, 0, '');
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

// ---- reading the real expiry time from every clue the page exposes ----
const MONTH_RE = '(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)';

// "Nov 29, 2026, 11:00 AM" / "November 29 at 23:15" / "29 Nov 2026 11:00:30"  →  ms (read as UTC)
function parseHumanDateTime(str, now = Date.now()) {
  const t = String(str);
  const tm = '(\\d{1,2}):(\\d{2})(?::(\\d{2}))?\\s*([AaPp]\\.?[Mm]\\.?)?';
  let mon, day, year, hh, mm, ss, ap;
  let m = t.match(new RegExp(`${MONTH_RE}\\.?\\s+(\\d{1,2})(?:st|nd|rd|th)?(?:,?\\s+(\\d{4}))?,?\\s*(?:at\\s+|@\\s*)?${tm}`, 'i'));
  if (m) {
    [, mon, day, year, hh, mm, ss, ap] = m;
  } else {
    m = t.match(new RegExp(`(\\d{1,2})(?:st|nd|rd|th)?\\s+${MONTH_RE}\\.?,?(?:\\s+(\\d{4}))?,?\\s*(?:at\\s+|@\\s*)?${tm}`, 'i'));
    if (!m) return null;
    [, day, mon, year, hh, mm, ss, ap] = m;
  }
  const mi = MONTHS.indexOf(mon.slice(0, 3).toLowerCase());
  if (mi < 0) return null;
  let h = +hh;
  if (ap) {
    const pm = /p/i.test(ap);
    if (pm && h < 12) h += 12;
    if (!pm && h === 12) h = 0;
  }
  const y = year ? +year : new Date(now).getUTCFullYear();
  let ms = Date.UTC(y, mi, +day, h, +mm, ss ? +ss : 0);
  if (!year && ms < now - 180 * 864e5) ms = Date.UTC(y + 1, mi, +day, h, +mm, ss ? +ss : 0);
  return ms;
}

// "in 36h" / "in 1d 12h 5m" / "5 hours left" / "2 days remaining"  →  hours (needs "in …" or "… left/remaining")
function parseRelativeHours(str) {
  const UNIT = '(?:days?|d|hours?|hrs?|h|minutes?|mins?|m)';
  const SEQ = `((?:\\d+(?:\\.\\d+)?\\s*${UNIT}\\b[\\s,]*(?:and\\s+)?)+)`;
  const s = String(str);
  const m = s.match(new RegExp(`\\bin\\s+${SEQ}`, 'i')) || s.match(new RegExp(`${SEQ}\\s*(?:left|remaining)\\b`, 'i'));
  if (!m) return null;
  let h = 0;
  let found = false;
  for (const x of m[1].matchAll(/(\d+(?:\.\d+)?)\s*(days?|d|hours?|hrs?|h|minutes?|mins?|m)\b/gi)) {
    const n = +x[1];
    const u = x[2].toLowerCase();
    found = true;
    h += u.startsWith('d') ? n * 24 : u.startsWith('h') ? n : n / 60;
  }
  return found ? h : null;
}

// Looks through clue strings (attributes, tooltips, visible lines) for the exact due moment.
// Exact timestamps win over relative text ("in 5h", only ±1h precise).
function bestExactTime(strings, now = Date.now()) {
  const exact = [];
  const rel = [];
  const sane = (ms) => ms !== null && ms > now - 2 * 864e5 && ms < now + 60 * 864e5;
  for (const raw of strings) {
    const s = String(raw);
    const via = `"${s.slice(0, 60)}"`;
    for (const m of s.matchAll(/\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2})?(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?/g)) {
      const ms = toMs(m[0]);
      if (sane(ms)) exact.push({ ms, via, approx: false });
    }
    for (const m of s.matchAll(/\b\d{10,13}\b/g)) {
      const ms = toMs(Number(m[0]));
      if (sane(ms)) exact.push({ ms, via, approx: false });
    }
    const hd = parseHumanDateTime(s, now);
    if (sane(hd)) exact.push({ ms: hd, via, approx: false });
    const rh = parseRelativeHours(s);
    if (rh !== null) rel.push({ ms: now + rh * 3.6e6, via, approx: true });
  }
  const future = exact.filter((e) => e.ms >= now - 5 * 60e3).sort((a, b) => a.ms - b.ms);
  if (future.length) return future[0];
  if (exact.length) return exact.sort((a, b) => b.ms - a.ms)[0]; // all in the past → overdue
  if (rel.length) return rel.sort((a, b) => a.ms - b.ms)[0];
  return null;
}

// Decides whether to renew, and how soon to look again.
//   exact  → real time left
//   date   → only "Due Nov 29" is known: use the EARLIEST the expiry could be (date start − timezone margin)
function decideRenewal({ exact, due, overdue, now = Date.now(), hoursBefore, marginH }) {
  const next = (h) => (h <= 0 ? 5 * 60e3 : Math.max(5 * 60e3, Math.min(30 * 60e3, (h * 3.6e6) / 2)));
  if (overdue) return { isDue: true, basis: 'overdue', hoursLeft: null, nextMs: 5 * 60e3 };
  if (exact) {
    const hoursLeft = (exact.ms - now) / 3.6e6 - (exact.approx ? 1 : 0);
    return { isDue: hoursLeft <= hoursBefore, basis: 'exact', hoursLeft, nextMs: next(hoursLeft - hoursBefore) };
  }
  if (due) {
    const hoursLeft = (due.dueMs - marginH * 3.6e6 - now) / 3.6e6;
    return { isDue: hoursLeft <= hoursBefore, basis: 'date', hoursLeft, nextMs: next(hoursLeft - hoursBefore) };
  }
  return { isDue: false, basis: 'none', hoursLeft: null, nextMs: 30 * 60e3 };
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

const PW_DIR = '/tmp/pw-runtime';

function sh(cmd, opts = {}) {
  return new Promise((resolve, reject) => {
    const c = spawn(cmd, { shell: true, stdio: 'inherit', env: process.env, ...opts });
    c.on('error', reject);
    c.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`"${cmd}" exited with code ${code}`))));
  });
}

// Finds Playwright, and if the host doesn't have it (no package.json / build step), installs it into /tmp.
// Async on purpose, so the HTTP health-check port keeps answering while it downloads.
async function loadPlaywright() {
  // 1) installed normally (package.json + postinstall)
  if (!process.env.PLAYWRIGHT_BROWSERS_PATH) process.env.PLAYWRIGHT_BROWSERS_PATH = '0';
  try { return require('playwright'); } catch (e) {}

  // 2) installed by this script on an earlier start
  process.env.PLAYWRIGHT_BROWSERS_PATH = `${PW_DIR}/browsers`;
  try { return require(`${PW_DIR}/node_modules/playwright`); } catch (e) {}

  // 3) install it now
  log('[BROWSER] Playwright is not installed → installing it now (first start takes 1–2 minutes)...');
  try {
    fs.mkdirSync(PW_DIR, { recursive: true });
    fs.writeFileSync(`${PW_DIR}/package.json`, '{"name":"pw-runtime","private":true}');
    await sh('npm install playwright --no-audit --no-fund', { cwd: PW_DIR });
    await sh('npx playwright install chromium', { cwd: PW_DIR });
    log('[BROWSER] Playwright installed ✅');
    return require(`${PW_DIR}/node_modules/playwright`);
  } catch (e) {
    log(`[START] ❌ Automatic Playwright install failed: ${e.message}`);
    throw e;
  }
}

async function initBrowser() {
  const { chromium } = await loadPlaywright();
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
  // UTC + English so dates the panel formats in the browser are unambiguous for us
  context = await browser.newContext({ userAgent: UA, viewport: { width: 1280, height: 720 }, timezoneId: 'UTC', locale: 'en-US' });

  // images/fonts/media aren't needed → saves RAM and bandwidth on small hosts
  await context.route('**/*', (route) => {
    const t = route.request().resourceType();
    return t === 'image' || t === 'media' || t === 'font' ? route.abort() : route.continue();
  });

  await context.addCookies([{ name: 'remember_token', value: TOKEN, domain: HOST, path: '/', secure: BASE.startsWith('https'), httpOnly: true }]);
  browserStartTime = Date.now();
  log('[BROWSER] Ready');
}

// page.evaluate() that survives the SPA redirecting/reloading mid-call
async function safeEval(page, fn, arg) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await page.evaluate(fn, arg);
    } catch (e) {
      if (attempt >= 3 || !/Execution context was destroyed|navigat/i.test(e.message)) throw e;
      await page.waitForLoadState('domcontentloaded', { timeout: 10000 }).catch(() => {});
      await page.waitForTimeout(1200);
    }
  }
}

async function getPageState(page) {
  return await safeEval(page, () => ({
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
async function apiCallOnce(page, path, method = 'GET', fallback = false, body = {}) {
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

async function apiCall(page, path, method = 'GET', fallback = false, body = {}) {
  for (let i = 0; ; i++) {
    const r = await apiCallOnce(page, path, method, fallback, body);
    if (r.status !== 0 || i >= 3 || !/Execution context was destroyed|navigat/i.test(String(r.err || ''))) return r;
    await page.waitForLoadState('domcontentloaded', { timeout: 10000 }).catch(() => {});
    await page.waitForTimeout(1200);
  }
}

// ==================== AFK ====================
async function findAfkUrl() {
  if (afkUrl) return afkUrl;
  const page = await context.newPage();
  try {
    await page.goto(`${BASE}/dashboard/servers`, { waitUntil: 'domcontentloaded', timeout: 45000 });
    await waitForText(page, /AFK Earnings/i, 20000);
    const href = await safeEval(page, () => {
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
    await afkPage.waitForLoadState('load', { timeout: 15000 }).catch(() => {});
    await waitForText(afkPage, /afk|earn|credit/i, 20000);
    await afkPage
      .waitForFunction(
        () => [...document.querySelectorAll('button, [role="button"]')].some((b) => /\b(start|stop)\b/i.test(b.innerText || '') && !/server/i.test(b.innerText || '')),
        null,
        { timeout: 15000 }
      )
      .catch(() => {});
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
const renewState = {};            // card name → { at, ok }   our last click, and whether it was verified
const loggedEvidence = new Set(); // cards we already printed the "what does the card expose" dump for

// Reads every server card with a renewal button like "1 credit · 3 days", plus every clue on the card about
// the EXACT due time (<time datetime>, tooltips, data-attributes, "in 5h" text)
async function readRenewCards(page) {
  return await safeEval(page, (reSrc) => {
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

      const ev = new Set();
      const add = (label, v) => {
        v = String(v == null ? '' : v).replace(/\s+/g, ' ').trim();
        if (v && v.length <= 120) ev.add(`${label}: ${v}`);
      };
      card.querySelectorAll('time').forEach((t) => { add('datetime', t.getAttribute('datetime')); add('time', t.innerText); });
      card.querySelectorAll('*').forEach((e) => {
        for (const a of ['title', 'aria-label', 'data-tooltip', 'data-title', 'data-tip', 'data-original-title']) {
          if (e.hasAttribute(a)) add(a, e.getAttribute(a));
        }
        for (const a of e.getAttributeNames()) {
          if (/^data-/.test(a) && /(due|renew|expir|next|until|deadline|end)/i.test(a)) add(a, e.getAttribute(a));
        }
      });

      // the element showing "Due …", so Node can hover it and read a tooltip
      let dueEl = null;
      for (const e of card.querySelectorAll('*')) {
        const t = (e.innerText || '').trim();
        if (/\bdue\b/i.test(t) && /\d/.test(t) && t.length < 80 && (!dueEl || t.length < (dueEl.innerText || '').trim().length)) dueEl = e;
      }
      if (dueEl) dueEl.setAttribute('data-sc-due', String(i));

      const per = (b.innerText || '').match(/(\d+)\s*days?/i);
      return {
        i,
        name: lines.find((l) => !skipWord.test(l) && l.length < 40) || `server${i}`,
        text: lines.join(' | ').slice(0, 400),
        textNoBtn: lines.filter((l) => !re.test(l)),
        evidence: [...ev].slice(0, 25),
        hasDueEl: !!dueEl,
        periodDays: per ? +per[1] : null,
        btn: (b.innerText || '').trim().replace(/\s+/g, ' '),
        disabled: !!(b.disabled || b.getAttribute('aria-disabled') === 'true')
      };
    });
  }, RENEW_BTN_RE.source);
}

async function readTooltip(page, i) {
  try {
    await page.locator(`[data-sc-due="${i}"]`).first().hover({ timeout: 3000 });
    await page.waitForTimeout(800);
    const texts = await safeEval(page, () =>
      [...document.querySelectorAll('[role="tooltip"], [class*="tooltip" i], [class*="popover" i], [data-radix-popper-content-wrapper], [data-state="delayed-open"]')]
        .map((e) => (e.innerText || '').replace(/\s+/g, ' ').trim())
        .filter((t) => t && t.length < 160)
    );
    await page.mouse.move(5, 5);
    return texts.map((t) => `tooltip: ${t}`);
  } catch (e) {
    return [];
  }
}

async function loadCards(page, logFields = true) {
  const cards = await readRenewCards(page);
  const apiRes = await apiCall(page, '/api/user/servers');
  const apiServers = parseServersPayload(apiRes.json);
  if (logFields && !loggedServerFields) {
    loggedServerFields = true;
    if (apiServers.length) {
      const first = apiServers[0];
      const dueish = Object.entries(first).filter(([k]) => /(renew|due|expire)/i.test(k)).map(([k, v]) => `${k}=${JSON.stringify(v).slice(0, 60)}`);
      log(`[RENEW] Server API fields: ${Object.keys(first).sort().join(', ')}\n  due-related: ${dueish.join(' | ') || '(none)'}`);
    } else {
      log(`[RENEW] Server API gave nothing (http ${apiRes.status}) → relying on what the page shows`);
    }
  }
  return { cards, apiServers };
}

// Works out the due time for one card from every source, best first: API → card attributes → tooltip → "in 5h" text → date only
async function evaluateCard(page, card, apiServers, cardCount, allowHover = true) {
  const now = Date.now();
  const due = parseDue(card.text, new Date(now));
  const overdue = /overdue|expired|suspended/i.test(card.text);
  let exact = null;
  const apiDue = extractDue(findApiServer(apiServers, card.name, cardCount) || {}, now);
  if (apiDue) exact = { ms: apiDue.ms, via: `API ${apiDue.key}`, approx: false };
  if (!exact) exact = bestExactTime([...card.evidence, ...card.textNoBtn], now);
  let tips = [];
  if (!exact && allowHover && card.hasDueEl) {
    tips = await readTooltip(page, card.i);
    if (tips.length) exact = bestExactTime(tips, now);
  }
  const decision = decideRenewal({ exact, due, overdue, now, hoursBefore: RENEW_HOURS_BEFORE, marginH: DATE_ONLY_MARGIN_H });
  return { due, overdue, exact, decision, tips };
}

function describeEval(ev) {
  const d = ev.decision;
  if (d.basis === 'overdue') return 'OVERDUE / expired';
  if (d.basis === 'exact') return `due in ${fmtHours(d.hoursLeft + (ev.exact.approx ? 1 : 0))} (source: ${ev.exact.via}${ev.exact.approx ? ', ≈±1h' : ''})`;
  if (d.basis === 'date') {
    return `only a date is exposed (${ev.due.label}) → ${d.hoursLeft >= 0 ? `earliest possible expiry in ${fmtHours(d.hoursLeft)}` : `the expiry window opened ${fmtHours(-d.hoursLeft)} ago`}`;
  }
  return 'no due information found';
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

// returns the delay (ms) until the next check
async function checkRenewal() {
  if (renewing || !context) return RENEW_CHECK_MS;
  renewing = true;
  const nextByCard = {};
  log('[RENEW] Checking...');
  const page = await context.newPage();
  try {
    await page.goto(`${BASE}/dashboard/servers`, { waitUntil: 'domcontentloaded', timeout: 45000 });
    await waitForText(page, /renewal|no servers|create server/i, 20000);
    await page.waitForTimeout(2500);

    const st = await getPageState(page);
    if (isLoginPage(st)) { log('[RENEW] ❌ NOT LOGGED IN — update REMEMBER_TOKEN'); return 10 * 60 * 1000; }
    if (looksBlocked(st)) { log('[RENEW] ⚠ The panel is showing a block page (WAF/CrowdSec) for this IP'); return 10 * 60 * 1000; }

    const { cards, apiServers } = await loadCards(page);
    if (!cards.length) {
      const lines = st.text.split('\n').map((l) => l.trim()).filter((l) => /renew|due|credit|day/i.test(l)).slice(0, 12);
      log(`[RENEW] ⚠ No renewal button found on the server list. Relevant lines: ${JSON.stringify(lines)}`);
      return 10 * 60 * 1000;
    }

    for (const card of cards) {
      const tag = `[RENEW:${card.name}]`;
      const ev = await evaluateCard(page, card, apiServers, cards.length);
      nextByCard[card.name] = ev.decision.nextMs;
      log(`${tag} ${describeEval(ev)} | button: "${card.btn}"${card.disabled ? ' [disabled]' : ''}`);

      if ((ev.decision.basis === 'date' || ev.decision.basis === 'none') && !loggedEvidence.has(card.name)) {
        loggedEvidence.add(card.name);
        log(`${tag} ℹ Exact time not found. Card text: ${JSON.stringify(card.text)} | clues: ${JSON.stringify(card.evidence)}${ev.tips.length ? ` | tooltip: ${JSON.stringify(ev.tips)}` : ''}`);
      }
      if (ev.decision.basis === 'none') { log(`${tag} ⚠ Couldn't read any due date → skipping`); continue; }
      if (!ev.decision.isDue) { log(`${tag} ⏳ Not due yet (renewing when ≤ ${RENEW_HOURS_BEFORE}h remain). Skipping.`); continue; }
      if (card.disabled) { log(`${tag} ⚠ Renew button is disabled → site not allowing renewal yet`); continue; }

      // never click twice in a row
      const prev = renewState[card.name];
      const periodMs = (card.periodDays || 3) * 864e5;
      const gap = ev.overdue ? 30 * 60e3 : prev && prev.ok ? Math.max(6 * 3600e3, periodMs / 4) : 3 * 3600e3;
      if (prev && Date.now() - prev.at < gap) {
        log(`${tag} ⚠ Already clicked renew ${Math.round((Date.now() - prev.at) / 60000)} min ago → not clicking again yet`);
        continue;
      }
      if (RENEW_DRY_RUN) { log(`${tag} 🧪 DRY RUN — would click "${card.btn}"`); continue; }

      // Confirm from scratch before spending credits: fresh page load, fresh API data
      log(`${tag} 🔎 Looks due → re-reading from scratch to confirm...`);
      await page.reload({ waitUntil: 'domcontentloaded', timeout: 45000 });
      await waitForText(page, /renewal/i, 20000);
      await page.waitForTimeout(6000);
      const fresh = await loadCards(page, false);
      const card2 = fresh.cards.find((c) => c.name === card.name);
      if (!card2) { log(`${tag} ⚠ Card disappeared after reload → not clicking`); continue; }
      const ev2 = await evaluateCard(page, card2, fresh.apiServers, fresh.cards.length, true);
      const agreeing = !ev.exact || (!!ev2.exact && Math.abs(ev.exact.ms - ev2.exact.ms) <= 3 * 60e3);
      if (!ev2.decision.isDue || !agreeing || card2.disabled) {
        log(`${tag} ⚠ Fresh read disagrees (${describeEval(ev2)}${card2.disabled ? ', button disabled' : ''}) → NOT clicking`);
        nextByCard[card.name] = 5 * 60e3;
        continue;
      }

      log(`${tag} ✅ Confirmed twice: ${describeEval(ev2)} → clicking "${card2.btn}"`);
      renewState[card.name] = { at: Date.now(), ok: false };
      await page.locator(`[data-sc-renew="${card2.i}"]`).first().click({ timeout: 10000 });
      await page.waitForTimeout(3000);
      await confirmDialog(page);

      const msgs = await grabMessages(page);
      if (msgs.length) log(`${tag} Page messages:\n  ${msgs.join('\n  ')}`);

      // Verify: the due time must have moved forward
      await page.reload({ waitUntil: 'domcontentloaded', timeout: 45000 });
      await waitForText(page, /renewal/i, 20000);
      await page.waitForTimeout(2500);
      const v = await loadCards(page, false);
      const card3 = v.cards.find((c) => c.name === card.name);
      const ev3 = card3 ? await evaluateCard(page, card3, v.apiServers, v.cards.length, true) : null;
      const movedExact = !!(ev3 && ev2.exact && ev3.exact && ev3.exact.ms > ev2.exact.ms + 3600e3);
      const movedDate = !!(ev3 && ev2.due && ev3.due && ev3.due.dueMs > ev2.due.dueMs);
      const clearedOverdue = !!(ev3 && ev2.overdue && !ev3.overdue);
      if (movedExact || movedDate || clearedOverdue) {
        log(`${tag} ✅ Renewed — ${describeEval(ev3)}`);
        renewState[card.name].ok = true;
        nextByCard[card.name] = ev3.decision.nextMs;
      } else {
        log(`${tag} ⚠ Clicked, but the due time didn't move (now: ${ev3 ? describeEval(ev3) : 'card not found'}). Not enough credits?`);
        nextByCard[card.name] = 30 * 60e3;
      }
    }
    return Math.min(RENEW_CHECK_MS, ...Object.values(nextByCard));
  } catch (e) {
    log(`[RENEW] ERROR: ${e.message}`);
    return 10 * 60 * 1000;
  } finally {
    renewing = false;
    await page.close().catch(() => {});
  }
}


// Render's free tier puts a web service to sleep (SIGTERM) after 15 min without inbound web traffic.
// This pings our own public URL (Render sets RENDER_EXTERNAL_URL) so the service stays awake.
// It can't WAKE a service that has already gone to sleep — for that, also add a free external monitor (e.g. UptimeRobot).
function keepAlive() {
  const target = process.env.KEEPALIVE_URL || process.env.RENDER_EXTERNAL_URL;
  if (!target) return;
  const every = (parseFloat(process.env.KEEPALIVE_SEC || '600') || 600) * 1000;
  const ping = () => {
    try {
      const u = new URL(target);
      const req = (u.protocol === 'http:' ? http : https).get(u, (res) => res.resume());
      req.on('error', () => {});
      req.setTimeout(10000, () => req.destroy());
    } catch (e) {}
  };
  setInterval(ping, every);
  log(`[START] Keep-awake ping → ${target} every ${Math.round(every / 60000)} min`, { discord: false });
}

// ==================== MAIN ====================
async function main() {
  log(`[START] 🚀 SkyCastle bot online (renew ≤ ${RENEW_HOURS_BEFORE}h before due${RENEW_DRY_RUN ? ', DRY RUN' : ''})`);
  log(`[START] Discord logging → afk: ${DISCORD_AFK_URL ? 'ON' : 'off'} | renewal: ${DISCORD_RENEW_URL ? 'ON' : 'off'}`, { discord: false });
  let ready = false;
  for (let attempt = 1; attempt <= 5 && !ready; attempt++) {
    try {
      await initBrowser();
      ready = true;
    } catch (e) {
      log(`[START] Browser start-up failed (attempt ${attempt}/5): ${String(e.message).split('\n')[0]}${attempt < 5 ? ' — retrying in 2 min' : ' — giving up'}`);
      if (attempt < 5) await sleep(120000);
    }
  }
  if (!ready) return;
  const ok = await startAFK();
  if (!ok) log('[AFK] Initial start failed — the 30s watchdog will keep retrying');
  setInterval(afkTick, AFK_TICK_MS);
  const renewLoop = async () => {
    let next = RENEW_CHECK_MS;
    try { next = await checkRenewal(); } catch (e) { log(`[RENEW] ERROR: ${e.message}`); next = 10 * 60 * 1000; }
    log(`[RENEW] Next check in ${Math.round(next / 60000)} min`, { discord: false });
    setTimeout(renewLoop, next);
  };
  renewLoop();
}

if (require.main === module) {
  if (!TOKEN) {
    console.error('[FATAL] REMEMBER_TOKEN env var is not set');
    process.exit(1);
  }
  const server = http.createServer((q, s) => s.end('alive'));
  server.listen(PORT, () => log(`[SERVER] listening on ${PORT}`, { discord: false }));
  keepAlive();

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

module.exports = { parseDue, RENEW_BTN_RE, DiscordQueue, toMs, extractDue, parseServersPayload, findApiServer, fmtHours, parseHumanDateTime, parseRelativeHours, bestExactTime, decideRenewal };
