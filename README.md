<p align="center">
  <img src="static/icons/icon128.png" width="96" height="96" alt="Don't Be Late icon">
</p>

<h1 align="center">Don't Be Late</h1>

<p align="center">
  <strong>A Chrome extension that opens your meetings, and the documents attached to them, right when they start.</strong><br>
  It watches several Google accounts and calendars at once, so the work call, the client call on a shared calendar
  and the family video chat all open on time, each signed in as the right account.
</p>

<p align="center">
  <img alt="Chrome, Manifest V3" src="https://img.shields.io/badge/Chrome-Manifest%20V3-4F46E5?logo=googlechrome&logoColor=white">
  <img alt="TypeScript" src="https://img.shields.io/badge/TypeScript-strict-3178C6?logo=typescript&logoColor=white">
  <a href="LICENSE"><img alt="License: MIT" src="https://img.shields.io/badge/license-MIT-6B7280"></a>
  <img alt="Calendar access: read-only" src="https://img.shields.io/badge/calendar%20access-read--only-16A34A">
  <img alt="No server, no tracking" src="https://img.shields.io/badge/server-none-16A34A">
</p>

<table>
  <tr>
    <td width="33%" valign="top">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/popup-dark.png">
        <img width="100%" alt="The toolbar popup: today's meetings across two accounts, the next one highlighted with its attached documents, and a label on each meeting saying whether it will open by itself" src="docs/screenshots/popup-light.png">
      </picture>
    </td>
    <td width="67%" valign="top">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/options-dark.png">
        <img width="100%" alt="The settings page: two connected Google accounts with their calendars ticked, and the When to open settings" src="docs/screenshots/options-light.png">
      </picture>
    </td>
  </tr>
  <tr>
    <td align="center"><sub><b>The popup</b>: what is coming up, and what will open by itself</sub></td>
    <td align="center"><sub><b>Settings</b>: connect several accounts and pick the calendars to watch</sub></td>
  </tr>
</table>

## Why

Calendar reminders tell you a meeting is starting. You still have to find the event, click the link, check you are
in the right Google account and dig out the doc everyone is about to look at. Don't Be Late does that for you: one
minute before the start, the call opens in a new tab and the attached files open in background tabs beside it.

## What it does

**Opens the right thing at the right time**

- One minute before a meeting starts (configurable), it opens the video call link in a new tab and the event's
  attached files in background tabs.
- Google links open as the account that owns the event (`authuser`), so a work meeting does not open in your
  personal account.
- Video links recognised: Google Meet, Zoom, Microsoft Teams, Webex, GoTo, Whereby, Jitsi, Amazon Chime,
  RingCentral, Slack huddles and FaceTime.

**Several accounts, several calendars**

- Connect any number of Google accounts, then tick the calendars to watch in each, including ones shared with you.
- The same meeting seen on two accounts or two calendars opens once.

**Only the meetings you mean to attend**

- It opens meetings you accepted, answered "Maybe" to, or organise. Declined meetings never open by themselves;
  unanswered invitations stay in the popup with an **Open anyway** button unless you choose to open them too.
- The popup lists what is coming up, with **Join**, **Skip** and **Pause** controls, and says why each meeting will
  or will not open. The toolbar badge counts down the last hour.

**Never acts on stale information**

- Every five minutes it reads the next 24 hours of the calendars you ticked, and every minute while a meeting is
  less than ten minutes away.
- If what it knows about a meeting is more than 90 seconds old (the computer slept, Chrome was just started), it
  reads the calendar again first, so a meeting cancelled or moved overnight does not open. That check waits five
  seconds at most; offline, the meeting opens from what was last known.
- If the computer was asleep at start time, the meeting still opens when you are back, within the late-join
  window (10 minutes by default).
- Nothing opens on a locked screen; the meeting opens when you unlock.
- Pausing holds everything back. Pressing **Resume** opens a meeting the pause passed over if it can still be
  joined; a pause that runs out by itself does not.

## Privacy

- **Read-only.** The extension asks only for `openid`, `email`, `calendar.calendarlist.readonly` and
  `calendar.events.readonly`. It cannot create, change or delete anything, and it does not read the contents of
  attached files.
- **No server.** It talks only to Google's sign-in and Calendar API. Everything it reads, including sign-in
  tokens, stays in the extension's local storage inside your Chrome profile.
- **No analytics, no ads, no tracking.**

Full details: [privacy policy](https://elartifice.github.io/dont-be-late-site/privacy.html).

## Install

Don't Be Late is not on the Chrome Web Store. You build it from source and connect it to a Google OAuth client
of your own, which takes about ten minutes the first time.

You need Chrome 120 or newer and [Node.js](https://nodejs.org/) (current LTS).

### 1. Create a Google OAuth client

In the [Google Cloud Console](https://console.cloud.google.com/):

1. Create a project (no billing account needed) and enable the **Google Calendar API** for it.
2. Open **Google Auth Platform** and set up the consent screen. Choose **External**, or **Internal** if everyone
   who will use it is in your own Google Workspace organisation.
3. Under **Data access**, add these scopes:
   `openid`, `.../auth/userinfo.email`, `.../auth/calendar.calendarlist.readonly`,
   `.../auth/calendar.events.readonly`.
4. Under **Audience**, press **Publish app** to move it to **In production**. While an app is in *Testing*,
   Google expires its sign-ins after seven days. An unverified app in production works for up to 100 users.
5. Under **Clients**, create a client of type **Web application** with this authorised redirect URI:

   ```
   https://dfdonnkkdccekgocenoemblbgfopfamm.chromiumapp.org/oauth2
   ```

   The extension ID in that address is fixed by the `key` in `static/manifest.json`, so it is the same for every
   build. The options page also shows it, with a Copy button.

### 2. Build

```bash
npm install
cp .env.example .env && chmod 600 .env   # then paste your client ID and secret into .env
npm run build
```

The client ID and secret are compiled into `dist/background.js`, so treat your `dist/` folder as private: do not
share or publish it. `.env` and `dist/` are git-ignored.

### 3. Load it into Chrome

Open `chrome://extensions`, turn on **Developer mode**, click **Load unpacked** and choose the `dist/` folder. The
options page opens by itself; click **Add account** once per Google account.

The first time you connect each account, Google shows a "Google hasn't verified this app" screen, because this is
your own unreviewed OAuth app. Click **Advanced** › **Go to Don't Be Late (unsafe)**, then tick both calendar
permissions.

After changing code, run `npm run build` again and press the reload arrow on the extension's card in
`chrome://extensions`. Accounts and settings survive reloads.

**Try it without waiting for a meeting:** options page › **Send a test meeting**. A demo call and a demo document
open about 15 seconds later.

### Using it across a Google Workspace organisation

A Workspace admin can block unreviewed apps. If sign-in fails with `admin_policy_enforced`, an admin can allow it
under Admin console › Security › Access and data control › API controls, by marking the app as trusted.

## Troubleshooting

- **Badge shows `!`**: an account needs reconnecting. Open the options page and click **Reconnect**. Until then
  its already-known meetings still open, but new or changed ones are not seen.
- **A meeting did not open**: open the popup. Each meeting shows why it will or will not open (declined, not
  answered, paused, skipped). The options page has a log under **Diagnostics**.
- **Service worker console**: `chrome://extensions` › Don't Be Late › "service worker".
- **Google OAuth clients that go unused for six months are deleted** by Google. Normal use keeps yours alive; if it
  is gone, create a new one and rebuild.

## How it works

The extension signs in with `chrome.identity.launchWebAuthFlow`, using the authorization-code flow with PKCE and
offline access. Chrome's simpler `getAuthToken` only works for the one account signed in to Chrome, so it could not
watch several accounts. A service worker syncs the calendars on a `chrome.alarms` schedule, merges the events from
every account into one list, and a scheduler decides, meeting by meeting, whether and when to open it.

```
src/core/         Pure logic: link detection, merging, open/skip policy, time text
src/shared/       Types, constants, storage and messaging shared by every part
src/background/   Service worker: sign-in, sync, scheduler, tab opening, badge
src/popup/        Toolbar popup
src/options/      Settings page
static/           Manifest, icons, the two demo pages used by "Send a test meeting"
tests/unit/       Unit tests for src/core (Vitest)
tests/e2e/        Browser tests against a mock Google server (Playwright)
tests/screenshots/ The script behind the screenshots in this README
site/             Source of the homepage and privacy policy
scripts/          Build and icon scripts
```

## Development

```bash
npm test             # type check, unit tests and browser tests
npm run watch        # rebuild dist/ on every change
npm run screenshots  # retake the README screenshots into docs/screenshots/
```

The browser tests build a test variant into `dist-test/` whose Google endpoints point at a local mock server, load
it into Playwright's Chromium and drive the real sign-in, sync, scheduling and tab-opening code. The browser cannot
resolve any other host name during the tests, so nothing leaves the machine. The screenshots are taken the same
way, with made-up accounts and meetings.

## License

[MIT](LICENSE). Several icons use path data from [Feather Icons](https://github.com/feathericons/feather), also
MIT; see [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

---

<sub>Don't Be Late is an independent project, not affiliated with or endorsed by Google. Google Calendar, Google Meet
and Google Docs are trademarks of Google LLC.</sub>
