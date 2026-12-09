# Quick Add Calendar Extension

Turn a message, PDF, or screenshot into calendar events you can review before saving.

[Install from the Chrome Web Store](https://chromewebstore.google.com/detail/quick-add-calendar/dlbhijiimnofokdgdeikpenhmphnfgpn) · [Product website](https://quickaddcal.com)

<img src="docs/media/event-review.png" alt="Reviewing the date, time, and details of a sample event before saving to the calendar" width="380">

## Get started

### Try it

Use Chrome to [install Quick Add Calendar](https://chromewebstore.google.com/detail/quick-add-calendar/dlbhijiimnofokdgdeikpenhmphnfgpn). Open the extension, paste a date and time or attach a file, and choose **Create events**. Review the details before saving to Google Calendar. The local demo below uses a simulated calendar and lets you try the same review flow without an account or API key.

### Run locally

You’ll need **Node.js with npm** and **Python 3**. These commands build and serve the browser demo.

```sh
git clone https://github.com/rhussar/quick-add-calendar-extension.git
cd quick-add-calendar-extension
npm ci
npm run demo
python3 -m http.server 4173 --bind 127.0.0.1 --directory dist
```

Open [the local preview](http://127.0.0.1:4173/preview.html?state=credits), enter a short schedule, and select **Create events**. Edit the sample dates before saving them to the simulated calendar. The demo works offline after installation.

### Use a coding agent

```text
Clone https://github.com/rhussar/quick-add-calendar-extension and run the sample-data browser demo on localhost.
Follow the README, confirm the preview loads, and walk me through editing a sample event and saving it to the simulated calendar.
Use the demo's built-in fixtures.
```

## What’s here

- A Manifest V3 extension with a service worker, keyboard shortcuts, and capture from selected text.
- Image downscaling and lazy-loaded PDF handling.
- An event review screen with calendar selection, recurrence, and an edit history.

`npm test` builds the demo and checks its network isolation. To connect an unpacked build to an independently provisioned compatible backend, set `QAC_API_ORIGIN` and `QAC_GOOGLE_CLIENT_ID` at build time. The backend supplies the Google OAuth relay and event extraction API. The store build is the quickest way to use the live service.

This is a client source snapshot. Production service code, account data, and deployment credentials are kept in the private project.
