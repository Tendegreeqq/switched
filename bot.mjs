import { chromium } from 'playwright-core';
import fs from 'node:fs';
import path from 'node:path';

/* ------------------------------------------------------------------ */
/* Shared helpers (each site body keeps its own copies so the two      */
/* implementations stay independent and cannot shadow each other)      */
/* ------------------------------------------------------------------ */

const ARTIFACTS = 'artifacts';
fs.mkdirSync(ARTIFACTS, { recursive: true });

const USER = process.env.SC_USERNAME;
const PASS = process.env.SC_PASSWORD;
const HEADLESS = /^(1|true|yes|on)$/i.test(String(process.env.HEADLESS || '').trim());

// A residential exit is the only reliable way past cuttty.com's Turnstile: the
// widget rejects datacenter IPs most of the time.
const SW_PROXY = process.env.SW_PROXY || process.env.PROXY || '';

// cuttty.com's Turnstile is the one gate that keeps failing on datacenter
// IPs, so Cuty is opt-in instead of on by default.
const CUTY_ENABLED = /^(1|true|yes|on)$/i.test(String(process.env.CUTY_ENABLED || '').trim());

function proxyConfig(raw) {
  if (!raw) return undefined;
  try {
    const u = new URL(raw);
    const port = u.port || (u.protocol === 'http:' ? '80' : '1080');
    const cfg = { server: `${u.protocol}//${u.hostname}:${port}` };
    if (u.username) {
      cfg.username = decodeURIComponent(u.username);
      cfg.password = decodeURIComponent(u.password || '');
    }
    return cfg;
  } catch {
    return { server: raw };
  }
}

function findChrome() {
  const candidates = [
    process.env.CHROME_PATH,
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ].filter(Boolean);
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  throw new Error('No Chrome/Chromium binary found. Set CHROME_PATH.');
}

/* ------------------------------------------------------------------ */

/* Site 1: panel.switched.cloud (Laravel + Filament, DOM driven) */
async function runSwitched(page, context) {
const BASE = 'https://panel.switched.cloud';
const TOKENS_URL = `${BASE}/tokens`;
const ARTIFACTS = 'artifacts';

const flat = (value, size = 160) => (value || '').replace(/\s+/g, ' ').trim().slice(0, size);
const escapeRx = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const flag = (value, fallback = false) => {
  if (value === undefined || value === null || value === '') return fallback;
  return /^(1|true|yes|on)$/i.test(String(value).trim());
};
const num = (value, fallback) => {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
};

const USER = process.env.SC_USERNAME;
const PASS = process.env.SC_PASSWORD;

// Linkvertise cannot finish on a datacenter IP: instead of "Watch Ads" it only
// offers a ~60 minute wait wall. It stays off unless explicitly enabled.
const LINKVERTISE_ENABLED = flag(process.env.LINKVERTISE_ENABLED, false);

const ENABLED = (process.env.PROVIDERS || 'streak,adfocus,cuty,runtime')
  .split(',')
  .map((s) => s.trim().toLowerCase())
  .filter(Boolean);

if (!CUTY_ENABLED) {
  const cutyIndex = ENABLED.indexOf('cuty');
  if (cutyIndex !== -1) ENABLED.splice(cutyIndex, 1);
  console.log('cuty: skipped by default (set CUTY_ENABLED=1 to enable)');
}

const MAX_LINKVERTISE = num(process.env.MAX_LINKVERTISE, 10);
const MAX_ADFOCUS = num(process.env.MAX_ADFOCUS, 4);
const MAX_CUTY = num(process.env.MAX_CUTY, 2);
const ADFOCUS_RETRIES = num(process.env.ADFOCUS_RETRIES, 2);
const CUTY_RETRIES = num(process.env.CUTY_RETRIES, 1);
const CUTY_BUDGET_MIN = num(process.env.CUTY_BUDGET_MIN, 6);
const LINKVERTISE_WAIT_MIN = num(process.env.LINKVERTISE_WAIT_MIN, 0);
const LINKVERTISE_TOTAL_MIN = num(process.env.LINKVERTISE_TOTAL_MIN, 20);

// How many Cloud Tokens to convert into runtime at the end of a run:
// a positive number, 'all' for the whole balance, or 0/off to disable.
const RUNTIME_TOKENS = String(process.env.RUNTIME_TOKENS || '1').trim().toLowerCase();

if (!USER || !PASS) {
  console.error('ERROR: SC_USERNAME and SC_PASSWORD are required.');
  process.exit(1);
}

fs.mkdirSync(ARTIFACTS, { recursive: true });

// A residential exit is the only reliable way past cuttty.com's Turnstile: the
// widget rejects datacenter IPs, and no amount of clicking changes that.
const SW_PROXY = process.env.SW_PROXY || process.env.PROXY || '';

function proxyConfig(raw) {
  if (!raw) return undefined;
  try {
    const u = new URL(raw);
    const port = u.port || (u.protocol === 'http:' ? '80' : '1080');
    const cfg = { server: `${u.protocol}//${u.hostname}:${port}` };
    if (u.username) {
      cfg.username = decodeURIComponent(u.username);
      cfg.password = decodeURIComponent(u.password || '');
    }
    return cfg;
  } catch {
    return { server: raw };
  }
}


function findChrome() {
  const candidates = [
    process.env.CHROME_PATH,
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ].filter(Boolean);
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  throw new Error('No Chrome/Chromium binary found. Set CHROME_PATH.');
}

function hostIs(url, host) {
  try {
    return new URL(url).hostname === host;
  } catch {
    return false;
  }
}

const startedAt = Date.now();


// The earn callback is the panel URL the ad sends you back to. Seeing it means
// the provider registered the view; not seeing it means the ad never counted.
let lastCallback = '';
page.on('request', (request) => {
  const url = request.url();
  if (url.includes('/tokens/back/')) lastCallback = url;
});

async function screenshot(name, target = page) {
  await target.screenshot({ path: path.join(ARTIFACTS, name), fullPage: true }).catch(() => {});
}

async function gotoWithRetry(url, attempts = 2) {
  let lastError;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      const response = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60000 });
      if (response && (response.status() >= 500 || response.status() === 403)) {
        throw new Error(`HTTP ${response.status()}`);
      }
      return;
    } catch (error) {
      lastError = error;
      console.log(`Navigation attempt ${attempt}/${attempts} failed: ${error.message.split('\n')[0]}`);
      if (attempt < attempts) await page.waitForTimeout(2000);
    }
  }
  throw lastError;
}

/* ------------------------------------------------------------------ */
/* Cloudflare Turnstile                                                */
/* ------------------------------------------------------------------ */

async function turnstileToken(target = page) {
  return target.$eval('input[name="cf-turnstile-response"]', (el) => el.value).catch(() => '');
}

// cuty.io marks the container with data-captcha="unsolved" and flips it when the
// check passes, so that attribute is a more reliable signal than the token.
async function turnstileStatus(target = page) {
  return target
    .evaluate(() => {
      const el = document.querySelector('.cf-turnstile, [data-sitekey]');
      const input = document.querySelector('input[name="cf-turnstile-response"]');
      let response = '';
      try {
        response = window.turnstile?.getResponse?.() || '';
      } catch {}
      return {
        present: Boolean(el),
        state: el ? el.getAttribute('data-captcha') || '' : '',
        token: (input && input.value) || response || '',
        rendered: el ? el.children.length > 0 && el.getBoundingClientRect().height > 20 : false,
      };
    })
    .catch(() => ({ present: false, state: '', token: '', rendered: false }));
}

const turnstileSolvedState = (state) => /solved|valid|success/i.test(state || '');

// The token is only exposed when the widget renders a hidden input. Some sites
// drive it purely through a JS callback, so also watch the widget iframe.
async function turnstileIframeSolved(target = page) {
  for (const frame of target.frames()) {
    if (!/challenges\.cloudflare\.com/.test(frame.url())) continue;
    const text = await frame.evaluate(() => document.body?.innerText || '').catch(() => '');
    if (/\bsuccess\b|verification complete/i.test(text)) return true;
  }
  return false;
}

// Cloudflare renders the checkbox inside a closed shadow root, so selectors never
// reach it. Dispatching trusted input through CDP at the container's coordinates
// is what actually passes (same trick as the vylo-era scripts). Focus emulation
// keeps Cloudflare's visibility checks happy on a headless xvfb tab.
const cdpSessions = new WeakMap();

async function cdpFor(target) {
  if (!target || typeof context.newCDPSession !== 'function') return null;
  let session = cdpSessions.get(target);
  if (session) return session;
  session = await context.newCDPSession(target).catch(() => null);
  if (!session) return null;
  await session.send('Emulation.setFocusEmulationEnabled', { enabled: true }).catch(() => {});
  cdpSessions.set(target, session);
  return session;
}

async function humanClick(target, x, y) {
  const sx = Math.max(1, x - 40);
  const sy = Math.max(1, y - 20);
  const cdp = await cdpFor(target);

  if (cdp) {
    const send = (type, extra = {}) =>
      cdp.send('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1, ...extra }).catch(() => {});
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: sx, y: sy, button: 'none' }).catch(() => {});
    await target.waitForTimeout(80);
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'none' }).catch(() => {});
    await target.waitForTimeout(100);
    await send('mousePressed');
    await target.waitForTimeout(70);
    await send('mouseReleased');
    return;
  }

  await target.mouse.move(sx, sy, { steps: 8 }).catch(() => {});
  await target.mouse.move(x, y, { steps: 12 }).catch(() => {});
  await target.mouse.down().catch(() => {});
  await target.waitForTimeout(60);
  await target.mouse.up().catch(() => {});
}

// Returns the token, the sentinel '__solved__' when the widget reports success
// without exposing a token, or '' when it never completed.
//
// Every locator call here MUST pass a short timeout: the default 30s makes a
// single probe take half a minute, and the challenge expires while we wait.
async function passTurnstile(target = page, attempts = 4) {
  let status = await turnstileStatus(target);
  if (status.token) return status.token;
  if (status.state && status.state !== 'unsolved') return '__solved__';

  for (let attempt = 0; attempt < attempts; attempt++) {
    // Give a slow CDN time to actually paint the widget; an empty container
    // swallows clicks without doing anything.
    for (let i = 0; i < 20 && !status.rendered; i++) {
      await target.waitForTimeout(1000);
      status = await turnstileStatus(target);
      if (status.token) return status.token;
    }

    // A widget that reported an error (blocked IP, expired challenge) never
    // recovers on its own; reset it so the next click starts a fresh check.
    if (status.state && !['unsolved', 'loading', 'interactive', 'solved', 'valid', 'success'].includes(status.state)) {
      console.log(`Turnstile: state=${status.state}; resetting the widget.`);
      await target.evaluate(() => {
        try {
          window.turnstile?.reset?.();
        } catch {}
      }).catch(() => {});
      await target.waitForTimeout(2500);
    }

    let clicked = false;

    // 1) Click the checkbox inside the Cloudflare frame when one is exposed.
    for (const frame of target.frames()) {
      if (!/challenges\.cloudflare\.com/.test(frame.url())) continue;
      const box = await frame
        .locator('label.cb-lb, .cb-lb, #challenge-stage, input[type="checkbox"]')
        .first()
        .boundingBox({ timeout: 1200 })
        .catch(() => null);
      if (!box || box.width < 4 || box.height < 4) continue;
      const x = box.x + box.width / 2;
      const y = box.y + box.height / 2;
      await humanClick(target, x, y);
      console.log(`Turnstile attempt ${attempt + 1}: clicked iframe checkbox (${Math.round(x)}, ${Math.round(y)})`);
      clicked = true;
      break;
    }

    // 2) Fall back to the widget container. On the Zaleris login page the
    //    checkbox has no labelled element, but a click near its top-left corner
    //    lands on the iframe checkbox and passes.
    if (!clicked) {
      const box = await target
        .locator('.cf-turnstile, [data-sitekey]')
        .first()
        .boundingBox({ timeout: 2000 })
        .catch(() => null);
      if (box) {
        const x = box.x + Math.min(25, box.width / 6);
        // The checkbox sits near the vertical centre on this widget; y+20 is a
        // second chance for the shorter variants. Two clicks cost nothing.
        const yCenter = box.y + box.height / 2;
        await humanClick(target, x, yCenter);
        console.log(`Turnstile attempt ${attempt + 1}: clicked widget centre (${Math.round(x)}, ${Math.round(yCenter)})`);
        await target.waitForTimeout(2500);
        let seen = await turnstileStatus(target);
        if (!seen.token && !turnstileSolvedState(seen.state)) {
          await humanClick(target, x, box.y + Math.min(20, box.height / 2));
          console.log(`Turnstile attempt ${attempt + 1}: clicked widget top (${Math.round(x)}, ${Math.round(box.y + Math.min(20, box.height / 2))})`);
        }
        clicked = true;
      } else {
        console.log(`Turnstile attempt ${attempt + 1}: widget not found at ${flat(target.url(), 90)}`);
      }
    }

    // 3) Last resort: hit the middle of the challenge iframe as well.
    if (clicked) {
      for (const frame of target.frames()) {
        if (!/challenges\.cloudflare\.com/.test(frame.url())) continue;
        const fb = await frame.locator('body').boundingBox({ timeout: 800 }).catch(() => null);
        if (!fb || fb.width < 20 || fb.height < 10) continue;
        await humanClick(target, fb.x + fb.width / 2, fb.y + fb.height / 2);
        break;
      }
    }

    for (let i = 0; i < 12; i++) {
      await target.waitForTimeout(1500);
      status = await turnstileStatus(target);
      if (status.token) return status.token;
      if (status.state && status.state !== 'unsolved') return '__solved__';
      if (await turnstileIframeSolved(target)) {
        await target.waitForTimeout(1200);
        status = await turnstileStatus(target);
        return status.token || '__solved__';
      }
    }
    console.log(`Turnstile attempt ${attempt + 1}: no token (state=${status.state || 'n/a'})`);
  }
  return '';
}

/* ------------------------------------------------------------------ */
/* Session / panel helpers                                             */
/* ------------------------------------------------------------------ */

async function login() {
  await gotoWithRetry(TOKENS_URL);

  const pageState = await Promise.race([
    page.locator('#login').waitFor({ state: 'visible', timeout: 45000 }).then(() => 'login'),
    page.locator('.ph-eco-card').first().waitFor({ state: 'visible', timeout: 45000 }).then(() => 'tokens'),
  ]).catch(() => null);

  if (pageState === 'tokens') {
    console.log('Session already active.');
    return;
  }

  if (pageState !== 'login') {
    await screenshot('login-form-missing.png');
    throw new Error(`Login form not found at ${page.url()}`);
  }

  await page.fill('#login', USER);
  await page.fill('#password', PASS);
  await page.check('#remember').catch(() => {});
  await page.waitForTimeout(1200);

  const token = await passTurnstile();
  if (!token) {
    await screenshot('turnstile-failed.png');
    throw new Error('Cloudflare Turnstile did not complete.');
  }
  console.log('Turnstile passed.');

  await Promise.all([
    page.waitForNavigation({ waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => {}),
    page.click('button[type="submit"]'),
  ]);

  for (let i = 0; i < 30; i++) {
    if (hostIs(page.url(), 'panel.switched.cloud')) break;
    await page.waitForTimeout(1000);
  }

  if (!hostIs(page.url(), 'panel.switched.cloud')) {
    await screenshot('login-failed.png');
    throw new Error(`Login did not return to the panel (still at ${page.url()}).`);
  }
  console.log('Login successful.');
}

async function loadTokensPage(timeout = 20000) {
  try {
    await gotoWithRetry(TOKENS_URL);
  } catch {
    return false;
  }

  try {
    await Promise.race([
      page.locator('.ph-eco-card').first().waitFor({ state: 'visible', timeout }),
      page.locator('#login').waitFor({ state: 'visible', timeout }).then(() => {
        throw new Error('login-page');
      }),
    ]);
    return true;
  } catch {
    return false;
  }
}

async function ensureTokensPage() {
  if (!(await loadTokensPage())) {
    await screenshot('unexpected-page.png');
    throw new Error('Tokens page did not render the expected content.');
  }
}

async function reloadTokensPage() {
  // Never reload an ad page: the Cuty ladder often drives the main tab.
  if (!hostIs(page.url(), 'panel.switched.cloud')) return loadTokensPage();
  try {
    await page.reload({ waitUntil: 'domcontentloaded', timeout: 60000 });
    await page.locator('.ph-eco-card').first().waitFor({ state: 'visible', timeout: 20000 });
    return true;
  } catch {
    return loadTokensPage();
  }
}

async function readState() {
  const state = await page.evaluate(() => {
    const cards = [...document.querySelectorAll('.ph-eco-card')];
    const streakCard = cards.find(
      (card) => card.querySelector('.ph-eco-title')?.textContent.trim() === 'Daily streak',
    );
    const balance = document.querySelector('.ph-eco-value')?.textContent.trim() || '';
    const saved = document.body.innerText.match(/([\d.]+) of a Cloud Token saved/i);
    return {
      balance,
      saved: saved ? saved[1] : '',
      streak: streakCard?.innerText || '',
      hasStreak: Boolean(streakCard),
    };
  });
  const claimed = /come back tomorrow/i.test(state.streak) || /·\s*claimed/i.test(state.streak);
  return { ...state, claimed };
}

function parseToast(body) {
  const match = body.match(/<h3 class="fi-no-notification-title">([\s\S]*?)<\/h3>/);
  return match ? match[1].replace(/<[^>]+>/g, '').trim() : '';
}

async function postClaim() {
  let last = { status: 0, toast: '', onPanel: false };

  for (let attempt = 1; attempt <= 3; attempt++) {
    const html = await page.content();
    const csrf = (html.match(/name="csrf-token" content="([^"]+)"/) || [])[1];
    if (!csrf) {
      last = { status: 0, toast: 'missing csrf', onPanel: false };
      return last;
    }

    let response;
    try {
      response = await context.request.post(`${BASE}/tokens/streak`, {
        form: { _token: csrf },
        headers: { 'X-Requested-With': 'XMLHttpRequest' },
        timeout: 30000,
      });
    } catch (error) {
      console.log(`Claim attempt ${attempt}/3 failed: ${error.message.split('\n')[0]}`);
      if (attempt < 3) {
        await page.waitForTimeout(attempt * 2000);
        continue;
      }
      throw error;
    }

    const status = response.status();
    const body = await response.text();
    const toast = parseToast(body);
    const onPanel = hostIs(response.url(), 'panel.switched.cloud');
    last = { status, toast, onPanel };
    console.log(`Claim attempt ${attempt}/3: HTTP ${status}${toast ? ` (${toast})` : ''}`);

    if (status === 419) {
      await ensureTokensPage();
      continue;
    }
    if (status >= 500 && attempt < 3) {
      await page.waitForTimeout(attempt * 2000);
      await ensureTokensPage();
      continue;
    }
    return last;
  }

  return last;
}

async function claimDailyStreak() {
  for (let round = 1; round <= 2; round++) {
    await ensureTokensPage();
    const before = await readState();

    if (!before.hasStreak) {
      await screenshot('no-streak-card.png');
      throw new Error('Daily streak card not found on the tokens page.');
    }

    console.log(`Balance: ${before.balance || 'unknown'}${before.saved ? ` (+${before.saved} saved)` : ''}`);
    console.log(`Streak: ${flat(before.streak, 180)}`);

    if (before.claimed) {
      return { result: 'already-claimed', before };
    }

    const posted = await postClaim();

    if (!posted.onPanel && round === 1) {
      console.log('Session expired during the claim; signing in again.');
      await login();
      continue;
    }

    await ensureTokensPage();
    const after = await readState();
    console.log(`Balance after: ${after.balance || 'unknown'}${after.saved ? ` (+${after.saved} saved)` : ''}`);
    console.log(`Streak after: ${flat(after.streak, 180)}`);

    if (after.claimed) {
      return { result: 'claimed', before, after, posted };
    }

    if (round === 1) {
      console.log('Claim was not reflected; re-authenticating and retrying once.');
      await login();
      continue;
    }

    await screenshot('claim-failed.png');
    throw new Error('Claim request finished but the streak still shows as unclaimed.');
  }

  throw new Error('Claim failed after retry.');
}

/* ------------------------------------------------------------------ */
/* Earn-task shared helpers                                            */
/* ------------------------------------------------------------------ */

async function readProvider(provider) {
  const info = await page.evaluate((name) => {
    const row = [...document.querySelectorAll('.ph-earn-row')].find((r) => {
      const t = r.querySelector('.ph-eco-title')?.textContent.trim();
      return t === name;
    });
    if (!row) return null;
    const text = row.innerText;
    const m = text.match(/(\d+)\s+of\s+(\d+)\s+today/i);
    const tomorrow = /come back tomorrow/i.test(text);
    const cta = row.querySelector('button[type="submit"], a');
    return {
      text: text.replace(/\s+/g, ' ').trim(),
      done: m ? Number(m[1]) : tomorrow ? -1 : 0,
      total: m ? Number(m[2]) : 0,
      hasCta: Boolean(cta),
    };
  }, provider);
  return info;
}

function providerBudget(info, max) {
  if (!info) return 0;
  if (!info.hasCta || info.done < 0) return 0;
  const target = info.total > 0 ? Math.min(info.total, max) : max;
  return Math.max(0, target - Math.max(0, info.done));
}

// Close every tab except the ones we still need. The previous version skipped
// linkvertise.com and panel.switched.cloud hosts, so ad tabs were never closed
// and kept burning their wait timers in the background.
function closeExtraPages(keep = new Set([page])) {
  let closed = 0;
  for (const p of context.pages()) {
    if (p.isClosed() || keep.has(p)) continue;
    console.log(`  closing tab: ${flat(p.url(), 110)}`);
    p.close().catch(() => {});
    closed++;
  }
  if (closed) console.log(`Closed ${closed} extra tab(s).`);
}

function newestPage(predicate) {
  const pages = context.pages().filter((p) => !p.isClosed());
  for (let i = pages.length - 1; i >= 0; i--) {
    if (predicate(pages[i])) return pages[i];
  }
  return null;
}

async function clickText(target, regex) {
  return target.evaluate(({ source, flags }) => {
    const rx = new RegExp(source, flags);
    const els = [...document.querySelectorAll('button,a,[role="submit"],[role="button"],input[type="submit"]')].filter((e) => {
      const r = e.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    });
    const el = els.find((e) => rx.test(((e.innerText || e.value || '') + '').replace(/\s+/g, ' ').trim()));
    if (!el) return false;
    el.click();
    return true;
  }, { source: regex.source, flags: regex.flags });
}

async function clickByText(target, text) {
  return clickText(target, new RegExp(`^${escapeRx(text)}$`, 'i'));
}

// Click the earn button and return whichever tab ends up hosting the ad page.
async function openEarnTab(row) {
  const form = row.locator('form[action*="/tokens/earn"]').first();
  if (!(await form.count())) return null;

  const known = new Set(context.pages().filter((p) => !p.isClosed()));
  await form.locator('button[type="submit"]').click({ timeout: 15000 }).catch(() => {});

  const deadline = Date.now() + 20000;
  while (Date.now() < deadline) {
    const fresh = context.pages().filter((p) => !p.isClosed() && !known.has(p));
    if (fresh.length) {
      const tab = fresh[fresh.length - 1];
      await tab.waitForLoadState('domcontentloaded').catch(() => {});
      return tab;
    }
    if (!hostIs(page.url(), 'panel.switched.cloud')) {
      await page.waitForLoadState('domcontentloaded').catch(() => {});
      return page;
    }
    await page.waitForTimeout(500);
  }

  return hostIs(page.url(), 'panel.switched.cloud') ? null : page;
}

// Credit lands server-side a moment after the ad finishes, so re-read the card a
// few times instead of assuming "not visible yet" means "failed".
async function verifyProvider(name, before, tries = 4, delay = 2500) {
  for (let i = 0; i < tries; i++) {
    if (i > 0) await page.waitForTimeout(delay);
    if (!hostIs(page.url(), 'panel.switched.cloud')) {
      await ensureTokensPage().catch(() => {});
    } else {
      await reloadTokensPage();
    }
    const after = await readProvider(name);
    console.log(`[${name.toLowerCase()}] credit check ${i + 1}/${tries}: ${after ? after.text : 'row missing'}`);
    if (after && before && after.done > before.done) return after;
  }
  return null;
}

/* ------------------------------------------------------------------ */
/* AdFoc.us                                                           */
/* ------------------------------------------------------------------ */

async function adfocusAttempt(name) {
  await ensureTokensPage();
  const row = page.locator('.ph-earn-row').filter({ hasText: name }).first();
  const tab = await openEarnTab(row);
  if (!tab) {
    console.log('[adfocus] could not open the ad link.');
    return 'error';
  }
  console.log(`[adfocus] ad page: ${flat(tab.url(), 110)}`);

  const skip = tab.locator('#showSkip a.skip').first();
  let visible = await skip.isVisible().catch(() => false);

  if (!visible) {
    const deadline = Date.now() + 45000;
    while (!visible && Date.now() < deadline) {
      await tab.waitForTimeout(1000);
      visible = await skip.isVisible().catch(() => false);
    }
  }

  // AdFoc.us sometimes serves a placeholder frame first; one reload clears it.
  if (!visible) {
    console.log('[adfocus] skip link late; reloading the ad page once.');
    await tab.reload({ waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => {});
    const deadline = Date.now() + 40000;
    while (!visible && Date.now() < deadline) {
      await tab.waitForTimeout(1000);
      visible = await skip.isVisible().catch(() => false);
    }
  }

  if (!visible) {
    await screenshot('adfocus-skip-missing.png', tab);
    console.log('[adfocus] skip link never appeared.');
    if (tab !== page) await tab.close().catch(() => {});
    return 'error';
  }

  lastCallback = '';
  await Promise.all([
    tab.waitForNavigation({ waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => {}),
    skip.click({ timeout: 10000 }).catch(() => {}),
  ]);
  await tab.waitForTimeout(2500);
  console.log(`[adfocus] back at: ${flat(tab.url(), 110)}`);
  console.log(`[adfocus] callback: ${lastCallback ? flat(lastCallback, 100) : 'not seen'}`);

  if (tab !== page) await tab.close().catch(() => {});
  closeExtraPages(new Set([page]));
  return 'clicked';
}

async function earnAdfocus() {
  const name = 'AdFoc.us';
  let awarded = 0;
  let attempts = 0;
  let misses = 0;
  const maxAttempts = MAX_ADFOCUS + Math.max(0, ADFOCUS_RETRIES);

  while (attempts < maxAttempts) {
    await ensureTokensPage();
    const before = await readProvider(name);
    if (!before) {
      console.log('[adfocus] row missing; stopping.');
      break;
    }

    const budget = providerBudget(before, MAX_ADFOCUS);
    console.log(`[adfocus] attempt ${attempts + 1}/${maxAttempts}: ${before.text}`);
    if (!budget) {
      console.log('[adfocus] quota reached or no call to action; stopping.');
      break;
    }

    attempts++;
    const outcome = await adfocusAttempt(name);
    // Credit can land 10-20s late, so widen the window instead of assuming a
    // missing row means the link failed.
    const after = await verifyProvider(name, before, 6, 4000);

    if (after) {
      awarded++;
      misses = 0;
      console.log(`[adfocus] awarded ${after.done}/${after.total || '?'}.`);
      // Space links out; rapid repeats stop counting on the provider side.
      await page.waitForTimeout(6000);
    } else if (outcome === 'error') {
      misses++;
      if (attempts >= maxAttempts) break;
      console.log('[adfocus] link failed; retrying with a fresh one.');
    } else {
      misses++;
      console.log(`[adfocus] completion not reflected (misses=${misses}); retrying with a fresh link.`);
      // Two silent misses in a row means this IP is no longer being credited.
      if (misses >= 2) {
        console.log('[adfocus] two links in a row did not credit; stopping this provider.');
        break;
      }
    }
  }

  return awarded;
}

/* ------------------------------------------------------------------ */
/* Cuty                                                               */
/* ------------------------------------------------------------------ */

async function cutyPageState(tab) {
  return tab.evaluate(() => {
    const visible = (el) => {
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    };
    const buttons = [...document.querySelectorAll('button, a, [role="button"], input[type="submit"]')]
      .filter(visible)
      .map((el) => ({
        text: ((el.innerText || el.value || '').replace(/\s+/g, ' ').trim() || '').slice(0, 40),
        // Only trust the real disabled flag: class-based guesses produced false
        // positives on cuty's utility classes and blocked clickable buttons.
        disabled: el.disabled === true || el.getAttribute('aria-disabled') === 'true',
        href: el.tagName === 'A' ? el.href : '',
      }))
      .filter((b) => b.text || b.href);
    const input = document.querySelector('input[name="cf-turnstile-response"]');
    const widget = document.querySelector('.cf-turnstile, [data-sitekey]');
    return {
      url: location.href,
      turnstile: Boolean(widget || input),
      captcha: widget ? widget.getAttribute('data-captcha') || '' : '',
      token: input ? input.value : '',
      buttons,
      text: (document.body.innerText || '').replace(/\s+/g, ' ').slice(0, 300),
    };
  }).catch(() => null);
}

// Cuty renders its ladder client-side: the first Continue usually keeps the same
// URL and swaps the body, and the last page hides the destination behind a Go
// link. Drive it by page state instead of waiting for navigations.
async function earnCutyOnce() {
  await ensureTokensPage();
  const row = page.locator('.ph-earn-row').filter({ hasText: 'Cuty' }).first();
  let tab = await openEarnTab(row);
  if (!tab) {
    console.log('[cuty] could not open the task link.');
    return 'error';
  }
  console.log(`[cuty] link opened: ${flat(tab.url(), 120)}`);

  const clicks = new Map();
  const turnstileTries = new Map();
  const deadline = Date.now() + 6 * 60000;
  let captchaBlocked = false;
  let lastUrl = '';
  let stuck = 0;
  let waitRounds = 0;

  for (let step = 0; step < 30; step++) {
    if (Date.now() > deadline) {
      console.log('[cuty] time budget for this link used up.');
      break;
    }
    if (tab.isClosed()) {
      // The ladder sometimes closes its own popup right after the hand-off.
      const next = newestPage((p) => p !== page && !p.isClosed());
      if (next) {
        console.log(`[cuty] adopting new tab: ${flat(next.url(), 110)}`);
        tab = next;
        lastUrl = '';
        continue;
      }
      console.log('[cuty] the ad tab closed itself.');
      break;
    }

    const state = await cutyPageState(tab);
    if (!state) {
      await tab.waitForTimeout(1000);
      continue;
    }

    if (state.url !== lastUrl) {
      lastUrl = state.url;
      stuck = 0;
      console.log(`[cuty] page ${step + 1}: ${flat(state.url, 120)}`);
      console.log(`[cuty] text: ${flat(state.text, 160)}`);
    }

    if (state.url.includes('panel.switched.cloud')) {
      console.log('[cuty] returned to the panel.');
      return 'done';
    }

    // Direct hand-off link: follow it rather than guessing at buttons.
    const panelLink = state.buttons.find((b) => b.href && b.href.includes('panel.switched.cloud'));
    if (panelLink) {
      console.log(`[cuty] following panel link: ${flat(panelLink.href, 120)}`);
      await tab.goto(panelLink.href, { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => {});
      await tab.waitForTimeout(2500);
      continue;
    }

    // cuty flips data-captcha when the check passes, and only then enables the
    // "I am not a robot" button, so the token input alone is not enough.
    const captchaSolved = /solved|valid|success/i.test(state.captcha || '');
    if (state.turnstile && !state.token && !captchaSolved) {
      const tried = turnstileTries.get(state.url) || 0;
      if (tried < 3) {
        turnstileTries.set(state.url, tried + 1);
        const solved = await passTurnstile(tab, 3);
        console.log(`[cuty] turnstile: ${solved ? 'passed' : 'failed'} (data-captcha=${state.captcha || 'n/a'})`);
        if (solved) {
          await tab.waitForTimeout(1000);
          continue;
        }
        await screenshot('cuty-turnstile-failed.png', tab);
        // A parallel/reloaded page starts a fresh challenge; a stale one never recovers.
        if (tried === 1) {
          console.log('[cuty] reloading to get a fresh challenge.');
          await tab.reload({ waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => {});
          await tab.waitForTimeout(3000);
        }
      } else {
        console.log(`[cuty] turnstile still unsolved (data-captcha=${state.captcha || 'n/a'}); giving up on this link.`);
        captchaBlocked = true;
        break;
      }
    }

    // After the captcha cuty shows a countdown ("Please wait 8 Seconds"). That
    // is progress, not a dead end, but the text lingers, so cap how long we
    // honour it and fall through to the buttons afterwards.
    const waiting =
      waitRounds < 12 &&
      (/please wait|waiting for|being prepared|preparing/i.test(state.text) ||
        state.buttons.some((b) => /^(please wait|waiting)$/i.test(b.text)));
    if (waiting) {
      waitRounds++;
      stuck = 0;
      console.log(`[cuty] waiting for the countdown (${waitRounds}/12).`);
      await tab.waitForTimeout(2000);
      continue;
    }

    const action = state.buttons.find(
      (b) =>
        !b.disabled &&
        /^(go|get link|continue|open|click here|proceed|next|verify|i am not a robot|i'?m not a robot)\b/i.test(b.text),
    );

    // The captcha gate is still closed: clicking the disabled button does
    // nothing, so stop instead of spinning for another five minutes.
    const gate = state.buttons.find((b) => b.disabled && /robot|verify/i.test(b.text));
    if (!action && gate) {
      console.log(`[cuty] "${gate.text}" still disabled (data-captcha=${state.captcha || 'n/a'}); stopping.`);
      captchaBlocked = true;
      break;
    }

    if (action) {
      const key = `${state.url}|${action.text}`;
      const count = clicks.get(key) || 0;
      if (count >= 3) {
        stuck++;
        console.log(`[cuty] "${action.text}" clicked ${count}x without progress.`);
      } else {
        clicks.set(key, count + 1);
        console.log(`[cuty] clicking "${action.text}"`);
        stuck = 0;
        waitRounds = 0;
        await clickByText(tab, action.text);
        await tab.waitForLoadState('domcontentloaded').catch(() => {});
        await tab.waitForTimeout(2200);
        continue;
      }
    } else {
      stuck++;
      console.log(`[cuty] no actionable button. Buttons: ${JSON.stringify(state.buttons.slice(0, 8))}`);
    }

    if (stuck >= 3) {
      console.log(`[cuty] the ladder stopped advancing. Buttons: ${JSON.stringify(state.buttons.slice(0, 12))}`);
      break;
    }

    await tab.waitForTimeout(1200);
  }

  // Last resort: any anchor that points back at the panel.
  const hrefs = await tab.evaluate(() => [...document.querySelectorAll('a[href]')].map((a) => a.href)).catch(() => []);
  const panelHref = hrefs.find((h) => h.includes('panel.switched.cloud') || h.includes('/tokens/back/'));
  if (panelHref) {
    console.log(`[cuty] fallback panel link: ${flat(panelHref, 120)}`);
    await tab.goto(panelHref, { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => {});
    await tab.waitForTimeout(2500);
  }

  if (!tab.isClosed() && tab.url().includes('panel.switched.cloud')) return 'done';

  if (!tab.isClosed()) {
    const finalState = await cutyPageState(tab);
    if (finalState) {
      console.log(`[cuty] final page: ${flat(finalState.url, 120)}`);
      console.log(`[cuty] final text: ${flat(finalState.text, 200)}`);
      console.log(`[cuty] final buttons: ${JSON.stringify(finalState.buttons.slice(0, 12))}`);
      for (const frame of tab.frames()) {
        if (!/challenges\.cloudflare\.com/.test(frame.url())) continue;
        const frameText = await frame.evaluate(() => document.body?.innerText || '').catch(() => '');
        console.log(`[cuty] turnstile frame text: ${flat(frameText, 120)}`);
      }
    }
  }

  await screenshot('cuty-final.png', tab);
  return captchaBlocked ? 'captcha' : 'not-credited';
}

async function earnCuty() {
  const name = 'Cuty';
  let awarded = 0;
  let attempts = 0;
  let captchaMisses = 0;
  const maxAttempts = MAX_CUTY + Math.max(0, CUTY_RETRIES);
  const budgetEnd = Date.now() + CUTY_BUDGET_MIN * 60000;

  while (attempts < maxAttempts) {
    if (Date.now() > budgetEnd) {
      console.log(`[cuty] ${CUTY_BUDGET_MIN}m budget used up; stopping.`);
      break;
    }
    await ensureTokensPage();
    const before = await readProvider(name);
    if (!before) {
      console.log('[cuty] row missing; stopping.');
      break;
    }

    const budget = providerBudget(before, MAX_CUTY);
    console.log(`[cuty] attempt ${attempts + 1}/${maxAttempts}: ${before.text}`);
    if (!budget) {
      console.log('[cuty] quota reached or no call to action; stopping.');
      break;
    }

    attempts++;
    const outcome = await earnCutyOnce();
    // Always re-read the card: a lost tab does not mean the callback did not land.
    const after = await verifyProvider(name, before);

    if (after) {
      awarded++;
      console.log(`[cuty] awarded ${after.done}/${after.total || '?'}.`);
    } else if (outcome === 'captcha') {
      // The widget is intermittent: a fresh link gets a fresh challenge, but do
      // not burn the whole daily quota on it.
      captchaMisses++;
      console.log(`[cuty] captcha not passed (${captchaMisses}/2).`);
      if (captchaMisses >= 2) {
        console.log('[cuty] captcha keeps failing; stopping this provider.');
        break;
      }
    } else {
      console.log(`[cuty] not credited (${outcome}).`);
      if (outcome === 'error' && attempts >= 2) break;
    }

    closeExtraPages(new Set([page]));
  }

  return awarded;
}

/* ------------------------------------------------------------------ */
/* Linkvertise (off by default)                                       */
/* ------------------------------------------------------------------ */

async function earnLinkvertise() {
  let awarded = 0;
  const deadline = Date.now() + LINKVERTISE_TOTAL_MIN * 60000;

  for (let round = 0; round < MAX_LINKVERTISE; round++) {
    if (Date.now() > deadline) {
      console.log(`[linkvertise] ${LINKVERTISE_TOTAL_MIN}m budget used up; stopping.`);
      break;
    }

    await ensureTokensPage();
    const before = await readProvider('Linkvertise');
    if (!before) {
      console.log('[linkvertise] row missing; stopping.');
      break;
    }

    const remaining = providerBudget(before, MAX_LINKVERTISE);
    console.log(`[linkvertise] round ${round + 1}: ${before.text}`);
    if (!remaining) break;

    try {
      const row = page.locator('.ph-earn-row').filter({ hasText: 'Linkvertise' }).first();
      const [popup] = await Promise.all([
        context.waitForEvent('page', { timeout: 30000 }).catch(() => null),
        row.locator('a').first().click(),
      ]);
      await page.waitForTimeout(5000);
      const opener = popup || newestPage((p) => p.url().includes('linkvertise.com'));
      if (!opener) {
        console.log('[linkvertise] no Linkvertise tab opened.');
        break;
      }
      await opener.waitForLoadState('domcontentloaded').catch(() => {});
      await opener.waitForTimeout(2000);

      const access = await clickText(opener, /^get access$/i);
      console.log(`[linkvertise] get access clicked: ${access}`);
      await page.waitForTimeout(8000);

      let flow = null;
      let plans = [];
      let planText = '';
      let adWallDetected = false;
      for (let i = 0; i < 30 && !flow; i++) {
        const pagesNow = context.pages().filter((p) => !p.isClosed() && p.url().includes('linkvertise.com'));
        for (const candidate of pagesNow) {
          const info = await candidate.evaluate(() => ({
            plans: [...document.querySelectorAll('lv-membership-plan-option .membership-plan-option')].map((e) => (e.innerText || '').replace(/\s+/g, ' ').trim()),
            text: (document.body.innerText || '').replace(/\s+/g, ' ').slice(0, 400),
          })).catch(() => null);
          if (!info) continue;
          if (/Ad\s*\|?\s*\d\/3/i.test(info.text) && /View|Complete|Done/i.test(info.text)) {
            flow = candidate;
            plans = ['Watch Ads'];
            planText = info.text;
            adWallDetected = true;
            console.log(`[linkvertise] resumed ad wall: ${flat(candidate.url(), 100)}`);
            console.log(`[linkvertise] wall text: ${flat(info.text, 220)}`);
            break;
          }
          if (info.plans.length) {
            flow = candidate;
            plans = info.plans;
            planText = info.text;
            console.log(`[linkvertise] plan page: ${flat(candidate.url(), 100)}`);
            console.log(`[linkvertise] plan text: ${flat(info.text, 220)}`);
            break;
          }
          if (/watch ads/i.test(info.text) || /wait\s+\d+:\d+/i.test(info.text)) {
            flow = candidate;
            plans = [/watch ads/i.test(info.text) ? 'Watch Ads' : 'Wait'];
            planText = info.text;
            console.log(`[linkvertise] plan page (text-only): ${flat(candidate.url(), 100)}`);
            console.log(`[linkvertise] plan text: ${flat(info.text, 220)}`);
            break;
          }
        }
        if (!flow) await page.waitForTimeout(1000);
      }
      if (!flow) {
        console.log('[linkvertise] plan page not found; pages:');
        for (const p of context.pages()) {
          if (p.isClosed()) continue;
          const t = await p.evaluate(() => (document.body.innerText || '').replace(/\s+/g, ' ').slice(0, 160)).catch(() => '');
          console.log(`  ${flat(p.url(), 100)} :: ${t}`);
        }
        closeExtraPages(new Set([page]));
        break;
      }
      console.log(`[linkvertise] plans: ${JSON.stringify(plans)}`);

      if (!plans.some((p) => /watch ads/i.test(p))) {
        const waitMatch = planText.match(/wait\s+(\d+):(\d+)/i);
        const waitSec = waitMatch ? Number(waitMatch[1]) * 60 + Number(waitMatch[2]) : Infinity;
        const withinBudget =
          LINKVERTISE_WAIT_MIN > 0 && Number.isFinite(waitSec) && waitSec <= LINKVERTISE_WAIT_MIN * 60 + 60;

        if (!withinBudget) {
          console.log(
            `[linkvertise] only a ${waitMatch ? `${waitMatch[1]}:${waitMatch[2]}` : 'unknown'} wait is offered and waiting is disabled (LINKVERTISE_WAIT_MIN=${LINKVERTISE_WAIT_MIN}); skipping the rest of this provider.`,
          );
          closeExtraPages(new Set([page]));
          await page.waitForTimeout(1000);
          break;
        }

        console.log(`[linkvertise] only a ${waitMatch[1]}:${waitMatch[2]} wait is offered; waiting for the free option (max ${LINKVERTISE_WAIT_MIN}m)`);
        const waitStart = Date.now();
        let ready = false;
        while (Date.now() - waitStart < waitSec * 1000 + 180000 && Date.now() < deadline) {
          await page.waitForTimeout(15000);
          const pagesNow = context.pages().filter((p) => !p.isClosed() && p.url().includes('linkvertise.com'));
          for (const candidate of pagesNow) {
            const info = await candidate.evaluate(() => ({
              plans: [...document.querySelectorAll('lv-membership-plan-option .membership-plan-option')].map((e) => (e.innerText || '').replace(/\s+/g, ' ').trim()),
              text: (document.body.innerText || '').replace(/\s+/g, ' ').slice(0, 400),
            })).catch(() => null);
            if (!info) continue;
            if (info.plans.some((p) => /watch ads/i.test(p)) || /watch ads/i.test(info.text)) {
              flow = candidate;
              plans = info.plans.length ? info.plans : ['Watch Ads'];
              planText = info.text;
              ready = true;
              console.log(`[linkvertise] wait unlocked a free option; plans: ${JSON.stringify(plans)}`);
              break;
            }
          }
          if (ready) break;
          console.log(`[linkvertise] still waiting (${Math.round((Date.now() - waitStart) / 1000)}s)`);
        }
        if (!ready) {
          console.log('[linkvertise] the wait did not unlock a free option; skipping the rest of this provider.');
          closeExtraPages(new Set([page]));
          await page.waitForTimeout(1000);
          break;
        }
      }

      if (!adWallDetected) {
        const selectedPlan = await flow.evaluate(() => {
          const el = [...document.querySelectorAll('lv-membership-plan-option .membership-plan-option')].find((e) => /watch ads/i.test(e.innerText));
          if (el) {
            el.click();
            return 'plan-option';
          }
          const node = [...document.querySelectorAll('*')].find((e) => e.children.length === 0 && /^watch ads$/i.test((e.textContent || '').trim()));
          if (node) {
            let t = node;
            for (let i = 0; i < 5 && t; i++) {
              if (t.tagName === 'BUTTON' || t.tagName === 'A' || getComputedStyle(t).cursor === 'pointer') break;
              t = t.parentElement;
            }
            if (t) {
              t.click();
              return 'watch-ads-text';
            }
          }
          return null;
        });
        console.log(`[linkvertise] selected plan: ${selectedPlan}`);
        await flow.waitForTimeout(800);
        await flow.evaluate(() => document.querySelector('[data-testid="action-wall-continue-action-btn"]')?.click());
        console.log('[linkvertise] ad wall started.');
        await flow.waitForTimeout(5000);
      } else {
        console.log('[linkvertise] continuing the existing ad wall.');
      }

      let reachedPanel = false;
      let adNumber = 1;
      const wallMatch = planText.match(/Ad\s*\|?\s*(\d)\/3/i);
      if (wallMatch) {
        adNumber = Math.max(1, Number(wallMatch[1]));
        console.log(`[linkvertise] resuming at ad ${adNumber}/3.`);
      }
      while (adNumber <= 3) {
        if (!flow || flow.isClosed()) {
          let next = newestPage((p) => p !== page && p.url().includes('panel.switched.cloud'));
          if (next) {
            reachedPanel = true;
            flow = next;
            break;
          }
          next = newestPage((p) => p.url().includes('linkvertise.com'));
          if (next) {
            console.log(`[linkvertise] adopting new Linkvertise tab: ${flat(next.url(), 100)}`);
            flow = next;
          } else {
            console.log('[linkvertise] flow tab closed unexpectedly.');
            break;
          }
        }
        console.log(`[linkvertise] ad ${adNumber}/3`);
        let learnMore = false;
        for (let i = 0; i < 30; i++) {
          learnMore = await clickText(flow, /^learn more$/i);
          if (learnMore) break;
          await flow.waitForTimeout(1000);
        }
        console.log(`[linkvertise] learn more: ${learnMore}`);
        const waitStart = Date.now();
        let advanced = false;
        while (Date.now() - waitStart < 130000) {
          await flow.waitForTimeout(4000);
          if (flow.isClosed()) break;
          const state = await flow.evaluate(() => ({
            text: document.body.innerText.replace(/\s+/g, ' ').slice(0, 500),
            url: location.href,
            btns: [...document.querySelectorAll('button,a')].filter((e) => {
              const r = e.getBoundingClientRect();
              return r.width > 0 && r.height > 0;
            }).map((e) => (e.innerText || '').trim()).filter(Boolean),
          })).catch(() => null);
          if (!state) continue;
          if (state.url.includes('panel.switched.cloud')) {
            reachedPanel = true;
            break;
          }
          const cont = state.btns.find((b) => /^continue$/i.test(b));
          const getLink = state.btns.find((b) => /get link|open link|claim|open here/i.test(b));
          console.log(`[linkvertise] +${Math.round((Date.now() - waitStart) / 1000)}s ${flat(state.text, 180)}`);
          if (getLink) {
            console.log(`[linkvertise] clicking ${getLink}`);
            await clickText(flow, new RegExp(`^${escapeRx(getLink)}$`, 'i'));
            await flow.waitForTimeout(6000);
            advanced = true;
            break;
          }
          if (cont && /\/3/.test(state.text)) {
            console.log('[linkvertise] clicking Continue');
            await clickText(flow, /^continue$/i);
            await flow.waitForTimeout(6000);
            advanced = true;
            break;
          }
          if (Date.now() - waitStart > 20000 && Date.now() - waitStart < 30000) {
            await clickText(flow, /^learn more$/i);
          }
        }
        if (reachedPanel) break;
        if (!advanced) {
          console.log('[linkvertise] ad did not advance.');
          break;
        }
        adNumber++;
        if (!flow || flow.isClosed()) {
          let adopted = null;
          for (let i = 0; i < 10 && !adopted; i++) {
            adopted = newestPage((p) => p.url().includes('linkvertise.com'));
            if (!adopted) await page.waitForTimeout(1000);
          }
          if (adopted) {
            console.log(`[linkvertise] adopted new Linkvertise tab: ${flat(adopted.url(), 100)}`);
            flow = adopted;
          } else {
            const panelTab = newestPage((p) => p !== page && p.url().includes('panel.switched.cloud'));
            if (panelTab) {
              reachedPanel = true;
              console.log('[linkvertise] new panel tab found after ad.');
              break;
            }
            console.log('[linkvertise] flow tab lost after Continue.');
            break;
          }
        }
        closeExtraPages(new Set([page, flow]));
      }

      if (!reachedPanel) {
        console.log('[linkvertise] final handoff');
        for (const p of context.pages()) {
          if (p !== page && !p.isClosed() && p.url().startsWith(`${BASE}/tokens`) && !p.url().includes('/tokens/back/')) {
            console.log(`[linkvertise] closing stale panel tab: ${flat(p.url(), 100)}`);
            await p.close().catch(() => {});
          }
        }
        for (let i = 0; i < 20; i++) {
          if (!flow || flow.isClosed()) {
            const callback = newestPage((p) => p !== page && p.url().includes('/tokens/back/'));
            if (callback) {
              console.log(`[linkvertise] callback tab found: ${flat(callback.url(), 100)}`);
              reachedPanel = true;
              break;
            }
            const next = newestPage((p) => p.url().includes('linkvertise.com'));
            if (!next) {
              console.log('[linkvertise] no Linkvertise tab left.');
              break;
            }
            flow = next;
          }
          const finalState = await flow.evaluate(() => {
            const btns = [...document.querySelectorAll('button,a,[role="button"]')].filter((e) => {
              const r = e.getBoundingClientRect();
              return r.width > 0 && r.height > 0;
            }).map((e) => (e.innerText || '').trim()).filter(Boolean);
            const hrefs = [...document.querySelectorAll('a')].map((a) => a.href).filter(Boolean);
            return {
              url: location.href,
              text: document.body.innerText.replace(/\s+/g, ' ').slice(0, 400),
              btns,
              hrefs,
            };
          }).catch(() => null);
          if (!finalState) continue;
          console.log(`[linkvertise] final +${i * 4}s ${flat(finalState.text, 160)}`);
          console.log(`[linkvertise] final buttons: ${JSON.stringify(finalState.btns.slice(-12))}`);
          console.log(`[linkvertise] final hrefs: ${JSON.stringify(finalState.hrefs.slice(-8).map((h) => h.slice(0, 110)))}`);
          if (finalState.url.includes('panel.switched.cloud')) {
            reachedPanel = true;
            break;
          }
          const action = finalState.btns.find((b) => /^(get link|open link|continue|access link|claim|open here)$/i.test(b));
          if (action) {
            console.log(`[linkvertise] clicking final ${action}`);
            await clickText(flow, new RegExp(`^${escapeRx(action)}$`, 'i'));
            await flow.waitForTimeout(7000);
            const panelTab = newestPage((p) => p !== page && p.url().includes('panel.switched.cloud'));
            if (panelTab) {
              console.log(`[linkvertise] panel tab after final click: ${flat(panelTab.url(), 100)}`);
              await panelTab.waitForTimeout(2500).catch(() => {});
              reachedPanel = true;
              break;
            }
            continue;
          }
          const panelHref = finalState.hrefs.find((h) => h.includes('panel.switched.cloud'));
          if (panelHref) {
            console.log('[linkvertise] following panel href');
            await flow.goto(panelHref, { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => {});
            await flow.waitForTimeout(5000);
            continue;
          }
          await flow.waitForTimeout(4000);
        }
      }

      // Give the callback time to land before closing the flow tab.
      await page.waitForTimeout(3000);
      const callbackTab = newestPage((p) => p !== page && p.url().includes('/tokens/back/'));
      if (callbackTab) reachedPanel = true;
      closeExtraPages(new Set([page]));
      await page.waitForTimeout(2000);
      await ensureTokensPage();
      const after = await readProvider('Linkvertise');
      console.log(`[linkvertise] after: ${after ? after.text : 'row missing'}`);
      if (after && before && after.done > before.done) {
        awarded++;
        console.log('[linkvertise] awarded.');
      } else {
        console.log('[linkvertise] completion not reflected.');
      }
    } catch (error) {
      console.log(`[linkvertise] attempt failed: ${error.message.split('\n')[0]}`);
      closeExtraPages(new Set([page]));
      break;
    }
  }
  return awarded;
}

/* ------------------------------------------------------------------ */
/* Runtime ("Add runtime" modal on the tokens page)                    */
/* ------------------------------------------------------------------ */

// The Runtime card renders "7 days 8 hours"; each Cloud Token adds 1 day
// (2 days with switched.cloud Plus).
async function readRuntime() {
  return page.evaluate(() => {
    const card = [...document.querySelectorAll('.ph-eco-card')].find(
      (c) => c.querySelector('.ph-eco-title')?.textContent.trim() === 'Runtime',
    );
    const text = card ? card.innerText.replace(/\s+/g, ' ').trim() : '';
    const days = text.match(/(\d+)\s*days?\b/i);
    const hours = text.match(/(\d+)\s*hours?\b/i);
    const balanceText = document.querySelector('.ph-eco-value')?.textContent.trim() || '';
    const balance = balanceText.match(/(\d+)/);
    return {
      text,
      totalHours: days ? Number(days[1]) * 24 + (hours ? Number(hours[1]) : 0) : hours ? Number(hours[1]) : null,
      balance: balance ? Number(balance[1]) : 0,
      balanceText,
      hasButton: [...document.querySelectorAll('button')].some((b) => /add runtime/i.test(b.textContent || '')),
      csrf: document.querySelector('#vps-add-time input[name="_token"]')?.value || '',
    };
  }).catch(() => null);
}

// Drive the Filament modal: it is Alpine-driven (x-show), and the card button's
// x-on:click handler is dead on this page, so dispatch the event it would.
async function addRuntimeViaUi(want) {
  await ensureTokensPage();

  // The root #vps-add-time has a zero-size box, so Playwright never reports it
  // as visible; the window element inside it is the one that actually shows.
  const modalRoot = page.locator('#vps-add-time');
  const modalWindow = page.locator('#vps-add-time .fi-modal-window');
  let opened = false;
  for (let attempt = 0; attempt < 6 && !opened; attempt++) {
    await page.waitForTimeout(1000);
    await page
      .evaluate(() => {
        window.dispatchEvent(new CustomEvent('open-modal', { detail: { id: 'vps-add-time' } }));
      })
      .catch(() => {});
    opened = await modalWindow
      .waitFor({ state: 'visible', timeout: 2000 })
      .then(() => true)
      .catch(() => false);
    console.log(`[runtime] modal attempt ${attempt + 1}: open=${opened}`);
  }
  if (!opened) throw new Error('runtime modal did not open');

  const input = modalRoot.locator('input[name="tokens"]');
  await input.fill(String(want));
  await page.waitForTimeout(400);
  console.log(`[runtime] modal tokens=${await input.inputValue().catch(() => '?')}`);

  const submit = modalWindow.locator('form button[type="submit"]').last();
  if (await submit.count()) {
    await Promise.all([
      page.waitForNavigation({ waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => {}),
      submit.click({ timeout: 15000 }).catch(() => {}),
    ]);
  } else {
    await modalRoot.locator('form').evaluate((f) => f.requestSubmit());
  }
  await page.waitForTimeout(2500);
}

async function addRuntime() {
  if (RUNTIME_TOKENS === 'off' || RUNTIME_TOKENS === 'false' || RUNTIME_TOKENS === '0' || RUNTIME_TOKENS === '') {
    console.log('[runtime] disabled (RUNTIME_TOKENS=0).');
    return 'disabled';
  }

  await ensureTokensPage();
  const before = await readRuntime();
  if (!before || !before.text) {
    console.log('[runtime] Runtime card not found; skipping.');
    return 'no-card';
  }
  console.log(`[runtime] before: ${flat(before.text, 150)}`);
  console.log(`[runtime] balance: ${before.balanceText || 'unknown'} (${before.balance} token(s) available)`);

  if (!before.hasButton) {
    console.log('[runtime] no "Add runtime" button; skipping.');
    return 'no-button';
  }
  if (before.balance < 1) {
    console.log('[runtime] no Cloud Tokens to spend; skipping.');
    return 'no-tokens';
  }

  const want =
    RUNTIME_TOKENS === 'all' ? before.balance : Math.min(Math.max(1, num(RUNTIME_TOKENS, 1)), before.balance);
  console.log(`[runtime] converting ${want} Cloud Token(s) into runtime.`);

  let posted = false;
  if (String(process.env.RUNTIME_MODE || 'auto').toLowerCase() !== 'ui' && before.csrf) {
    try {
      const response = await context.request.post(`${BASE}/vps/runtime`, {
        form: { _token: before.csrf, tokens: String(want) },
        headers: { Referer: TOKENS_URL },
        maxRedirects: 10,
        timeout: 60000,
      });
      console.log(`[runtime] POST /vps/runtime → HTTP ${response.status()}`);
      posted = response.status() < 400;
    } catch (error) {
      console.log(`[runtime] POST failed: ${error.message.split('\n')[0]}`);
    }
  }

  if (!posted) {
    console.log('[runtime] falling back to the modal form.');
    await addRuntimeViaUi(want);
  }

  for (let i = 0; i < 3; i++) {
    await page.waitForTimeout(i === 0 ? 1500 : 2500);
    if (hostIs(page.url(), 'panel.switched.cloud')) await reloadTokensPage();
    else await ensureTokensPage().catch(() => {});

    const after = await readRuntime();
    if (!after || !after.text) continue;
    console.log(`[runtime] after: ${flat(after.text, 150)} | ${after.balanceText || '?'}`);
    if (after.totalHours !== null && before.totalHours !== null && after.totalHours > before.totalHours) {
      const days = Math.round(((after.totalHours - before.totalHours) / 24) * 100) / 100;
      console.log(`[runtime] added ${days} day(s) of runtime.`);
      return `+${days}d`;
    }
  }

  console.log('[runtime] runtime did not change.');
  return 'not-credited';
}

/* ------------------------------------------------------------------ */
/* Main                                                               */
/* ------------------------------------------------------------------ */

let exitCode = 0;
const results = {};
try {
  await login();

  if (ENABLED.includes('streak')) {
    const outcome = await claimDailyStreak();
    console.log(`RESULT streak: ${outcome.result}`);
    results.streak = outcome.result;
  }

  if (ENABLED.includes('adfocus')) {
    results.adfocus = await earnAdfocus();
    console.log(`RESULT adfocus: ${results.adfocus} awarded`);
  }

  if (ENABLED.includes('cuty')) {
    results.cuty = await earnCuty();
    console.log(`RESULT cuty: ${results.cuty} awarded`);
  }

  if (ENABLED.includes('linkvertise')) {
    if (!LINKVERTISE_ENABLED) {
      console.log('RESULT linkvertise: skipped (LINKVERTISE_ENABLED=0; set it to 1 to run locally)');
      results.linkvertise = 'skipped';
    } else {
      results.linkvertise = await earnLinkvertise();
      console.log(`RESULT linkvertise: ${results.linkvertise} awarded`);
    }
  }

  if (ENABLED.includes('runtime')) {
    // Independent of the earners: a runtime hiccup must not fail the run.
    try {
      results.runtime = await addRuntime();
      console.log(`RESULT runtime: ${results.runtime}`);
    } catch (error) {
      console.log(`[runtime] failed: ${error.message.split('\n')[0]}`);
      results.runtime = 'error';
    }
  }

  await ensureTokensPage();
  const finalState = await readState();
  console.log(`FINAL balance: ${finalState.balance}${finalState.saved ? ` (+${finalState.saved} saved)` : ''}`);
  const finalRuntime = await readRuntime();
  if (finalRuntime && finalRuntime.text) console.log(`FINAL runtime: ${flat(finalRuntime.text, 120)}`);
} catch (error) {
  exitCode = 1;
  console.error(`ERROR: ${error.message}`);
  await screenshot('failure.png');
} finally {
  console.log(`SUMMARY ${JSON.stringify(results)}`);
  console.log(`Elapsed: ${((Date.now() - startedAt) / 1000).toFixed(1)}s`);
}

  return exitCode;
}

/* Site 2: panel.plugged.host (Calagopus SPA, API driven) */
async function runPlugged(page, context) {
const BASE = 'https://panel.plugged.host';
const TOKENS_URL = `${BASE}/account/tokens`;
const AUTH_HOST = 'accounts.zaleris.com';
const ARTIFACTS = 'artifacts';

const flat = (v, n = 160) => (v || '').replace(/\s+/g, ' ').trim().slice(0, n);
const flag = (v, d = false) => {
  if (v === undefined || v === null || v === '') return d;
  return /^(1|true|yes|on)$/i.test(String(v).trim());
};
const num = (v, d) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : d;
};
const hostOf = (u) => {
  try {
    return new URL(u).hostname;
  } catch {
    return '';
  }
};

const USER = process.env.SC_USERNAME;
const PASS = process.env.SC_PASSWORD;
const HEADLESS = flag(process.env.HEADLESS, false);

const ENABLED = (process.env.PROVIDERS || 'streak,adfocus,cuty,linkvertise')
  .split(',')
  .map((s) => s.trim().toLowerCase())
  .filter(Boolean);

if (!CUTY_ENABLED) {
  const cutyIndex = ENABLED.indexOf('cuty');
  if (cutyIndex !== -1) ENABLED.splice(cutyIndex, 1);
  console.log('cuty: skipped by default (set CUTY_ENABLED=1 to enable)');
}
const LINKVERTISE_ENABLED = flag(process.env.LINKVERTISE_ENABLED, false);
const MAX_ADFOCUS = num(process.env.MAX_ADFOCUS, 4);
const MAX_CUTY = num(process.env.MAX_CUTY, 2);
const MAX_LINKVERTISE = num(process.env.MAX_LINKVERTISE, 10);
const RETRIES = num(process.env.RETRIES, 2);
const PROVIDER_BUDGET_MIN = num(process.env.PROVIDER_BUDGET_MIN, 8);

if (!USER || !PASS) {
  console.error('ERROR: SC_USERNAME and SC_PASSWORD are required.');
  process.exit(1);
}

fs.mkdirSync(ARTIFACTS, { recursive: true });

// A residential exit is the only reliable way past cuttty.com's Turnstile: the
// widget rejects datacenter IPs, and no amount of clicking changes that.
const SW_PROXY = process.env.SW_PROXY || process.env.PROXY || '';

function proxyConfig(raw) {
  if (!raw) return undefined;
  try {
    const u = new URL(raw);
    const port = u.port || (u.protocol === 'http:' ? '80' : '1080');
    const cfg = { server: `${u.protocol}//${u.hostname}:${port}` };
    if (u.username) {
      cfg.username = decodeURIComponent(u.username);
      cfg.password = decodeURIComponent(u.password || '');
    }
    return cfg;
  } catch {
    return { server: raw };
  }
}


function findChrome() {
  const candidates = [
    process.env.CHROME_PATH,
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ].filter(Boolean);
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  throw new Error('No Chrome/Chromium binary found. Set CHROME_PATH.');
}

const startedAt = Date.now();


async function screenshot(name, target = page) {
  await target.screenshot({ path: path.join(ARTIFACTS, name), fullPage: false }).catch(() => {});
}

/* ------------------------------------------------------------------ */
/* Panel API (the SPA authenticates with a cookie, so fetch reuses it) */
/* ------------------------------------------------------------------ */

async function api(pathname, { method = 'GET', body } = {}) {
  return page.evaluate(
    async ({ pathname, method, body }) => {
      const response = await fetch(pathname, {
        method,
        credentials: 'include',
        headers: {
          accept: 'application/json',
          ...(body ? { 'content-type': 'application/json' } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
      });
      const text = await response.text();
      let json = null;
      try {
        json = JSON.parse(text);
      } catch {}
      return { status: response.status, json, text: text.slice(0, 300) };
    },
    { pathname, method, body },
  );
}

async function readTokens() {
  // The earn flow drives the main tab to the ad page, so come back first.
  if (hostOf(page.url()) !== hostOf(TOKENS_URL)) await ensureTokensPage();
  const res = await api('/api/client/account/tokens');
  if (res.status !== 200 || !res.json?.tokens) {
    throw new Error(`GET /api/client/account/tokens -> HTTP ${res.status} ${res.text}`);
  }
  return res.json.tokens;
}

/* ------------------------------------------------------------------ */
/* Turnstile                                                          */
/* ------------------------------------------------------------------ */

// Cloudflare renders the checkbox inside a closed shadow root, so selectors never
// reach it. Dispatching trusted input through CDP at the container's coordinates
// is what actually passes (same trick as the vylo-era scripts). Focus emulation
// keeps Cloudflare's visibility checks happy on a headless xvfb tab.
const cdpSessions = new WeakMap();

async function cdpFor(target) {
  if (!target || typeof context.newCDPSession !== 'function') return null;
  let session = cdpSessions.get(target);
  if (session) return session;
  session = await context.newCDPSession(target).catch(() => null);
  if (!session) return null;
  await session.send('Emulation.setFocusEmulationEnabled', { enabled: true }).catch(() => {});
  cdpSessions.set(target, session);
  return session;
}

async function humanClick(target, x, y) {
  const sx = Math.max(1, x - 40);
  const sy = Math.max(1, y - 20);
  const cdp = await cdpFor(target);

  if (cdp) {
    const send = (type, extra = {}) =>
      cdp.send('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1, ...extra }).catch(() => {});
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: sx, y: sy, button: 'none' }).catch(() => {});
    await target.waitForTimeout(80);
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'none' }).catch(() => {});
    await target.waitForTimeout(100);
    await send('mousePressed');
    await target.waitForTimeout(70);
    await send('mouseReleased');
    return;
  }

  await target.mouse.move(sx, sy, { steps: 8 }).catch(() => {});
  await target.mouse.move(x, y, { steps: 12 }).catch(() => {});
  await target.mouse.down().catch(() => {});
  await target.waitForTimeout(60);
  await target.mouse.up().catch(() => {});
}

const turnstileToken = (t) => t.$eval('input[name="cf-turnstile-response"]', (e) => e.value).catch(() => '');

// cuty.io marks its container with data-captcha="unsolved" and flips it when the
// check passes, so that attribute is a better signal than the hidden input.
async function turnstileStatus(t) {
  return t
    .evaluate(() => {
      const el = document.querySelector('.cf-turnstile, [data-sitekey]');
      const input = document.querySelector('input[name="cf-turnstile-response"]');
      let response = '';
      try {
        response = window.turnstile?.getResponse?.() || '';
      } catch {}
      return {
        state: el ? el.getAttribute('data-captcha') || '' : '',
        token: (input && input.value) || response || '',
      };
    })
    .catch(() => ({ state: '', token: '' }));
}

// The Cloudflare script is slow on some links: api.js 302 -> 200 -> challenge
// can take 18s, so wait until the widget has content and height before clicking.
async function waitTurnstileRendered(t, timeout = 45000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    const ok = await t
      .evaluate(() => {
        const el = document.querySelector('.cf-turnstile, [data-sitekey]');
        if (!el) return false;
        return el.children.length > 0 && el.getBoundingClientRect().height > 20;
      })
      .catch(() => false);
    if (ok) return true;
    await t.waitForTimeout(1000);
  }
  return false;
}

async function passTurnstile(t, rounds = 4) {
  let status = await turnstileStatus(t);
  if (status.token) return status.token;
  if (/solved|valid|success/i.test(status.state)) return '__solved__';

  for (let round = 0; round < rounds; round++) {
    if (!(await waitTurnstileRendered(t))) {
      console.log(`  turnstile r${round + 1}: widget never rendered`);
      continue;
    }
    if (status.state && !/unsolved|loading|interactive|solved|valid|success/i.test(status.state)) {
      console.log(`  turnstile r${round + 1}: state=${status.state}; resetting`);
      await t.evaluate(() => {
        try {
          window.turnstile?.reset?.();
        } catch {}
      }).catch(() => {});
      await t.waitForTimeout(2500);
    }

    let clicked = false;
    for (const frame of t.frames()) {
      if (!/challenges\.cloudflare\.com/.test(frame.url())) continue;
      for (const sel of ['label.cb-lb', '.cb-lb', '#challenge-stage', 'input[type="checkbox"]']) {
        const box = await frame.locator(sel).first().boundingBox({ timeout: 1200 }).catch(() => null);
        if (!box || box.width < 4 || box.height < 4) continue;
        await humanClick(t, box.x + box.width / 2, box.y + box.height / 2);
        console.log(`  turnstile r${round + 1}: iframe ${sel}`);
        clicked = true;
        break;
      }
      if (clicked) break;
    }
    if (!clicked) {
      const box = await t.locator('.cf-turnstile, [data-sitekey]').first().boundingBox({ timeout: 2000 }).catch(() => null);
      if (box && box.height > 20) {
        const x = box.x + Math.min(25, box.width / 6);
        // The checkbox sits near the vertical centre; y+20 is a second chance for
        // the shorter widget variants. Two clicks cost nothing.
        const yCenter = box.y + box.height / 2;
        await humanClick(t, x, yCenter);
        console.log(`  turnstile r${round + 1}: container centre (${Math.round(x)}, ${Math.round(yCenter)})`);
        await t.waitForTimeout(2500);
        const seen = await turnstileStatus(t);
        if (!seen.token && !/solved|valid|success/i.test(seen.state || '')) {
          await humanClick(t, x, box.y + 20);
          console.log(`  turnstile r${round + 1}: container top (${Math.round(x)}, ${Math.round(box.y + 20)})`);
        }
      }
    }
    for (let i = 0; i < 14; i++) {
      await t.waitForTimeout(1500);
      status = await turnstileStatus(t);
      if (status.token) return status.token;
      if (/solved|valid|success/i.test(status.state)) return '__solved__';
    }
    console.log(`  turnstile r${round + 1}: no token (state=${status.state || 'n/a'})`);
  }
  return '';
}

/* ------------------------------------------------------------------ */
/* Login (Zaleris SSO)                                                */
/* ------------------------------------------------------------------ */

async function submitLogin() {
  await page.locator('#login').waitFor({ state: 'visible', timeout: 25000 }).catch(() => {});
  if (!(await page.locator('#login').count())) return false;

  await page.fill('#login', USER);
  await page.fill('#password', PASS);
  await page.check('#remember').catch(() => {});
  await page.waitForTimeout(1000);

  const token = await passTurnstile(page);
  console.log('Turnstile:', token ? 'passed' : 'failed');
  if (!token) {
    await screenshot('turnstile-failed.png');
    return false;
  }

  const submit = page.locator('button[type="submit"]').first();
  const button = (await submit.count()) ? submit : page.locator('button:has-text("Sign in")').first();
  await Promise.all([
    page.waitForNavigation({ waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => {}),
    button.click({ timeout: 15000 }).catch(() => {}),
  ]);
  await page.waitForTimeout(3000);
  return true;
}

async function login() {
  await page.goto(TOKENS_URL, { waitUntil: 'domcontentloaded', timeout: 60000 });

  for (let i = 0; i < 150; i++) {
    const host = hostOf(page.url());

    if (host === AUTH_HOST) {
      if (await page.locator('#login').count().catch(() => 0)) {
        console.log('Login page reached; signing in.');
        const ok = await submitLogin();
        if (!ok) {
          await screenshot('login-failed.png');
          throw new Error('Sign-in failed (captcha or form).');
        }
        console.log('Submitted; waiting for the panel.');
      }
      await page.waitForTimeout(1000);
      continue;
    }

    if (host === BASE.replace('https://', '')) {
      const account = await api('/api/client/account').catch(() => null);
      if (account && account.status === 200) {
        console.log(`Logged in as ${account.json?.user?.username || 'unknown'}.`);
        return;
      }
    }
    await page.waitForTimeout(1000);
  }

  await screenshot('login-timeout.png');
  throw new Error(`Login did not complete (at ${page.url()}).`);
}

async function ensureTokensPage() {
  if (hostOf(page.url()) !== BASE.replace('https://', '') || !page.url().includes('/account/tokens')) {
    await page.goto(TOKENS_URL, { waitUntil: 'domcontentloaded', timeout: 60000 });
    await page.waitForTimeout(3000);
  }
}

/* ------------------------------------------------------------------ */
/* Ads                                                                */
/* ------------------------------------------------------------------ */

function closeExtraPages(keep = new Set([page])) {
  let closed = 0;
  for (const p of context.pages()) {
    if (p.isClosed() || keep.has(p)) continue;
    console.log(`  closing tab: ${flat(p.url(), 100)}`);
    p.close().catch(() => {});
    closed++;
  }
  if (closed) console.log(`Closed ${closed} extra tab(s).`);
}

async function clickText(target, regex) {
  return target
    .evaluate(({ source, flags }) => {
      const rx = new RegExp(source, flags);
      const els = [...document.querySelectorAll('button,a,[role="submit"],[role="button"],input[type="submit"]')].filter((e) => {
        const r = e.getBoundingClientRect();
        return r.width > 0 && r.height > 0;
      });
      const el = els.find((e) => rx.test(((e.innerText || e.value || '') + '').replace(/\s+/g, ' ').trim()));
      if (!el) return false;
      el.click();
      return true;
    }, { source: regex.source, flags: regex.flags });
}

const escapeRx = (v) => v.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const clickByText = (t, text) => clickText(t, new RegExp(`^${escapeRx(text)}$`, 'i'));

async function openAd(url) {
  const before = new Set(context.pages());
  const navigate = page
    .goto(url, { waitUntil: 'domcontentloaded', timeout: 60000 })
    .then(() => null)
    .catch(() => null);
  const popup = await Promise.race([
    context.waitForEvent('page', { timeout: 12000 }).catch(() => null),
    navigate,
  ]);
  await page.waitForTimeout(1500);

  const fresh = context.pages().filter((p) => !p.isClosed() && !before.has(p));
  if (fresh.length) return fresh[fresh.length - 1];
  if (popup && !popup.isClosed()) return popup;
  return page;
}

async function completeAdfocus(tab) {
  console.log(`[adfocus] ad page: ${flat(tab.url(), 110)}`);
  const skip = tab.locator('#showSkip a.skip').first();

  let visible = await skip.isVisible().catch(() => false);
  if (!visible) {
    const deadline = Date.now() + 45000;
    while (!visible && Date.now() < deadline) {
      await tab.waitForTimeout(1000);
      visible = await skip.isVisible().catch(() => false);
    }
  }
  if (!visible) {
    console.log('[adfocus] skip link late; reloading once.');
    await tab.reload({ waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => {});
    const deadline = Date.now() + 40000;
    while (!visible && Date.now() < deadline) {
      await tab.waitForTimeout(1000);
      visible = await skip.isVisible().catch(() => false);
    }
  }
  if (!visible) {
    await screenshot('adfocus-skip-missing.png', tab);
    console.log('[adfocus] skip link never appeared.');
    return false;
  }

  await Promise.all([
    tab.waitForNavigation({ waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => {}),
    skip.click({ timeout: 10000 }).catch(() => {}),
  ]);
  await tab.waitForTimeout(3000);
  console.log(`[adfocus] back at: ${flat(tab.url(), 110)}`);
  return true;
}

async function adState(tab) {
  return tab
    .evaluate(() => {
      const visible = (el) => {
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0;
      };
      const buttons = [...document.querySelectorAll('button, a, [role="button"], input[type="submit"]')]
        .filter(visible)
        .map((el) => ({
          text: ((el.innerText || el.value || '').replace(/\s+/g, ' ').trim() || '').slice(0, 40),
          // Only trust the real disabled flag: class-based guesses produced false
          // positives on cuty's utility classes and blocked clickable buttons.
          disabled: el.disabled === true || el.getAttribute('aria-disabled') === 'true',
          href: el.tagName === 'A' ? el.href : '',
        }))
        .filter((b) => b.text || b.href);
      const input = document.querySelector('input[name="cf-turnstile-response"]');
      const widget = document.querySelector('.cf-turnstile, [data-sitekey]');
      return {
        url: location.href,
        turnstile: Boolean(widget || input),
        captcha: widget ? widget.getAttribute('data-captcha') || '' : '',
        token: input ? input.value : '',
        buttons,
        text: (document.body.innerText || '').replace(/\s+/g, ' ').slice(0, 300),
      };
    })
    .catch(() => null);
}

async function completeCuty(tab) {
  console.log(`[cuty] link opened: ${flat(tab.url(), 120)}`);
  const clicks = new Map();
  const turnstileTries = new Map();
  const deadline = Date.now() + 6 * 60000;
  let current = tab;
  let lastUrl = '';
  let stuck = 0;
  let waitRounds = 0;
  let captchaBlocked = false;

  for (let step = 0; step < 30; step++) {
    if (Date.now() > deadline) {
      console.log('[cuty] time budget used up.');
      break;
    }
    if (current.isClosed()) {
      const next = context.pages().filter((p) => !p.isClosed() && p !== page);
      if (next.length) {
        current = next[next.length - 1];
        lastUrl = '';
        console.log(`[cuty] adopting tab: ${flat(current.url(), 100)}`);
        continue;
      }
      console.log('[cuty] ad tab closed itself.');
      break;
    }

    const state = await adState(current);
    if (!state) {
      await current.waitForTimeout(1000);
      continue;
    }

    if (state.url !== lastUrl) {
      lastUrl = state.url;
      stuck = 0;
      console.log(`[cuty] page ${step + 1}: ${flat(state.url, 120)}`);
      console.log(`[cuty] text: ${flat(state.text, 160)}`);
    }

    if (state.url.includes('panel.plugged.host')) {
      console.log('[cuty] back on the panel.');
      return true;
    }

    const panelLink = state.buttons.find((b) => b.href && b.href.includes('panel.plugged.host'));
    if (panelLink) {
      console.log(`[cuty] following panel link: ${flat(panelLink.href, 110)}`);
      await current.goto(panelLink.href, { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => {});
      await current.waitForTimeout(2500);
      continue;
    }

    // cuty flips data-captcha when the check passes, and only then enables the
    // "I am not a robot" button, so the token input alone is not enough.
    const captchaSolved = /solved|valid|success/i.test(state.captcha || '');
    if (state.turnstile && !state.token && !captchaSolved) {
      const tried = turnstileTries.get(state.url) || 0;
      if (tried < 3) {
        turnstileTries.set(state.url, tried + 1);
        const solved = await passTurnstile(current, 3);
        console.log(`[cuty] turnstile: ${solved ? 'passed' : 'failed'} (data-captcha=${state.captcha || 'n/a'})`);
        if (solved) {
          await current.waitForTimeout(1000);
          continue;
        }
        await screenshot('cuty-turnstile-failed.png', current);
        if (tried === 1) {
          console.log('[cuty] reloading to get a fresh challenge.');
          await current.reload({ waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => {});
          await current.waitForTimeout(3000);
        }
      } else {
        console.log(`[cuty] turnstile still unsolved (data-captcha=${state.captcha || 'n/a'}); giving up on this link.`);
        captchaBlocked = true;
        break;
      }
    }

    // After the captcha cuty shows a countdown ("Please wait 8 Seconds"). That
    // is progress, not a dead end, but the text lingers, so cap how long we
    // honour it and fall through to the buttons afterwards.
    const waiting =
      waitRounds < 12 &&
      (/please wait|waiting for|being prepared|preparing/i.test(state.text) ||
        state.buttons.some((b) => /^(please wait|waiting)$/i.test(b.text)));
    if (waiting) {
      waitRounds++;
      stuck = 0;
      console.log(`[cuty] waiting for the countdown (${waitRounds}/12).`);
      await current.waitForTimeout(2000);
      continue;
    }

    const action = state.buttons.find(
      (b) =>
        !b.disabled &&
        /^(go|get link|continue|open|click here|proceed|next|verify|i am not a robot|i'?m not a robot)\b/i.test(b.text),
    );

    // The captcha gate is still closed: clicking a disabled button does nothing,
    // so stop instead of spinning for another five minutes.
    const gate = state.buttons.find((b) => b.disabled && /robot|verify/i.test(b.text));
    if (!action && gate) {
      console.log(`[cuty] "${gate.text}" still disabled (data-captcha=${state.captcha || 'n/a'}); stopping.`);
      captchaBlocked = true;
      break;
    }

    if (action) {
      const key = `${state.url}|${action.text}`;
      const count = clicks.get(key) || 0;
      if (count >= 3) {
        stuck++;
        console.log(`[cuty] "${action.text}" clicked ${count}x without progress.`);
      } else {
        clicks.set(key, count + 1);
        console.log(`[cuty] clicking "${action.text}"`);
        stuck = 0;
        waitRounds = 0;
        await clickByText(current, action.text);
        await current.waitForLoadState('domcontentloaded').catch(() => {});
        await current.waitForTimeout(2200);
        continue;
      }
    } else {
      stuck++;
      console.log(`[cuty] no actionable button. Buttons: ${JSON.stringify(state.buttons.slice(0, 8))}`);
    }

    if (stuck >= 3) {
      console.log(`[cuty] ladder stopped advancing. Buttons: ${JSON.stringify(state.buttons.slice(0, 10))}`);
      break;
    }
    await current.waitForTimeout(1200);
  }

  const hrefs = await current
    .evaluate(() => [...document.querySelectorAll('a[href]')].map((a) => a.href))
    .catch(() => []);
  const panelHref = hrefs.find((h) => h.includes('panel.plugged.host'));
  if (panelHref) {
    console.log(`[cuty] fallback panel link: ${flat(panelHref, 110)}`);
    await current.goto(panelHref, { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => {});
    await current.waitForTimeout(2500);
  }
  if (!current.isClosed() && current.url().includes('panel.plugged.host')) return true;
  await screenshot('cuty-final.png', current);
  return captchaBlocked ? 'captcha' : false;
}

async function completeLinkvertise(tab) {
  // link-to.net redirects into the access page, so wait for either the plan
  // list or the "Get Access" button instead of assuming we landed there.
  let ready = false;
  for (let i = 0; i < 40 && !ready; i++) {
    ready = await tab
      .evaluate(
        () =>
          Boolean(document.querySelector('lv-membership-plan-option .membership-plan-option')) ||
          [...document.querySelectorAll('button,a')].some((e) => /^get access$/i.test((e.innerText || '').trim())),
      )
      .catch(() => false);
    if (!ready) await tab.waitForTimeout(1000);
  }
  console.log(`[linkvertise] access page: ${flat(tab.url(), 110)}`);

  let plans = await tab
    .evaluate(() =>
      [...document.querySelectorAll('lv-membership-plan-option .membership-plan-option')].map((e) =>
        (e.innerText || '').replace(/\s+/g, ' ').trim(),
      ),
    )
    .catch(() => []);

  if (!plans.length) {
    const access = await clickText(tab, /^get access$/i);
    console.log(`[linkvertise] get access clicked: ${access}`);
    await tab.waitForTimeout(6000);
    plans = await tab
      .evaluate(() =>
        [...document.querySelectorAll('lv-membership-plan-option .membership-plan-option')].map((e) =>
          (e.innerText || '').replace(/\s+/g, ' ').trim(),
        ),
      )
      .catch(() => []);
  }
  console.log(`[linkvertise] plans: ${JSON.stringify(plans)}`);

  if (!plans.some((p) => /watch ads/i.test(p))) {
    console.log('[linkvertise] no Watch Ads offer; skipping this link (and the rest).');
    return false;
  }

  await tab.evaluate(() => {
    const el = [...document.querySelectorAll('lv-membership-plan-option .membership-plan-option')].find((e) =>
      /watch ads/i.test(e.innerText),
    );
    el?.click();
  });
  await tab.waitForTimeout(800);
  await tab.evaluate(() => document.querySelector('[data-testid="action-wall-continue-action-btn"]')?.click());
  await tab.waitForTimeout(5000);

  for (let adNumber = 1; adNumber <= 3; adNumber++) {
    console.log(`[linkvertise] ad ${adNumber}/3`);
    for (let i = 0; i < 30; i++) {
      if (await clickText(tab, /^learn more$/i)) break;
      await tab.waitForTimeout(1000);
    }
    const start = Date.now();
    let advanced = false;
    while (Date.now() - start < 130000) {
      await tab.waitForTimeout(4000);
      if (tab.isClosed()) break;
      const state = await tab
        .evaluate(() => ({
          url: location.href,
          text: document.body.innerText.replace(/\s+/g, ' ').slice(0, 400),
          btns: [...document.querySelectorAll('button,a')]
            .filter((e) => {
              const r = e.getBoundingClientRect();
              return r.width > 0 && r.height > 0;
            })
            .map((e) => (e.innerText || '').trim())
            .filter(Boolean),
        }))
        .catch(() => null);
      if (!state) continue;
      if (state.url.includes('panel.plugged.host')) return true;
      const getLink = state.btns.find((b) => /^(get link|open link|claim|open here)$/i.test(b));
      console.log(`[linkvertise] +${Math.round((Date.now() - start) / 1000)}s ${flat(state.text, 150)}`);
      if (getLink) {
        console.log(`[linkvertise] clicking ${getLink}`);
        await clickByText(tab, getLink);
        await tab.waitForTimeout(6000);
        advanced = true;
        break;
      }
      if (state.btns.some((b) => /^continue$/i.test(b)) && /\/3/.test(state.text)) {
        console.log('[linkvertise] clicking Continue');
        await clickText(tab, /^continue$/i);
        await tab.waitForTimeout(6000);
        advanced = true;
        break;
      }
    }
    if (!advanced) {
      console.log('[linkvertise] ad did not advance.');
      return false;
    }
  }
  return false;
}

/* ------------------------------------------------------------------ */
/* Providers                                                          */
/* ------------------------------------------------------------------ */

const PROVIDER_STEPS = {
  adfocus: completeAdfocus,
  cuty: completeCuty,
  linkvertise: completeLinkvertise,
};

const PROVIDER_LIMITS = {
  adfocus: MAX_ADFOCUS,
  cuty: MAX_CUTY,
  linkvertise: MAX_LINKVERTISE,
};

async function claimStreak() {
  const before = await readTokens();
  if (!before?.streak) {
    console.log('[streak] no streak card; skipping.');
    return 'no-card';
  }
  console.log(`[streak] day ${before.streak.day} · reward ${before.streak.reward} · claimable ${before.streak.claimable}`);
  if (!before.streak.claimable) {
    console.log('[streak] already claimed today.');
    return 'already-claimed';
  }

  const res = await api('/api/client/account/tokens/streak', { method: 'POST' });
  console.log(`[streak] POST /tokens/streak -> HTTP ${res.status} ${res.text.slice(0, 120)}`);

  for (let i = 0; i < 4; i++) {
    await page.waitForTimeout(1500);
    const after = await readTokens();
    if (after?.streak && !after.streak.claimable) {
      console.log(`[streak] claimed: day ${after.streak.day}, balance ${after.tokens} (+${after.token_fraction} saved).`);
      return 'claimed';
    }
  }
  console.log('[streak] claim not reflected.');
  return 'not-credited';
}

async function earnProvider(key) {
  const step = PROVIDER_STEPS[key];
  if (!step) {
    console.log(`[${key}] no handler; skipping.`);
    return 0;
  }
  const limit = PROVIDER_LIMITS[key] ?? 0;
  let awarded = 0;
  let attempts = 0;
  let captchaMisses = 0;
  const maxAttempts = limit + Math.max(0, RETRIES);
  const budgetEnd = Date.now() + PROVIDER_BUDGET_MIN * 60000;

  while (attempts < maxAttempts) {
    if (Date.now() > budgetEnd) {
      console.log(`[${key}] ${PROVIDER_BUDGET_MIN}m budget used up; stopping.`);
      break;
    }
    const state = await readTokens();
    const info = state.providers?.find((p) => p.provider === key);
    if (!info) {
      console.log(`[${key}] provider not enabled on this panel; skipping.`);
      break;
    }
    const remaining = Math.min(limit, info.daily_cap) - info.granted_today;
    console.log(
      `[${key}] attempt ${attempts + 1}/${maxAttempts}: ${info.granted_today}/${Math.min(limit, info.daily_cap)} today, reward ${info.next_reward}`,
    );
    if (remaining <= 0) {
      console.log(`[${key}] daily quota reached.`);
      break;
    }

    attempts++;
    let url;
    if (key === 'linkvertise') {
      // The panel builds the link-to.net URL client-side from linkvertise.js,
      // so take the anchor it already rendered instead of calling /earn.
      await ensureTokensPage();
      await page.waitForTimeout(2000);
      url = await page
        .evaluate(() => {
          const a = [...document.querySelectorAll('a[href]')].find((x) => /link-to\.net|linkvertise\.com/.test(x.href));
          return a ? a.href : '';
        })
        .catch(() => '');
      if (!url) {
        console.log('[linkvertise] no Linkvertise anchor on the page; skipping.');
        break;
      }
      console.log(`[linkvertise] link: ${flat(url, 110)}`);
    } else {
      const earn = await api('/api/client/account/tokens/earn', { method: 'POST', body: { provider: key } });
      if (earn.status !== 200 || !earn.json?.earn?.url) {
        console.log(`[${key}] POST /tokens/earn -> HTTP ${earn.status} ${earn.text}`);
        break;
      }
      url = earn.json.earn.url;
      console.log(`[${key}] earn url: ${flat(url, 110)}`);
    }

    await ensureTokensPage();
    let tab;
    try {
      tab = await openAd(url);
      const done = await step(tab);
      console.log(`[${key}] ad flow ${done ? 'finished' : 'did not finish'}`);
      if (done === 'captcha') {
        // The widget is intermittent: try one fresh link, then stop.
        captchaMisses++;
        console.log(`[${key}] captcha not passed (${captchaMisses}/2).`);
        if (tab && tab !== page && !tab.isClosed()) await tab.close().catch(() => {});
        closeExtraPages(new Set([page]));
        await ensureTokensPage().catch(() => {});
        if (captchaMisses >= 2) {
          console.log(`[${key}] captcha keeps failing; stopping this provider.`);
          break;
        }
        continue;
      }
    } catch (error) {
      console.log(`[${key}] ad flow failed: ${error.message.split('\n')[0]}`);
    }

    if (tab && tab !== page && !tab.isClosed()) await tab.close().catch(() => {});
    closeExtraPages(new Set([page]));
    await ensureTokensPage();

    let credited = false;
    for (let i = 0; i < 4; i++) {
      await page.waitForTimeout(i === 0 ? 1500 : 2500);
      const after = await readTokens();
      const row = after.providers?.find((p) => p.provider === key);
      if (row && row.granted_today > info.granted_today) {
        console.log(`[${key}] credited: ${row.granted_today}/${row.daily_cap}, balance ${after.tokens}.`);
        credited = true;
        break;
      }
      if (i === 3) console.log(`[${key}] not credited (still ${row ? row.granted_today : '?'}/${row ? row.daily_cap : '?'}).`);
    }
    if (credited) awarded++;
  }

  return awarded;
}

/* ------------------------------------------------------------------ */
/* Main                                                               */
/* ------------------------------------------------------------------ */

let exitCode = 0;
const results = {};

try {
  await login();
  await ensureTokensPage();

  if (ENABLED.includes('streak')) {
    results.streak = await claimStreak();
    console.log(`RESULT streak: ${results.streak}`);
  }

  for (const key of ['adfocus', 'cuty', 'linkvertise']) {
    if (!ENABLED.includes(key)) continue;
    if (key === 'linkvertise' && !LINKVERTISE_ENABLED) {
      console.log(`RESULT ${key}: skipped (set LINKVERTISE_ENABLED=1 to enable)`);
      results[key] = 'skipped';
      continue;
    }
    results[key] = await earnProvider(key);
    console.log(`RESULT ${key}: ${results[key]} awarded`);
  }

  const final = await readTokens();
  console.log(
    `FINAL balance: ${final.tokens} tokens (+${final.token_fraction} saved)` +
      (final.streak ? ` | streak day ${final.streak.day}${final.streak.claimable ? ' (claimable)' : ''}` : ''),
  );
  for (const p of final.providers || []) {
    console.log(`  ${p.provider}: ${p.granted_today}/${p.daily_cap} today`);
  }
} catch (error) {
  exitCode = 1;
  console.error(`ERROR: ${error.message}`);
  await screenshot('failure.png');
} finally {
  console.log(`SUMMARY ${JSON.stringify(results)}`);
  console.log(`Elapsed: ${((Date.now() - startedAt) / 1000).toFixed(1)}s`);
}

  return exitCode;
}

/* ------------------------------------------------------------------ */
/* Entry point: one command, one scheduled task, both panels           */
/* ------------------------------------------------------------------ */

const SITES = (process.env.SITES || 'switched,plugged')
  .split(',')
  .map((s) => s.trim().toLowerCase())
  .filter(Boolean);

const RUNNERS = { switched: runSwitched, plugged: runPlugged };

async function runSite(name) {
  const runner = RUNNERS[name];
  if (!runner) {
    console.log(`unknown site "${name}" (expected switched or plugged)`);
    return 1;
  }

  const browser = await chromium.launch({
    proxy: proxyConfig(SW_PROXY),
    headless: HEADLESS,
    executablePath: findChrome(),
    args: [
      '--no-sandbox',
      '--disable-dev-shm-usage',
      '--disable-blink-features=AutomationControlled',
      '--lang=en-US',
    ],
  });

  try {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'en-US' });
    await context.addInitScript(() => {
      Object.defineProperty(window.navigator, 'webdriver', { get: () => undefined });
    });
    const page = await context.newPage();
    const code = await runner(page, context);
    return Number.isFinite(code) ? code : 0;
  } finally {
    await browser.close().catch(() => {});
  }
}

const startedAll = Date.now();
let exitCode = 0;
const siteResults = {};

if (!USER || !PASS) {
  console.error('ERROR: SC_USERNAME and SC_PASSWORD are required.');
  process.exit(1);
}

for (const site of SITES) {
  console.log(`\n========== ${site} ==========`);
  const started = Date.now();
  try {
    const code = await runSite(site);
    siteResults[site] = code === 0 ? 'ok' : `exit ${code}`;
    if (code !== 0) exitCode = 1;
  } catch (error) {
    console.log(`[${site}] run failed: ${error.message.split('\n')[0]}`);
    siteResults[site] = 'error';
    exitCode = 1;
  }
  console.log(`[${site}] took ${((Date.now() - started) / 1000).toFixed(1)}s`);
}

console.log(`\nALL SITES: ${JSON.stringify(siteResults)}`);
console.log(`Total elapsed: ${((Date.now() - startedAll) / 1000).toFixed(1)}s`);
process.exit(exitCode);
