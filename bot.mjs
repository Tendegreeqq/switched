import { chromium } from 'playwright-core';
import fs from 'node:fs';
import path from 'node:path';

const BASE = 'https://panel.switched.cloud';
const TOKENS_URL = `${BASE}/tokens`;
const ARTIFACTS = 'artifacts';

const USER = process.env.SC_USERNAME;
const PASS = process.env.SC_PASSWORD;
const ENABLED = (process.env.PROVIDERS || 'streak,linkvertise,adfocus,cuty').split(',').map((s) => s.trim()).filter(Boolean);
const MAX_LINKVERTISE = Number(process.env.MAX_LINKVERTISE || 10);
const MAX_ADFOCUS = Number(process.env.MAX_ADFOCUS || 4);
const MAX_CUTY = Number(process.env.MAX_CUTY || 2);
const LINKVERTISE_WAIT_MIN = Number(process.env.LINKVERTISE_WAIT_MIN || 65);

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

const browser = await chromium.launch({
  headless: false,
  executablePath: findChrome(),
  args: [
    '--no-sandbox',
    '--disable-dev-shm-usage',
    '--disable-blink-features=AutomationControlled',
    '--lang=en-US',
  ],
});

const context = await browser.newContext({
  viewport: { width: 1440, height: 900 },
  locale: 'en-US',
});

await context.addInitScript(() => {
  Object.defineProperty(navigator, 'webdriver', { get: () => undefined });
});

const page = await context.newPage();

async function screenshot(name) {
  await page.screenshot({ path: path.join(ARTIFACTS, name), fullPage: true }).catch(() => {});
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

async function turnstileToken(target = page) {
  return target.$eval('input[name="cf-turnstile-response"]', (el) => el.value).catch(() => '');
}

async function passTurnstile(target = page, attempts = 3) {
  let token = await turnstileToken(target);
  if (token) return token;

  for (let attempt = 0; attempt < attempts; attempt++) {
    const box = await target.locator('.cf-turnstile').boundingBox().catch(() => null);
    if (box) {
      const x = box.x + 25;
      const y = box.y + box.height / 2;
      await target.mouse.click(x, y).catch(() => {});
      console.log(`Turnstile attempt ${attempt + 1}: clicked checkbox area (${Math.round(x)}, ${Math.round(y)})`);
    } else {
      console.log(`Turnstile attempt ${attempt + 1}: widget not found`);
    }

    for (let i = 0; i < 10; i++) {
      await target.waitForTimeout(1500);
      token = await turnstileToken(target);
      if (token) return token;
    }
  }
  return '';
}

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
    console.log(`Streak: ${before.streak.replace(/\s+/g, ' ').trim().slice(0, 180)}`);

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
    console.log(`Streak after: ${after.streak.replace(/\s+/g, ' ').trim().slice(0, 180)}`);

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

function providerRemaining(info, max) {
  if (!info) return 0;
  if (!info.hasCta || info.done < 0) return 0;
  if (info.total > 0) return Math.min(info.total - info.done, max);
  return info.hasCta ? max : 0;
}

function closeExtraPages(keep = new Set([page])) {
  const closed = [];
  for (const p of context.pages()) {
    if (p.isClosed() || keep.has(p)) continue;
    const url = p.url();
    if (url.includes('panel.switched.cloud') || url.includes('linkvertise.com')) continue;
    closed.push(url);
    p.close().catch(() => {});
  }
  if (closed.length) console.log(`Closed ${closed.length} ad tab(s).`);
}

async function earnAdfocus() {
  const name = 'AdFoc.us';
  let awarded = 0;
  for (let round = 0; round < MAX_ADFOCUS; round++) {
    await ensureTokensPage();
    const before = await readProvider(name);
    const remaining = providerRemaining(before, MAX_ADFOCUS);
    console.log(`[adfocus] round ${round + 1}: ${before ? before.text : 'row missing'}`);
    if (!remaining) break;

    const row = page.locator('.ph-earn-row').filter({ hasText: name }).first();
    const form = row.locator('form[action*="/tokens/earn"]').first();
    if (!(await form.count())) {
      console.log('[adfocus] no earn form; stopping.');
      break;
    }

    try {
      await Promise.all([
        page.waitForNavigation({ waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => {}),
        form.locator('button[type="submit"]').click(),
      ]);
      await page.waitForTimeout(2500);
      console.log(`[adfocus] ad page: ${page.url().slice(0, 100)}`);

      const skip = page.locator('#showSkip a.skip').first();
      await skip.waitFor({ state: 'attached', timeout: 30000 }).catch(() => {});
      let visible = false;
      for (let i = 0; i < 30; i++) {
        visible = await skip.isVisible().catch(() => false);
        if (visible) break;
        await page.waitForTimeout(1000);
      }
      if (!visible) {
        await screenshot('adfocus-skip-missing.png');
        console.log('[adfocus] skip link did not become visible.');
        break;
      }

      await Promise.all([
        page.waitForNavigation({ waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => {}),
        skip.click({ timeout: 10000 }).catch(() => {}),
      ]);
      await page.waitForTimeout(2500);
      console.log(`[adfocus] back at: ${page.url().slice(0, 100)}`);

      await ensureTokensPage();
      const after = await readProvider(name);
      console.log(`[adfocus] after: ${after ? after.text : 'row missing'}`);
      if (after && before && after.done > before.done) {
        awarded++;
        continue;
      }
      console.log('[adfocus] completion not reflected; retrying once.');
      await page.waitForTimeout(3000);
    } catch (error) {
      console.log(`[adfocus] attempt failed: ${error.message.split('\n')[0]}`);
      break;
    }
  }
  return awarded;
}

async function handleInlineTurnstile(target, label) {
  if (!(await target.locator('.cf-turnstile, input[name="cf-turnstile-response"]').count())) return false;
  console.log(`[${label}] Turnstile widget present; solving.`);
  const token = await passTurnstile(target, 3);
  console.log(`[${label}] Turnstile token: ${token ? 'yes' : 'no'}`);
  return Boolean(token);
}

async function earnCuty() {
  const name = 'Cuty';
  let awarded = 0;
  for (let round = 0; round < MAX_CUTY; round++) {
    await ensureTokensPage();
    const before = await readProvider(name);
    const remaining = providerRemaining(before, MAX_CUTY);
    console.log(`[cuty] round ${round + 1}: ${before ? before.text : 'row missing'}`);
    if (!remaining) break;

    const row = page.locator('.ph-earn-row').filter({ hasText: name }).first();
    const form = row.locator('form[action*="/tokens/earn"]').first();
    if (!(await form.count())) {
      console.log('[cuty] no earn form; stopping.');
      break;
    }

    try {
      await Promise.all([
        page.waitForNavigation({ waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => {}),
        form.locator('button[type="submit"]').click(),
      ]);
      await page.waitForTimeout(3000);
      console.log(`[cuty] step 1: ${page.url().slice(0, 100)}`);

      const submit = page.locator('#submit-button').first();
      let clicked = false;
      for (let i = 0; i < 40; i++) {
        const enabled = await submit.isEnabled().catch(() => false);
        const label = (await submit.innerText().catch(() => '')).trim();
        if (enabled && /continue/i.test(label)) {
          await submit.click().catch(() => {});
          clicked = true;
          console.log(`[cuty] clicked first Continue after ${i}s`);
          break;
        }
        await page.waitForTimeout(1000);
      }
      if (!clicked) {
        const fallback = page.locator('button:has-text("Continue")').first();
        if (await fallback.count()) {
          await fallback.click().catch(() => {});
          clicked = true;
          console.log('[cuty] clicked fallback Continue');
        }
      }
      if (!clicked) {
        await screenshot('cuty-no-continue.png');
        console.log('[cuty] continue button never released.');
        break;
      }

      await page.waitForNavigation({ waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => {});
      await page.waitForTimeout(2500);
      console.log(`[cuty] step 2: ${page.url().slice(0, 100)}`);

      await handleInlineTurnstile(page, 'cuty');
      const robot = page.locator('button:has-text("I am not a robot"), button:has-text("Verify")').first();
      if (await robot.count()) {
        await robot.click().catch(() => {});
        console.log('[cuty] clicked robot button');
        await page.waitForNavigation({ waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => {});
        await page.waitForTimeout(2000);
      }

      let goClicked = false;
      for (let i = 0; i < 30; i++) {
        const go = page.locator('a:has-text("Go"), button:has-text("Go"), #submit-button').filter({ hasText: /Go/i }).first();
        if (await go.count()) {
          await go.click().catch(() => {});
          goClicked = true;
          console.log(`[cuty] clicked Go after ${i}s`);
          break;
        }
        await page.waitForTimeout(1000);
      }
      if (!goClicked) {
        const anyGo = page.getByText(/Go\s*->?/i).first();
        if (await anyGo.count()) {
          await anyGo.click().catch(() => {});
          goClicked = true;
          console.log('[cuty] clicked Go fallback');
        }
      }
      if (!goClicked) {
        await screenshot('cuty-no-go.png');
        console.log('[cuty] Go button not found.');
        break;
      }

      await page.waitForNavigation({ waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => {});
      await page.waitForTimeout(2500);
      console.log(`[cuty] final: ${page.url().slice(0, 100)}`);

      await ensureTokensPage();
      const after = await readProvider(name);
      console.log(`[cuty] after: ${after ? after.text : 'row missing'}`);
      if (after && before && after.done > before.done) {
        awarded++;
        continue;
      }
      console.log('[cuty] completion not reflected.');
    } catch (error) {
      console.log(`[cuty] attempt failed: ${error.message.split('\n')[0]}`);
      break;
    }
  }
  return awarded;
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
    const els = [...document.querySelectorAll('button,a,[role="button"]')].filter((e) => {
      const r = e.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    });
    const el = els.find((e) => rx.test((e.innerText || '').trim()));
    if (!el) return false;
    el.click();
    return true;
  }, { source: regex.source, flags: regex.flags });
}

async function earnLinkvertise() {
  let awarded = 0;
  for (let round = 0; round < MAX_LINKVERTISE; round++) {
    await ensureTokensPage();
    const before = await readProvider('Linkvertise');
    const remaining = providerRemaining(before, MAX_LINKVERTISE);
    console.log(`[linkvertise] round ${round + 1}: ${before ? before.text : 'row missing'}`);
    if (!remaining) break;

    let flow = null;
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

      flow = null;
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
            console.log(`[linkvertise] resumed ad wall: ${candidate.url().slice(0, 100)}`);
            console.log(`[linkvertise] wall text: ${info.text.slice(0, 220)}`);
            break;
          }
          if (info.plans.length) {
            flow = candidate;
            plans = info.plans;
            planText = info.text;
            console.log(`[linkvertise] plan page: ${candidate.url().slice(0, 100)}`);
            console.log(`[linkvertise] plan text: ${info.text.slice(0, 220)}`);
            break;
          }
          if (/watch ads/i.test(info.text) || /wait\s+\d+:\d+/i.test(info.text)) {
            flow = candidate;
            plans = [/watch ads/i.test(info.text) ? 'Watch Ads' : 'Wait'];
            planText = info.text;
            console.log(`[linkvertise] plan page (text-only): ${candidate.url().slice(0, 100)}`);
            console.log(`[linkvertise] plan text: ${info.text.slice(0, 220)}`);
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
          console.log(`  ${p.url().slice(0, 100)} :: ${t}`);
        }
        closeExtraPages(new Set([page]));
        break;
      }
      console.log(`[linkvertise] plans: ${JSON.stringify(plans)}`);

      if (!plans.some((p) => /watch ads/i.test(p))) {
        const waitMatch = planText.match(/wait\s+(\d+):(\d+)/i);
        const waitSec = waitMatch ? Number(waitMatch[1]) * 60 + Number(waitMatch[2]) : Infinity;
        if (LINKVERTISE_WAIT_MIN > 0 && Number.isFinite(waitSec) && waitSec <= LINKVERTISE_WAIT_MIN * 60 + 60) {
          console.log(`[linkvertise] only a ${waitMatch[1]}:${waitMatch[2]} wait is offered; waiting for the free option (max ${LINKVERTISE_WAIT_MIN}m)`);
          const waitStart = Date.now();
          let ready = false;
          while (Date.now() - waitStart < waitSec * 1000 + 180000) {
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
            console.log('[linkvertise] the wait did not unlock a free option; skipping this link.');
            closeExtraPages(new Set([page]));
            await page.waitForTimeout(1000);
            break;
          }
        } else {
          console.log(`[linkvertise] no Watch Ads offer right now (wait ${waitMatch ? `${waitMatch[1]}:${waitMatch[2]}` : 'unknown'}); skipping this link.`);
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
            console.log(`[linkvertise] adopting new Linkvertise tab: ${next.url().slice(0, 100)}`);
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
          console.log(`[linkvertise] +${Math.round((Date.now() - waitStart) / 1000)}s ${state.text.slice(0, 180)}`);
          if (getLink) {
            console.log(`[linkvertise] clicking ${getLink}`);
            await clickText(flow, new RegExp(`^${getLink}$`, 'i'));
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
            console.log(`[linkvertise] adopted new Linkvertise tab: ${adopted.url().slice(0, 100)}`);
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
            console.log(`[linkvertise] closing stale panel tab: ${p.url().slice(0, 100)}`);
            await p.close().catch(() => {});
          }
        }
        for (let i = 0; i < 20; i++) {
          if (!flow || flow.isClosed()) {
            const callback = newestPage((p) => p !== page && p.url().includes('/tokens/back/'));
            if (callback) {
              console.log(`[linkvertise] callback tab found: ${callback.url().slice(0, 100)}`);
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
          console.log(`[linkvertise] final +${i * 4}s ${finalState.text.slice(0, 160)}`);
          console.log(`[linkvertise] final buttons: ${JSON.stringify(finalState.btns.slice(-12))}`);
          console.log(`[linkvertise] final hrefs: ${JSON.stringify(finalState.hrefs.slice(-8).map((h) => h.slice(0, 110)))}`);
          if (finalState.url.includes('panel.switched.cloud')) {
            reachedPanel = true;
            break;
          }
          const action = finalState.btns.find((b) => /^(get link|open link|continue|access link|claim|open here)$/i.test(b));
          if (action) {
            console.log(`[linkvertise] clicking final ${action}`);
            await clickText(flow, new RegExp(`^${action}$`, 'i'));
            await flow.waitForTimeout(7000);
            const panelTab = newestPage((p) => p !== page && p.url().includes('panel.switched.cloud'));
            if (panelTab) {
              console.log(`[linkvertise] panel tab after final click: ${panelTab.url().slice(0, 100)}`);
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
    results.linkvertise = await earnLinkvertise();
    console.log(`RESULT linkvertise: ${results.linkvertise} awarded`);
  }

  await ensureTokensPage();
  const finalState = await readState();
  console.log(`FINAL balance: ${finalState.balance}${finalState.saved ? ` (+${finalState.saved} saved)` : ''}`);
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
