import { chromium } from 'playwright-core';
import fs from 'node:fs';
import path from 'node:path';

const BASE = 'https://panel.switched.cloud';
const TOKENS_URL = `${BASE}/tokens`;
const ARTIFACTS = 'artifacts';

const USER = process.env.SC_USERNAME;
const PASS = process.env.SC_PASSWORD;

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

function hostIs(url, host) {
  try {
    return new URL(url).hostname === host;
  } catch {
    return false;
  }
}

async function login() {
  await page.goto(TOKENS_URL, { waitUntil: 'domcontentloaded', timeout: 60000 });
  await page.waitForTimeout(2500);

  if (hostIs(page.url(), 'panel.switched.cloud')) {
    console.log('Session already active.');
    return;
  }

  await page.waitForSelector('#login', { timeout: 45000 });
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

async function readState() {
  const state = await page.evaluate(() => {
    const cards = [...document.querySelectorAll('.ph-eco-card')];
    const streakCard = cards.find(
      (card) => card.querySelector('.ph-eco-title')?.textContent.trim() === 'Daily streak',
    );
    const balance = document.querySelector('.ph-eco-value')?.textContent.trim() || '';
    const streak = streakCard?.innerText || '';
    return { balance, streak };
  });
  const claimed = /come back tomorrow/i.test(state.streak) || /·\s*claimed/i.test(state.streak);
  const day = (state.streak.match(/Day\s+(\d+)/i) || [])[1] || '';
  return { ...state, claimed, day };
}

async function claimDailyStreak() {
  await page.goto(TOKENS_URL, { waitUntil: 'domcontentloaded', timeout: 60000 });
  await page.waitForTimeout(1500);

  const before = await readState();
  console.log(`Balance: ${before.balance || 'unknown'}`);
  console.log(`Streak: ${before.streak.replace(/\s+/g, ' ').trim().slice(0, 180)}`);

  if (before.claimed) {
    console.log('Daily streak already claimed today. Nothing to do.');
    return { result: 'already-claimed', before };
  }

  const html = await page.content();
  let csrf = (html.match(/name="csrf-token" content="([^"]+)"/) || [])[1];
  if (!csrf) throw new Error('CSRF token not found on the tokens page.');

  let response = await context.request.post(`${BASE}/tokens/streak`, {
    form: { _token: csrf },
    headers: { 'X-Requested-With': 'XMLHttpRequest' },
    timeout: 30000,
  });

  if (response.status() === 419) {
    await page.goto(TOKENS_URL, { waitUntil: 'domcontentloaded', timeout: 60000 });
    const refreshed = await page.content();
    csrf = (refreshed.match(/name="csrf-token" content="([^"]+)"/) || [])[1];
    response = await context.request.post(`${BASE}/tokens/streak`, {
      form: { _token: csrf },
      headers: { 'X-Requested-With': 'XMLHttpRequest' },
      timeout: 30000,
    });
  }

  const body = await response.text();
  const toast = ((body.match(/<h3 class="fi-no-notification-title">([\s\S]*?)<\/h3>/) || [])[1] || '')
    .replace(/<[^>]+>/g, '')
    .trim();
  console.log(`Claim POST status: ${response.status()}${toast ? ` (${toast})` : ''}`);

  await page.goto(TOKENS_URL, { waitUntil: 'domcontentloaded', timeout: 60000 });
  await page.waitForTimeout(1500);
  const after = await readState();
  console.log(`Balance after: ${after.balance || 'unknown'}`);
  console.log(`Streak after: ${after.streak.replace(/\s+/g, ' ').trim().slice(0, 180)}`);

  if (!after.claimed) {
    await screenshot('claim-failed.png');
    throw new Error('Claim request finished but the streak still shows as unclaimed.');
  }

  return { result: 'claimed', before, after, toast };
}

let exitCode = 0;
try {
  if (!USER || !PASS) throw new Error('SC_USERNAME and SC_PASSWORD are required.');
  await login();
  const outcome = await claimDailyStreak();
  console.log(`RESULT: ${outcome.result}`);
} catch (error) {
  exitCode = 1;
  console.error(`ERROR: ${error.message}`);
  await screenshot('failure.png');
} finally {
  await browser.close();
  process.exit(exitCode);
}
