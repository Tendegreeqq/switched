# switched-tokens-bot

Claims the **Daily streak** Cloud Token on https://panel.switched.cloud/tokens once per run.

## How it works

1. Opens `panel.switched.cloud/tokens` in a real headed Chromium (under Xvfb).
2. Follows the Zaleris SSO redirect, fills the credentials, completes the Cloudflare Turnstile widget, and signs in.
3. Reads the Daily streak card. If it is already claimed, the run exits successfully.
4. Otherwise it POSTs the streak claim endpoint with the page CSRF token and verifies the card now shows `claimed`.

The run is idempotent: claiming twice in one day is a no-op.

## Repository secrets

| Secret | Value |
| --- | --- |
| `SC_USERNAME` | switched.cloud / Zaleris username |
| `SC_PASSWORD` | switched.cloud / Zaleris password |

Credentials are read from the environment and never written to disk or logs.

## Schedule

`.github/workflows/claim.yml` runs at `00:07` and `12:07` UTC every day, plus manual `workflow_dispatch`.
Two runs per day cover the daily reset regardless of the account's timezone. Edit the `cron` entries to change the timing.

## Reliability

- Navigation retries twice; the Turnstile checkbox is clicked up to 3 times with 15s polling.
- The claim POST retries up to 3 times on `419` (CSRF refresh), `5xx`, and network errors, then verifies the card state.
- If the session is lost mid-claim, the bot signs in again and retries once.
- The run is idempotent, so a duplicate or delayed scheduled run is harmless.
- Missing credentials fail before the browser starts. Failures save a screenshot on the runner and exit non-zero with a clear message; screenshots are not uploaded because the repository is public.

## Run locally

```bash
npm ci
SC_USERNAME='...' SC_PASSWORD='...' xvfb-run -a -s "-screen 0 1440x900x24" node bot.mjs
```

A display is required because the script launches a headed browser; on a desktop session `xvfb-run` can be omitted.

## Scope

This bot only claims the Daily streak. The sponsored-link tasks (Linkvertise, Cuty, AdFoc.us) are ad-funded flows and are intentionally left for manual completion.
