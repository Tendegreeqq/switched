name: Daily Cloud Token claim

on:
  workflow_dispatch:
  schedule:
    - cron: '7 0 * * *'
    - cron: '7 12 * * *'

permissions:
  contents: read

concurrency:
  group: switched-token-claim
  cancel-in-progress: false

jobs:
  claim:
    runs-on: ubuntu-latest
    timeout-minutes: 90
    steps:
      - uses: actions/checkout@v7

      - uses: actions/setup-node@v7
        with:
          node-version: 22
          cache: npm

      - run: npm ci

      - name: Ensure xvfb and a Chrome/Chromium binary
        run: |
          if ! command -v xvfb-run >/dev/null; then
            sudo apt-get update
            sudo apt-get install -y xvfb
          fi
          if ! command -v google-chrome >/dev/null && ! command -v chromium >/dev/null; then
            echo "No Chrome/Chromium binary found" >&2
            exit 1
          fi

      - name: Claim daily tokens
        env:
          SC_USERNAME: ${{ secrets.SC_USERNAME }}
          SC_PASSWORD: ${{ secrets.SC_PASSWORD }}
          # Both panels live in one script; set SITES to only run one of them.
          SITES: 'switched,plugged'
          PROVIDERS: 'streak,adfocus,cuty,linkvertise,runtime'
          # Linkvertise only offers a ~60 minute wait wall from a datacenter IP,
          # so it stays disabled here. Run locally with LINKVERTISE_ENABLED=1.
          LINKVERTISE_ENABLED: '0'
          LINKVERTISE_WAIT_MIN: '0'
          ADFOCUS_RETRIES: '2'
          CUTY_RETRIES: '2'
          # Cloud Tokens to convert into runtime at the end of the run
          # (a number, or 'all' to spend the whole balance).
          RUNTIME_TOKENS: '1'
        run: xvfb-run -a -s "-screen 0 1440x900x24" node bot.mjs
