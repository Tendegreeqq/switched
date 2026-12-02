# switched-tokens-bot

Claims the **Daily streak** Cloud Token and completes the sponsored-link tasks (Linkvertise, Cuty, AdFoc.us) on https://panel.switched.cloud/tokens once per run.

## How it works

1. Opens `panel.switched.cloud/tokens` in a real headed Chromium (under Xvfb).
2. Follows the Zaleris SSO redirect, fills the credentials, completes the Cloudflare Turnstile widget, and signs in.
3. Claims the Daily streak card when it is available.
4. Reads the "Ways to earn" cards and completes every task that still has quota:
   - **AdFoc.us** — waits out the interstitial, follows the skip link back to the panel.
   - **Cuty** — clears the ad ladder, the inline Turnstile check, the countdown, and the final `Go` link.
   - **Linkvertise** — opens the link, chooses the **Watch Ads** option when it is offered, clears the three ad steps, then presses **Open here** on the post page to return to the panel. When only the 60-minute **Wait** option is offered, the bot waits out the timer and then continues with the unlocked ads option.
5. Re-reads the tokens page and logs the final balance.

Every step is idempotent: a task that is already claimed is a no-op, and a link that does not complete is retried or skipped without failing the run.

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
- The streak POST retries up to 3 times on `419` (CSRF refresh), `5xx`, and network errors, then verifies the card state.
- Ad providers are processed independently: one provider failing does not stop the others.
- Linkvertise has per-link "action walls". The bot handles the `Watch Ads` wall, the resumed-in-progress wall, and the `Wait` wall (by waiting for the timer to unlock the ads option).
- The run is idempotent, so a duplicate or delayed scheduled run is harmless.
- Missing credentials fail before the browser starts. Failures save a screenshot on the runner and exit non-zero with a clear message; screenshots are not uploaded because the repository is public.

## Optional environment overrides

| Variable | Default | Purpose |
| --- | --- | --- |
| `PROVIDERS` | `streak,linkvertise,adfocus,cuty` | Comma-separated subset to run |
| `MAX_LINKVERTISE` | `10` | Upper bound on Linkvertise links per run |
| `MAX_ADFOCUS` | `4` | Upper bound on AdFoc.us links per run |
| `MAX_CUTY` | `2` | Upper bound on Cuty links per run |
| `LINKVERTISE_WAIT_MIN` | `65` | Longest Linkvertise `Wait` counter (minutes) to wait out; `0` skips wait-only links |
| `CHROME_PATH` | auto | Explicit Chrome/Chromium binary |

## Run locally

```bash
npm ci
SC_USERNAME='...' SC_PASSWORD='...' xvfb-run -a -s "-screen 0 1440x900x24" node bot.mjs
```

A display is required because the script launches a headed browser; on a desktop session `xvfb-run` can be omitted.
