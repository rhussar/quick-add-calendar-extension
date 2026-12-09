# Quick Add Calendar Extension

Turn a message, PDF, or screenshot into calendar events you can review before saving.

[Install from the Chrome Web Store](https://chromewebstore.google.com/detail/quick-add-calendar/dlbhijiimnofokdgdeikpenhmphnfgpn) · [Product website](https://quickaddcal.com)

<img src="docs/media/event-review.png" alt="Reviewing the date, time, and details of a sample event before saving to the calendar" width="380">

## Try the local demo

The demo runs the extension’s real review interface with sample results and a simulated calendar. It takes no account or API key.

```sh
npm ci
npm run demo
python3 -m http.server 4173 --bind 127.0.0.1 --directory dist
```

Open [the local preview](http://127.0.0.1:4173/preview.html?state=credits). Enter a short schedule, select **Create events**, then edit the sample events before saving them to the simulated calendar. The preview returns fixture events, so it works offline once the dependencies are installed.

## What’s here

- A Manifest V3 extension with a service worker, keyboard shortcuts, and capture from selected text.
- Image downscaling and lazy-loaded PDF handling.
- An event review screen with calendar selection, recurrence, and an edit history.

`npm test` builds the demo and checks its network isolation. To connect an unpacked build to an independently provisioned compatible backend, set `QAC_API_ORIGIN` and `QAC_GOOGLE_CLIENT_ID` at build time. The backend supplies the Google OAuth relay and event extraction API. The store build is the quickest way to use the live service.

This is a client source snapshot. Production service code, account data, and deployment credentials are kept in the private project.
