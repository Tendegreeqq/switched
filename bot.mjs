import { chromium } from 'playwright-core';
import fs from 'node:fs';
import path from 'node:path';

const BASE = 'https://panel.switched.cloud';
const TOKENS_URL = `${BASE}/tokens`;
const ARTIFACTS = 'artifacts';

const USER = process.env.SC_USERNAME;
const PASS = process.env.SC_PASSWORD;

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
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60000 });
      return;
    } catch (error) {
      lastError = error;
      console.log(`Navigation attempt ${attempt}/${attempts} failed: ${error.message.split('\n')[0]}`);
      if (attempt < attempts) await page.waitForTimeout(2000);
    }
  }
  throw lastError;
}

async function turnstileToken() {
  return page.$eval('input[name="cf-turnstile-response"]', (el) => el.value).catch(() => '');
}

async function passTurnstile() {
  let token = await turnstileToken();
  if (token) return token;

  for (let attempt = 0; attempt < 3; attempt++) {
    const box = await page.locator('.cf-turnstile').boundingBox().catch(() => null);
    if (box) {
      const x = box.x + 25;
      const y = box.y + box.height / 2;
      await page.mouse.click(x, y).catch(() => {});
      console.log(`Turnstile attempt ${attempt + 1}: clicked checkbox area (${Math.round(x)}, ${Math.round(y)})`);
    } else {
      console.log(`Turnstile attempt ${attempt + 1}: widget not found`);
    }

    for (let i = 0; i < 10; i++) {
      await page.waitForTimeout(1500);
      token = await turnstileToken();
      if (token) return token;
    }
  }
  return '';
}

async function login() {
  await gotoWithRetry(TOKENS_URL);
  await page.waitForTimeout(2500);

  if (hostIs(page.url(), 'panel.switched.cloud')) {
    console.log('Session already active.');
    return;
  }

  if (!(await page.locator('#login').count())) {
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

async function ensureTokensPage() {
  await gotoWithRetry(TOKENS_URL);
  await page.waitForTimeout(1200);
  const visible = await page.locator('.ph-eco-card').first().isVisible().catch(() => false);
  if (!visible) {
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
    return {
      balance,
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
    if (!csrf) throw new Error('CSRF token not found on the tokens page.');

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

    console.log(`Balance: ${before.balance || 'unknown'}`);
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
    console.log(`Balance after: ${after.balance || 'unknown'}`);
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

let exitCode = 0;
try {
  await login();
  const outcome = await claimDailyStreak();
  console.log(`RESULT: ${outcome.result}`);
} catch (error) {
  exitCode = 1;
  console.error(`ERROR: ${error.message}`);
  await screenshot('failure.png');
} finally {
  console.log(`Elapsed: ${((Date.now() - startedAt) / 1000).toFixed(1)}s`);
  await browser.close().catch(() => {});
  process.exit(exitCode);
}
