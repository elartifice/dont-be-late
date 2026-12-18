# Don't Be Late

A personal Chrome extension that opens your meetings, and the documents attached
to them, right when they start. It watches several Google accounts and several
calendars per account at once.

## What it does

- Every five minutes it reads the next 24 hours of the calendars you ticked,
  and every minute while a meeting is less than ten minutes away.
- A meeting is never opened from old news: if what is known about it is more
  than 90 seconds old (the Mac slept, Chrome was just started), the calendar is
  read again first, so a meeting cancelled or moved overnight does not open.
  That check waits five seconds at most; offline, the meeting opens from what
  was last known.
- One minute before a meeting starts (configurable) it opens the video call link
  in a new tab and the event's attached files in background tabs.
- Google links open as the account that owns the event (`authuser`), so a work
  meeting does not open in your personal account.
- It opens meetings you accepted, answered "maybe" to, or organise. Declined
  meetings never open; unanswered invitations do not open unless you say so.
- If your Mac was asleep at start time, it still opens the meeting when you are
  back within the late-join window (10 minutes by default).
- It holds back while the screen is locked and opens on unlock.
- The same meeting seen on two accounts or two calendars opens once.
- The popup lists what is coming up, with Join, Skip and Pause controls. The
  toolbar badge counts down the last hour.
- Pausing holds everything back. Pressing Resume opens a meeting the pause
  passed over if it can still be joined; a pause that runs out by itself does
  not.

Video links recognised: Google Meet, Zoom, Microsoft Teams, Webex, GoTo,
Whereby, Jitsi, Amazon Chime, RingCentral, Slack huddles, FaceTime.

## Install

```bash
npm install
```

```bash
npm run build
```

Then in Chrome: `chrome://extensions` > turn on **Developer mode** > **Load
unpacked** > choose the `dist/` folder. The options page opens by itself; click
**Add account** once per Google account.

Google shows a "Google hasn't verified this app" screen the first time you
connect each account, because this is your own unreviewed OAuth app. Click
**Advanced** > **Go to Don't Be Late (unsafe)**, then tick both calendar
permissions.

After changing code, run `npm run build` again and press the reload arrow on the
extension's card in `chrome://extensions`. Accounts and settings survive reloads.

## Google setup (already done once)

The extension signs in through its own OAuth client:

| | |
|---|---|
| Cloud project | `dont-be-late-118465` ("Dont Be Late"), no billing account |
| API enabled | Google Calendar API |
| OAuth app | External, published "In production", unverified (fine for up to 100 users) |
| Client | "Dont Be Late extension", type Web application |
| Redirect URI | `https://dfdonnkkdccekgocenoemblbgfopfamm.chromiumapp.org/oauth2` |
| Scopes | `openid`, `email`, `calendar.calendarlist.readonly`, `calendar.events.readonly` |
| Homepage and privacy policy | <https://elartifice.github.io/dont-be-late-site/> (source in `site/`) |

The client id and secret live in `.env` (mode 600, git-ignored) and are injected
into `dist/background.js` at build time, so treat the `dist/` folder as private
too: do not share or publish it. The secret is shown only once by Google; if
`.env` is lost, create a new secret under Google Auth Platform > Clients.

The extension id is pinned by the `key` in `static/manifest.json`, so the
redirect URI stays valid wherever the folder lives.

Two things worth knowing:

- Google deletes OAuth clients that go unused for six months. Normal use keeps
  it alive.
- A Google Workspace admin can block unreviewed apps. For a domain you
  administer: Admin console > Security > Access and data control > API controls >
  mark the app as trusted. The sign-in error in that case is
  `admin_policy_enforced`.

## Project layout

```
src/core/         Pure logic: link detection, merging, open/skip policy, time text
src/shared/       Types, constants, storage and messaging shared by every part
src/background/   Service worker: sign-in, sync, scheduler, tab opening, badge
src/popup/        Toolbar popup
src/options/      Settings page
static/           Manifest, icons, the two demo pages used by "Send a test meeting"
tests/unit/       Unit tests for src/core (vitest)
tests/e2e/        Browser tests against a mock Google server (Playwright)
site/             Source of the public homepage and privacy policy
scripts/          Build and icon scripts
```

## Tests

```bash
npm test
```

runs the type check, the unit tests and the browser tests. The browser tests
build a test variant into `dist-test/` whose Google endpoints point at a local
mock server, load it into Playwright's Chromium and drive the real sign-in,
sync, scheduling and tab-opening code.

## Troubleshooting

- **Badge shows `!`**: an account needs reconnecting. Open the options page and
  click Reconnect. Until then its already-known meetings still open, but new or
  changed ones are not seen.
- **A meeting did not open**: open the popup. Each meeting shows why it will or
  will not open (declined, not answered, paused, skipped). The options page has
  a log under Diagnostics.
- **Try it without waiting for a meeting**: options page > **Send a test
  meeting**. A demo tab and a demo document open about 15 seconds later.
- **Service worker console**: `chrome://extensions` > Don't Be Late >
  "service worker".
