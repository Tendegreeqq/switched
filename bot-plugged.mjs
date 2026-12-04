import { chromium } from 'playwright-core';
import fs from 'node:fs';
import path from 'node:path';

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
const LINKVERTISE_ENABLED = flag(process.env.LINKVERTISE_ENABLED, false);
const MAX_ADFOCUS = num(process.env.MAX_ADFOCUS, 4);
const MAX_CUTY = num(process.env.MAX_CUTY, 2);
const MAX_LINKVERTISE = num(process.env.MAX_LINKVERTISE, 10);
const RETRIES = num(process.env.RETRIES, 2);

if (!USER || !PASS) {
  console.error('ERROR: SC_USERNAME and SC_PASSWORD are required.');
  process.exit(1);
}

fs.mkdirSync(ARTIFACTS, { recursive: true });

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

const browser = await chromium.launch({
  headless: HEADLESS,
  executablePath: findChrome(),
  args: [
    '--no-sandbox',
    '--disable-dev-shm-usage',
    '--disable-blink-features=AutomationControlled',
    '--lang=en-US',
  ],
});

const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'en-US' });
await context.addInitScript(() => {
  Object.defineProperty(window.navigator, 'webdriver', { get: () => undefined });
});
const page = await context.newPage();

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
  const res = await api('/api/client/account/tokens');
  if (res.status !== 200 || !res.json?.tokens) {
    throw new Error(`GET /api/client/account/tokens -> HTTP ${res.status} ${res.text}`);
  }
  return res.json.tokens;
}

/* ------------------------------------------------------------------ */
/* Turnstile                                                          */
/* ------------------------------------------------------------------ */

async function humanClick(target, x, y) {
  await target.mouse.move(Math.max(1, x - 40), Math.max(1, y - 20), { steps: 8 }).catch(() => {});
  await target.mouse.move(x, y, { steps: 12 }).catch(() => {});
  await target.mouse.down().catch(() => {});
  await target.waitForTimeout(60);
  await target.mouse.up().catch(() => {});
}

const turnstileToken = (t) => t.$eval('input[name="cf-turnstile-response"]', (e) => e.value).catch(() => '');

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
  let token = await turnstileToken(t);
  if (token) return token;

  for (let round = 0; round < rounds; round++) {
    if (!(await waitTurnstileRendered(t))) {
      console.log(`  turnstile r${round + 1}: widget never rendered`);
      continue;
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
        await humanClick(t, box.x + Math.min(25, box.width / 6), box.y + 20);
        console.log(`  turnstile r${round + 1}: container ${JSON.stringify(box)}`);
      }
    }
    for (let i = 0; i < 14; i++) {
      await t.waitForTimeout(1500);
      token = await turnstileToken(t);
      if (token) return token;
    }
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
          disabled:
            el.disabled === true ||
            el.getAttribute('aria-disabled') === 'true' ||
            /\bdisabled\b/.test(String(el.className)),
          href: el.tagName === 'A' ? el.href : '',
        }))
        .filter((b) => b.text || b.href);
      const input = document.querySelector('input[name="cf-turnstile-response"]');
      return {
        url: location.href,
        turnstile: Boolean(document.querySelector('.cf-turnstile, [data-sitekey], input[name="cf-turnstile-response"]')),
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

    if (state.turnstile && !state.token) {
      const tried = turnstileTries.get(state.url) || 0;
      if (tried < 2) {
        turnstileTries.set(state.url, tried + 1);
        const solved = await passTurnstile(current, 3);
        console.log(`[cuty] turnstile: ${solved ? 'passed' : 'failed'}`);
        if (solved) {
          await current.waitForTimeout(1000);
          continue;
        }
        await screenshot('cuty-turnstile-failed.png', current);
      } else {
        console.log('[cuty] turnstile still unsolved; trying buttons anyway.');
      }
    }

    const action = state.buttons.find(
      (b) =>
        !b.disabled &&
        /^(go|get link|continue|open|click here|proceed|next|verify|i am not a robot|i'?m not a robot)\b/i.test(b.text),
    );

    if (action) {
      const key = `${state.url}|${action.text}`;
      const count = clicks.get(key) || 0;
      if (count >= 3) {
        stuck++;
        console.log(`[cuty] "${action.text}" clicked ${count}x without progress.`);
      } else {
        clicks.set(key, count + 1);
        console.log(`[cuty] clicking "${action.text}"`);
        await clickByText(current, action.text);
        await current.waitForLoadState('domcontentloaded').catch(() => {});
        await current.waitForTimeout(2200);
        continue;
      }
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
  return false;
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
  const maxAttempts = limit + Math.max(0, RETRIES);

  while (attempts < maxAttempts) {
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
  await browser.close().catch(() => {});
  process.exit(exitCode);
}
