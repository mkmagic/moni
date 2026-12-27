---
name: israeli-scraper
description: Guidelines on installing, updating, and using the israeli-bank-scrapers library in the Moni project.
---

# Israeli Bank Scrapers Skill

This document explains how to set up, troubleshoot, and use the `israeli-bank-scrapers` library for retrieving financial transactions for the Moni project.

## 1. Installation

Navigate to your dependencies directory and install the package:
```bash
npm init -y
npm install israeli-bank-scrapers --save
```

### Puppeteer Troubleshooting (macOS / arm64)
The `israeli-bank-scrapers` library uses Puppeteer, which downloads a Chrome binary. Sometimes this installation fails silently or throws `Failed to launch the browser process: no such file`.

To fix this, either force Puppeteer to install Chrome:
```bash
npx puppeteer browsers install chrome
```
**Or** pass your system's native Chrome path in the scraper options:
```javascript
executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
```

### Puppeteer on the Linux server

Do not use `npx puppeteer browsers install chrome` or a service-user cache in production. The old
Puppeteer 24 installer used `extract-zip`, silently produced incomplete Chrome trees on Node 26,
and did not provide Moni's required artifact digest/ownership boundary. Puppeteer 25 removed that
dependency, but production still uses Moni's smaller deterministic path: `release.sh` installs the
exact version and SHA-256 in `deploy/chrome-for-testing.env` as root under `/opt/moni/chrome` and
sets `MONI_CHROME_PATH`. Update that reviewed pin when Puppeteer's supported Chrome changes.

**Runtime libraries** the Chrome download does *not* include (Ubuntu 24.04 names — note the
`t64` suffixes, the pre-24.04 names in most "Chrome in Docker" recipes will not resolve):

```
libnss3 libatk1.0-0t64 libatk-bridge2.0-0t64 libcups2t64 libxkbcommon0 libxcomposite1
libxdamage1 libxfixes3 libxrandr2 libgbm1 libasound2t64 libpango-1.0-0 libcairo2
libatspi2.0-0t64 fonts-liberation
```

**Chrome's sandbox is blocked by AppArmor on Ubuntu 24.04+.** The default
`kernel.apparmor_restrict_unprivileged_userns=1` makes Chrome die with
`FATAL … zygote_host_impl_linux.cc: No usable sandbox!` — *even as a non-root user*, so the usual
"don't run as root" advice does not fix it. Two ways out, and they are **not** equivalent:

```bash
sysctl -w kernel.apparmor_restrict_unprivileged_userns=0   # preferred: keeps Chrome's sandbox
```

versus passing `--no-sandbox`, which **disables** it. The scraper stack is untrusted by design
(`threat-model.md` §2 lists a compromised dependency as hostile, and it runs with plaintext Tier-0
in memory), so `--no-sandbox` on a real host silently deletes a boundary that
`security-design-principles.md` §20 is separately trying to build. Acceptable on a throwaway probe
box; not on anything that holds real credentials.

**Chrome also needs a writable `$HOME`.** Its crash reporter (Crashpad) keeps a database under
`~/.config/<product>/Crash Reports` and Chrome dies at launch if it can't create it
(`chrome_crashpad_handler: --database is required`). `--disable-crash-reporter` /
`--disable-breakpad` do **not** stop this (tested on Chrome 153). Production gives the service a
writable `HOME` inside LUKS (#152, `deployment` skill); on a probe box, use a normal user's home.

Also pass `--disable-dev-shm-usage`: Docker defaults `/dev/shm` to 64 MB and Chrome dies mid-page
with renderer crashes rather than a clean error. `scrape-worker.mts` passes **no** launch `args`
today (`scrape-worker.mts:77`), so this is still an open gap for deployment.

## 2. Version Verification and Updates

To ensure you have the correct/latest version:
```bash
npm ls israeli-bank-scrapers
```

To update the package to the latest version:
```bash
npm install israeli-bank-scrapers@latest --save
```

**This package is PATCHED.** `patches/israeli-bank-scrapers+6.13.3.patch` is applied by
`patch-package` via the root `postinstall` (verified to run even though npm gates *dependency*
postinstall scripts). Upgrading the package will orphan the patch — re-check whether both fixes are
still needed, and regenerate with `npx patch-package israeli-bank-scrapers`. Both are upstream bugs
worth reporting (`npx patch-package israeli-bank-scrapers --create-issue` drafts the issue). Re-checked
at 6.13.3 (2026-12-27): `leumi.js` is unchanged since 6.12.2, so upstream still ships both bugs:

1. **Leumi `getLoginOptions` waited on `load` for `https://www.leumi.co.il/he`, which never fires.**
   Leumi added hCaptcha + `captcha.perfdrive.com` (F5/Shape) assets to their public homepage; they
   abort and the `load` event never arrives, so the *first* navigation times out at 30s before
   login is even attempted. `checkReadiness` immediately navigates away to
   `hb2.../authenticate/logon` anyway, so the page only needs to have parsed →
   `waitUntil: 'domcontentloaded'`. **This is not captcha evasion** — the captcha is on a page the
   scraper discards; it's a wait-condition bug the third-party script exposed.
2. **`INVALID_PASSWORD_MSG` was stale.** Leumi reworded it to
   `אחד או יותר מפרטי ההזדהות שהוקלדו שגויים` (was `…שמסרת שגויים. ניתן לנסות שוב`). The exact-string
   match never fired, so a wrong password hung the full 60s and then failed on the unrelated
   `a[title="דלג לחשבון"]` selector. The patch broadens it to the shared prefix
   (`leumi/leumi.js:32`), which **is** correct — see the warning immediately below.

> [!WARNING]
> **Fix 2 does not currently work, and this section previously claimed it did.**
> Observed 2026-07-31 (#54) with the patch verifiably applied: a wrong Leumi password still hangs
> ~60s and still dies on `a[title="דלג לחשבון"]` — the exact symptom the patch exists to remove.
> A failure screenshot confirms Leumi *did* render
> `אחד או יותר מפרטי ההזדהות שהוקלדו שגויים`, and the patched constant *is* a prefix of it. So the
> string is right and the break is **downstream of the patch**.
>
> Most likely cause, **unconfirmed**: the `InvalidPassword` detector never reads that text from the
> page directly. It reads it via `pageEvalAll(page, 'svg#Capa_1', …)` and then walks
> `parentElement.children[1].innerText` (`leumi/leumi.js:42`) — a DOM-shape assumption about the error
> *icon* that the patch never touched. If Leumi renamed or restructured that icon, `errorMessage`
> is `undefined`, `undefined?.startsWith(...)` is falsy, and `InvalidPassword` can never match no
> matter how correct the string is. A DOM probe attempting to confirm this failed to reproduce the
> error state, so treat it as a lead, not a finding.
>
> **Practical consequence:** do not use `INVALID_PASSWORD` as your signal that a Leumi login was
> reached. A ~60s hang ending in the `דלג לחשבון` selector error is currently indistinguishable
> from a genuine block. Read a failure screenshot instead (see §2b).

## 2b. Debugging a failing scrape

**Start with `sync_runs.error`.** `src/lib/connectors/scrape-failure.ts` maps the library's error to a
safe code: `blocked_403`/`blocked_429`/`blocked` (bot protection), `http_<status>`,
`unexpected_response` (non-JSON reply, often a block page), `timeout`, `network_error`,
`browser_launch_failed`. `scrape_failed` means the message was not recognised: add a pattern there,
anchored to the start of the message, and never copy message text into the code.

**Max (since 6.13.2) logs in through its API, not the login page.** The login page serves a Radware
bot challenge to automated browsers from any IP (seen 2026-12-27 from prod and the Mac), so the
reachability probe's old `max` CHALLENGE verdict was about that page. An `http_400` from Max can mean
the stored password is longer than 14 characters: the website silently cuts it, the API rejects it
(upstream #1259, PR #1332).

**`timeout` is the wrong knob.** Despite its doc comment ("Maximum navigation time in
milliseconds"), `ScraperOptions.timeout` is passed to `puppeteer.launch()` and only bounds *browser
startup*. The option that reaches `page.setDefaultTimeout()` — and therefore governs `page.goto` —
is **`defaultTimeout`** (base-scraper-with-browser.js:95 vs :136). Setting `timeout` changes
nothing and the error still says 30000. `scrape-worker.mts` sets `defaultTimeout: 60_000`.

`navigationRetryCount` does **not** help a timeout: it only retries on a non-ok HTTP status, and a
timeout throws out of `page.goto` before that check.

Turn on the library's own step logging and a failure snapshot:
```bash
DEBUG='israeli-bank-scrapers:*' MONI_SCRAPE_FAILURE_SCREENSHOT=/tmp/fail.png npm run scrape:test -- …
```
The debug stream names the step (`navigate to login url` → `execute 'checkReadiness' interceptor` →
`fill login components` → `click on login submit button` → `handle login results SUCCESS`), which
the error message never does. **Read the screenshot** — a wrong password shows the bank's own red
error on the page, which is far faster than inferring it.

Ignore the `ERR_ABORTED` flood for `cache.bankleumi.co.il/adrum/...` and `gate-keeper` — those are
AppDynamics monitoring assets cancelled during navigation, not the failure.

**Isolate bank-changed-their-UI from we-broke-something with a credential-free probe.** Drive
Puppeteer at the same URL with the same waits and assert the selectors exist — no credentials, no
lockout risk, repeatable. That is what proved Leumi's login page was fine (2.2s, all selectors
present) and moved the search to the homepage navigation. Do this *before* retrying with real
credentials: repeated failed logins can lock a real bank account.

Note `getLoginOptions().loginUrl` for Leumi is the marketing homepage `www.leumi.co.il/he`, NOT the
login page — probing the obvious URL tests the wrong thing.

### Reachability probe: which banks can THIS machine reach?

`node scripts/scraper-test/reachability-probe.mjs [--only discount,leumi] [--out r.json]` (set
`MONI_CHROME_PATH` for a non-bundled Chrome; non-root user on Linux, no `--no-sandbox`). It derives each
bank's `loginUrl` and first-field selector from the library's own `getLoginOptions({})`, loads it once
(one retry after 30s if not OK) and reports `OK | NETWORK_BLOCK | HTTP_<n> | CHALLENGE | NO_FORM | ERROR`
plus egress IP. It types and submits nothing; isracard/amex/oneZero have no form so they are only navigated to.
It sends a normal Chrome UA: Cal and Behatsdaa 403/reject `HeadlessChrome` from any IP (seen 2026-10-06).
- **Proves:** the host is reachable and the login form renders, up to the login form.
- **Does NOT prove:** that login works. Some banks bot-check only on submit (e.g. Isracard).
- **Method:** run it on the candidate server and on a control machine (the Mac) at the same time and diff.
  A bank that is OK on the control but NETWORK_BLOCK/CHALLENGE on the server is blocked by that network
  (this is how Discount's block of DigitalOcean Frankfurt shows up).

### `errorMessage` contains the credential. Never persist or print it raw.

`israeli-bank-scrapers` embeds **the failing request's POST body** in `errorMessage`. Verified
2026-07-31 (#54) — a failed Isracard login produced:

```
fetchPostWithinPage parse error: Unexpected end of JSON input,
url: https://digital.isracard.co.il/services/ProxyRequestHandler.ashx?reqName=ValidateIdData,
data: {"id":"<NATIONAL ID>","cardSuffix":"<CARD DIGITS>","countryCode":"212",...}
```

For `isracard`/`amex`, `id` and `card6Digits` are **two of the three `loginFields`** — i.e. this is
Tier-0 credential material, not merely Tier-1. Anything that stores, logs, prints or ships
`errorMessage` unfiltered is leaking it.

Scrub every supplied credential value out of the string before it goes anywhere:

```ts
function redact(text: string, credentials: Record<string, string>): string {
  let out = text;
  for (const [field, value] of Object.entries(credentials)) {
    if (String(value ?? "").length < 3) continue; // below 3 chars, matches innocent substrings
    out = out.split(String(value)).join(`[REDACTED:${field}]`);
  }
  return out;
}
```

Redact **before** the value reaches a classifier, a log line, or a DB write — not just before the
final write — because intermediate error paths tend to echo the message to stdout on the way.

A **failure screenshot leaks too**: the login form is captured with the identifier typed into it.
Passwords render masked; national IDs, usernames and card digits do not. Treat any
`storeFailureScreenShotPath` output as Tier-1 and shred it after reading.

## 3. Example Scripts

In the `scripts/` directory of this skill, you will find template `.mjs` scripts to test basic connectivity:

- **`leumi.mjs`**: Basic scraper for Bank Leumi.
- **`isracard.mjs`**: Scraper for Isracard, pulling exactly the last month of transactions.

### Running the Scripts

> [!CAUTION]
> These templates hold credentials as inline literals, which **contradicts the rule the rest of
> this project follows**. `scripts/scrape-test.ts` states it directly: *"Credentials come from
> stdin, NEVER argv — argv is visible in `ps` output and shell history."* An inline literal is
> worse than argv: it is a Tier-0 secret sitting in a file, one `git add -A` from being committed.
> Read from stdin instead, and keep the shell out of it too (`unset HISTFILE`, `read -rs`).

1. Pipe credentials in on stdin rather than editing them into the file (`username`/`password` for
   banks, or `id`/`card6Digits`/`password` for credit cards).
2. Run the script using Node.js:
   ```bash
   node leumi.mjs
   ```
3. On success, the script outputs the list of `txns` containing `date`, `description`,
   `chargedAmount`, `status`, etc., so you can verify the transaction fields.

**Do not read `INVALID_PASSWORD` as "the login page was reached" for Leumi** — see the warning in
§2 — and do not read `GENERIC` as "blocked". Both were observed in #54 on runs that had loaded the
real login page perfectly well; one was the provider rejecting a malformed national ID, the other
was a server-side credential rejection. **The screenshot is the evidence; the error type is not.**

**A successful scrape that returns zero transactions is a failure, not a pass.** Count the rows —
`accounts.reduce((n, a) => n + a.txns.length, 0)` — and treat `0` as a failure until you have
confirmed from a known-good environment that the account genuinely has no activity in the window.
Trusting `success: true` or the exit code hides exactly the failure mode anti-automation produces.
