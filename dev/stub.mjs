// The stubbed extension API shared by the preview harness (dev/preview.mjs) and
// the store-screenshot harness (dev/shots.mjs). Both render the real popup and
// options pages outside Chrome; neither should drift from the other, so the stub
// lives in one place.
//
// Query params pick the starting state:
//   ?state=fresh     no consent, no key   (what a brand-new install sees:
//                    the welcome tour, then the disclosure)
//   ?state=reconsent consented on an older notice version — the disclosure
//                    again, but no tour
//   ?state=nokey     consented, no key
//   ?state=ready     consented + key, two Google accounts connected (default)
//   ?state=template  consented + key, no account — the prefilled-tab fallback
//   ?state=credits   consented, no key — hosted mode with a balance and an account
//
// ?balance=N overrides the credits state's balance, so the spent-out row
// (?state=credits&balance=0) and the bar's ends can be looked at directly.
//
// ?opens=N seeds the lifetime open count. Storage here is per page load, so
// this is the only way to reach an open the popup treats as anything other
// than the first — ?opens=2 makes the next one the third, which is the open
// that carries the calendar tip.
//
// Hooks that let a caller stage a specific outcome before pressing Next:
//   window.__events  = [...]  the events the next extract comes back with
//   window.__budget  = {...}  makes the next extract come back over budget
//   window.__outOfCredits     makes the next extract come back with none left
//   window.__charged = "3"    what the next hosted extract says it used
//   window.__balance = "2"    the balance it comes back with (low values are
//                             what make the review header mention it at all)
//   window.__history = [...]  what Settings → History reads out of "storage"
//   window.__saveFails = true  make the edit screen's Save come back refused
//   window.__dropEdit = true   swallow the edit request, the way a stale
//                              service worker with no such route would

// The consent gate checks the version, not just that a date is there, so the
// stub reads the real constant rather than a copy that goes stale the next time
// the privacy notice changes.
import { readFileSync } from "node:fs";
import { CONSENT_VERSION } from "../src/settings.js";

// The Account screen prints chrome.runtime.getManifest().version. Read from the
// real manifest for the same reason CONSENT_VERSION is imported above: a copy
// here would go stale at the next release and show the harness a version the
// extension has not been on for months.
const { version: EXT_VERSION } = JSON.parse(
  readFileSync(new URL("../public/manifest.json", import.meta.url), "utf-8")
);

export function makeStub() {
  return `
<script>
const state = new URLSearchParams(location.search).get('state') || 'ready';
const CONSENTED = '2026-08-16T00:00:00Z';
const VERSION = ${CONSENT_VERSION};
const stored = {
  ready: { consentedAt: CONSENTED, consentVersion: VERSION, apiKey: 'example-preview-key' },
  solo: { consentedAt: CONSENTED, consentVersion: VERSION, apiKey: 'example-preview-key' },
  template: { consentedAt: CONSENTED, consentVersion: VERSION, apiKey: 'example-preview-key' },
  nokey: { consentedAt: CONSENTED, consentVersion: VERSION, apiKey: '' },
  // Hosted mode signed in: the only state where the credits group, the Account
  // row, and the Account screen render at all.
  credits: {
    consentedAt: CONSENTED, consentVersion: VERSION, apiKey: '', mode: 'hosted',
    hostedToken: 'stub-session', hostedEmail: 'alex@example.com',
    // A string, the way /api/me sends it: credits live in tenths server-side
    // and are formatted there, so anything here that treats the balance as a
    // number has to say so.
    hostedBalance: new URLSearchParams(location.search).get('balance') ?? '87',
    // ?shared=1 is the Share row after the link has been copied: the plain
    // signpost rather than the coloured invitation.
    hasShared: new URLSearchParams(location.search).get('shared') === '1',
  },
  fresh: { consentedAt: '', apiKey: '' },
  // An existing user after a CONSENT_VERSION bump: date set, version stale.
  // boot() must land straight on the disclosure, never the welcome tour.
  reconsent: { consentedAt: CONSENTED, consentVersion: VERSION - 1, apiKey: '' },
}[state];
// Seeded before any screen renders, so countOpen's increment lands on top of it.
stored.opens = Number(new URLSearchParams(location.search).get('opens') ?? 0);
// "ready" previews with two Google accounts connected, so the review screen's
// target picker and the settings account rows render; the other states show
// the not-connected (template fallback) experience. "template" is "ready" minus
// the accounts: events leave as a prefilled Google Calendar tab.
//
// ⚠️ Only "credits" reaches the review screen now. migrateSettings pins mode to
// "hosted", so every state without a hostedToken — "ready", "solo", "template",
// "nokey" — bounces off Next to the sign-in screen no matter what key it holds.
// The store screenshots are taken in "credits" for that reason. If the own-key
// path is ever offered again, these come back to life as written.
//
// "solo" is one account with one calendar — the majority setup, and the state
// where the review screen must offer no destination picker at all.
const connected = state === 'ready' || state === 'solo' || state === 'credits';
const solo = state === 'solo';
const ACCOUNT = (sub, email) => ({
  sub, email, refreshToken: "stub", accessToken: "stub",
  expiresAt: Date.now() + 3600000, scopes: [], needsReconnect: false, preferredCalendarId: "primary",
});
const demoAccounts = !connected
  ? []
  : solo
    ? [ACCOUNT("1001", "alex@example.com")]
    : [ACCOUNT("1001", "alex@example.com"), ACCOUNT("1002", "alex@work.example")];
// Real Google calendar colours, so the dots read the way they do in Google
// Calendar rather than as invented swatches.
//
// Note the primary calendars' ids: Google keys a primary calendar by the
// account's own address, never by the literal "primary" — that word is only an
// alias you may pass back. A stub that used the alias here would quietly hide
// the case where a saved default names the alias and the picker has to match
// it up against the real id.
const demoTargets = solo
  ? [{ accountSub: "1001", email: "alex@example.com", calendarId: "alex@example.com", summary: "Personal", primary: true, color: "#9fe1e7" }]
  : [
      { accountSub: "1001", email: "alex@example.com", calendarId: "alex@example.com", summary: "Personal", primary: true, color: "#9fe1e7" },
      { accountSub: "1001", email: "alex@example.com", calendarId: "family", summary: "Family", primary: false, color: "#f6bf26" },
      { accountSub: "1002", email: "alex@work.example", calendarId: "alex@work.example", summary: "Work", primary: true, color: "#b39ddb" },
    ];
Object.assign(stored, {
  capUSD: 1.5,
  spendDate: new Date().toISOString().slice(0, 10),
  spendTotal: 0.14,
  spendAllTime: 2.37,
  googleAccounts: demoAccounts,
  defaultTarget: { accountSub: connected ? "1001" : "", calendarId: "primary" },
  // A few uses in, so Settings reads like a real install. The store-review
  // ask itself can't be seen here at all: it is a card the worker injects into
  // the active tab once the popup closes, and this harness is a page in a tab
  // with no worker behind it. Load the unpacked build in Chrome to see it.
  adds: 3,
});

// The options page lists calendars through the real calendar.js; intercept
// just that call so the preview needs no network. The popup no longer fetches
// this itself — it asks the worker, stubbed as getTargets below.
const realFetch = globalThis.fetch.bind(globalThis);
globalThis.fetch = async (url, init) => {
  if (String(url).includes("googleapis.com/calendar/v3/users/me/calendarList")) {
    // Google only sends the RGB backgroundColor when colorRgbFormat is asked
    // for; otherwise the entry carries the index-based colorId and nothing
    // else. Mirrored here, because a stub that always returns the colour hides
    // exactly the bug where we forget to request it.
    const rgb = String(url).includes("colorRgbFormat=true");
    const items = [
      { id: "alex@example.com", summary: "Personal", primary: true, ...(rgb ? { backgroundColor: "#9FE1E7" } : { colorId: "7" }) },
      { id: "family", summary: "Family", ...(rgb ? { backgroundColor: "#F6BF26" } : { colorId: "5" }) },
    ];
    return new Response(JSON.stringify({ items }), { status: 200, headers: { "Content-Type": "application/json" } });
  }
  return realFetch(url, init);
};

const SAMPLE = [
  { title: "Design review", start: "2027-01-12T14:00:00", end: "2027-01-12T14:30:00",
    all_day: false, location: "Meeting Room A", description: "Bring the latest mockups.", confidence: "high" },
  { title: "Team planning day", start: "2027-01-15", end: "2027-01-16",
    all_day: true, location: "Office", description: "Draft priorities before the meeting.", confidence: "medium" },
];

// What Settings → History shows. Held in a mutable so the stubbed undo path
// can change it and the screen re-renders from "storage" for real.
const DAY = 86400000;
let stubHistory = [
  { id: "b1", at: Date.now() - 2 * 3600000, calendarId: "primary", viaTemplate: false,
    events: [
      { id: "ev1", title: "Dinner with Sam", start: "2026-08-20T19:30:00", end: "2026-08-20T21:00:00",
        all_day: false, htmlLink: "https://calendar.google.com/event?eid=demo1", removedAt: "" },
      { id: "ev2", title: "Company offsite", start: "2026-09-03", end: "2026-09-05",
        all_day: true, htmlLink: "https://calendar.google.com/event?eid=demo2", removedAt: "" },
      { id: "ev5", title: "Design workshop", start: "2026-09-01T10:05:00", end: "2026-09-01T11:25:00",
        all_day: false, recurrence: "RRULE:FREQ=WEEKLY;BYDAY=TU,TH;UNTIL=20261026T235959Z",
        htmlLink: "https://calendar.google.com/event?eid=demo5", removedAt: "" },
    ] },
  { id: "b2", at: Date.now() - 3 * DAY, calendarId: "primary", viaTemplate: false,
    events: [
      { id: "ev3", title: "Dentist", start: "2026-08-14T09:00:00", end: "2026-08-14T09:45:00",
        all_day: false, htmlLink: "https://calendar.google.com/event?eid=demo3", removedAt: "" },
      { id: "ev4", title: "Book club", start: "2026-08-21T18:00:00", end: "2026-08-21T19:30:00",
        all_day: false, htmlLink: "https://calendar.google.com/event?eid=demo4",
        removedAt: new Date(Date.now() - DAY).toISOString() },
    ] },
  { id: "b3", at: Date.now() - 9 * DAY, calendarId: "primary", viaTemplate: true,
    events: [
      { id: null, title: "Parent-teacher night", start: "2026-08-12T17:00:00", end: "2026-08-12T18:00:00",
        all_day: false, htmlLink: "https://calendar.google.com/calendar/render?action=TEMPLATE", removedAt: "" },
    ] },
];
// Pad out the past so the "Show older" paging has something to page.
for (let i = 0; i < 9; i++) {
  stubHistory.push({ id: "old" + i, at: Date.now() - (14 + i * 3) * DAY, calendarId: "primary", viaTemplate: false,
    events: [{ id: "oldev" + i, title: "Older event " + (i + 1), start: "2026-07-" + String(20 - i).padStart(2, "0") + "T12:00:00",
      end: "2026-07-" + String(20 - i).padStart(2, "0") + "T13:00:00", all_day: false,
      htmlLink: "https://calendar.google.com/event?eid=old" + i, removedAt: "" }] });
}

// Location and notes are what the real getEvent reads back off Google and the
// History record never keeps, so the preview has to hold them somewhere else
// too — otherwise the edit card would open with two permanently empty fields
// and the whole point of fetching before editing would be invisible here.
const stubDetails = {
  ev1: { location: "Example Restaurant", description: "Sam's booking — table under Hussar." },
  ev2: { location: "Presidio Landmark", description: "" },
  // Has a Meet on it, so the card shows the drawer open with the box ticked.
  ev5: { location: "", description: "Bring the pre-read.", conference: true },
  // Marked private in Google Calendar, so opening this one shows the card's
  // More section already open — the one state where it opens itself.
  ev3: { location: "Dr. Aoki, 2nd floor", description: "", visibility: "private" },
};

/** Whatever the preview knows about an event, in the shape getEvent returns. */
function stubEvent(id) {
  for (const b of stubHistory) {
    for (const e of b.events) {
      if (e.id !== id) continue;
      return {
        id: e.id,
        title: e.title,
        start: e.start,
        end: e.end,
        all_day: Boolean(e.all_day),
        recurrence: e.recurrence ?? "",
        location: stubDetails[id]?.location ?? "",
        description: stubDetails[id]?.description ?? "",
        // getEvent resolves both rather than passing Google's omissions on, so
        // the preview has to as well or the card reads a shape it never sees.
        transparency: stubDetails[id]?.transparency ?? (e.all_day ? "transparent" : "opaque"),
        visibility: stubDetails[id]?.visibility ?? "default",
        conference: Boolean(stubDetails[id]?.conference),
        htmlLink: e.htmlLink,
        cancelled: false,
      };
    }
  }
  return null;
}

let newEventSeq = 0;

const listeners = [];
const storageListeners = [];
// ?draft=... seeds the key the omnibox writes, so the "q <text>" handoff can be
// eyeballed here: boot() finds a pending draft exactly as it would after Chrome
// handed the address bar's text to the worker.
const seededDraft = new URLSearchParams(location.search).get("draft");
// &prefill=1 seeds the draft in the shape the input box stashes as it's typed
// in (and the context menu uses): put back in the box on open, never auto-run.
const seededPrefill = new URLSearchParams(location.search).get("prefill") === "1";
const sessionStored = seededDraft
  ? { pendingDraft: { text: seededDraft, at: Date.now(), ...(seededPrefill ? { prefillOnly: true } : {}) } }
  : {};
const port = {
  postMessage(msg) {
    if (msg.type === "discardStash") return; // fire-and-forget, no reply
    if (msg.type === "connectGoogle") return; // sign-in is stubbed out in preview
    // The reading stage: what the spinner rotates its phrases over. Set
    // window.__delay to linger on it.
    if (msg.type === "extract") {
      listeners.forEach((fn) => fn({ type: "status", message: "Reading it over…", rotate: true, startedAt: Date.now() }));
    }
    setTimeout(() => {
      // Both real extract paths hand back events that have been through
      // normalizeEvent (src/extract.js), so the preview has to as well —
      // otherwise a staged event arrives in the model's vocabulary and the
      // card reads fields that in production would already be translated.
      // Deliberately the same two lines rather than an import: this string is
      // injected into the page before the bundle exists.
      const events = structuredClone(window.__events ?? SAMPLE).map((e) => ({
        ...e,
        transparency: e.shows_as === "free" ? "transparent" : e.shows_as === "busy" ? "opaque" : "",
        conference: Boolean(e.needs_meet),
      }));
      let reply;
      if (msg.type === "extract") {
        // Hosted and own-key extractions come back in different shapes — the
        // first priced in credits, the second in dollars — and the review
        // screen reads whichever it's given. The credits state has to send the
        // hosted one, or that header can't be looked at here at all.
        reply = window.__outOfCredits
          ? { type: "outOfCredits" }
          : window.__budget
            ? { type: "overBudget", capUSD: 1.5, ...window.__budget }
            : state === 'credits'
              ? { type: "extracted", events,
                  charged: window.__charged ?? "0.5",
                  balance: window.__balance ?? stored.hostedBalance }
              : { type: "extracted", events, cost: window.__cost ?? 0.021,
                  estimate: 0.23, inputTokens: 5400, spentToday: 0.14 };
      } else if (msg.type === "undoEvents") {
        const at = new Date().toISOString();
        const ids = new Set(msg.eventIds);
        for (const b of stubHistory) for (const e of b.events) if (ids.has(e.id)) e.removedAt = at;
        reply = { type: "undone", results: msg.eventIds.map((id) => ({ id, ok: true, title: id })) };
      } else if (msg.type === "editEvent" && window.__dropEdit) {
        return; // pretend an older worker is running and has no such route
      } else if (msg.type === "editEvent") {
        const event = stubEvent(msg.eventId);
        reply = event
          ? { type: "editReady", ok: true, event, calendarId: "primary" }
          : { type: "editReady", ok: false, error: "That event is no longer in this extension's history." };
      } else if (msg.type === "editBatch") {
        const found = msg.eventIds.map((id) => stubEvent(id)).filter(Boolean);
        reply = found.length
          ? { type: "editBatchReady", ok: true, events: found,
              failed: msg.eventIds.filter((id) => !stubEvent(id)).map((id) => ({ eventId: id, error: "gone" })) }
          : { type: "editBatchReady", ok: false, error: "Those events are no longer in this extension's history." };
      } else if (msg.type === "updateBatch") {
        // Same application as updateEvent, once per entry.
        for (const { eventId, changes = {} } of msg.updates) {
          const details = (stubDetails[eventId] ??= { location: "", description: "" });
          if ("location" in changes) details.location = changes.location;
          if ("description" in changes) details.description = changes.description;
          for (const b of stubHistory) {
            for (const e of b.events) {
              if (e.id !== eventId) continue;
              if ("title" in changes) e.title = changes.title || "(untitled)";
              if ("recurrence" in changes) e.recurrence = changes.recurrence;
              if ("start" in changes) {
                e.start = changes.start;
                e.end = changes.end;
                e.all_day = Boolean(changes.all_day);
              }
            }
          }
        }
        reply = {
          type: "batchSaved",
          results: msg.updates.map(({ eventId }, i) =>
            window.__saveFails && i === 0
              ? { eventId, ok: false, error: "Google said no." }
              : { eventId, ok: true, event: stubEvent(eventId) }),
        };
      } else if (msg.type === "updateEvent") {
        // Apply the same way the worker does: the patch carries only what
        // changed, so anything absent from it is left alone.
        const changes = msg.changes ?? {};
        const details = (stubDetails[msg.eventId] ??= { location: "", description: "" });
        if ("location" in changes) details.location = changes.location;
        if ("description" in changes) details.description = changes.description;
        for (const b of stubHistory) {
          for (const e of b.events) {
            if (e.id !== msg.eventId) continue;
            if ("title" in changes) e.title = changes.title || "(untitled)";
            if ("recurrence" in changes) e.recurrence = changes.recurrence;
            if ("start" in changes) {
              e.start = changes.start;
              e.end = changes.end;
              e.all_day = Boolean(changes.all_day);
            }
          }
        }
        reply = window.__saveFails
          ? { type: "eventSaved", ok: false, error: "Google said no." }
          : { type: "eventSaved", ok: true, event: stubEvent(msg.eventId) };
      } else if (msg.type === "restoreEvents") {
        const ids = new Set(msg.eventIds);
        for (const b of stubHistory) for (const e of b.events) if (ids.has(e.id)) e.removedAt = "";
        reply = { type: "restored", results: msg.eventIds.map((id) => ({ id, ok: true, title: id })) };
      } else {
        // Mirror the worker: hand back the ids Google assigned, and record the
        // batch into History *before* replying. The Done screen's Edit path
        // resolves an event through History, so getting this order wrong here
        // would make the preview lie about a path that works.
        const results = msg.events.map((e, i) => ({
          ok: true, title: e.title,
          id: connected ? "new" + ++newEventSeq : null,
          start: e.start, end: e.end, all_day: Boolean(e.all_day), recurrence: e.recurrence || "",
          htmlLink: "https://calendar.google.com/event?eid=demo" + i,
          ...(connected ? {} : { viaTemplate: true }) }));
        if (connected) {
          stubHistory.unshift({ id: "b" + Date.now(), at: Date.now(), calendarId: "primary", viaTemplate: false,
            events: results.map((r) => ({ id: r.id, title: r.title, start: r.start, end: r.end,
              all_day: r.all_day, recurrence: r.recurrence, htmlLink: r.htmlLink, removedAt: "" })) });
          msg.events.forEach((e, i) => {
            stubDetails[results[i].id] = { location: e.location ?? "", description: e.description ?? "" };
          });
        }
        reply = { type: "added", viaTemplate: !connected, results };
      }
      listeners.forEach((fn) => fn(reply));
    }, window.__delay ?? 250);
  },
  onMessage: { addListener: (fn) => listeners.push(fn) },
  onDisconnect: { addListener: () => {} },
};

globalThis.chrome = {
  runtime: {
    id: "jfkndlfkhhclcldfjobkachneihdjgpi",
    connect: () => port,
    openOptionsPage: () => location.assign('options-preview.html'),
    sendMessage: async (m) => {
      if (m.type === 'validateKey') {
        return m.apiKey.startsWith('sk-ant-')
          ? { ok: true }
          : { ok: false, error: 'That Anthropic API key was rejected. Check you copied the whole key.' };
      }
      // Hosted mode's three worker calls. Purchases are dated relative to now
      // so the list always reads as a plausible recent history.
      if (m.type === 'getBalance') {
        return { ok: true, balance: stored.hostedBalance, email: stored.hostedEmail };
      }
      if (m.type === 'getPurchases') {
        // ?purchases=fail is how the row's dash and the note behind it get
        // looked at, the same way ?feedback=fail reaches the feedback error.
        if (new URLSearchParams(location.search).get('purchases') === 'fail') {
          return { ok: false, error: "Couldn't load your purchases." };
        }
        if (window.__purchases) return { ok: true, purchases: window.__purchases };
        const day = 86400000;
        // Formatted strings, as /api/purchases sends them.
        return { ok: true, purchases: [
          { credits: '100', at: new Date(Date.now() - 6 * day).toISOString() },
          { credits: '500', at: new Date(Date.now() - 48 * day).toISOString() },
        ] };
      }
      // The referral pair. ?referral=fail reaches the Share screen's error
      // line; ?referred=1 is an account that has already used a code, which is
      // how the Credits screen looks with the disclosure withheld.
      if (m.type === 'getReferral') {
        const q = new URLSearchParams(location.search);
        if (q.get('referral') === 'fail') {
          return { ok: false, error: "Couldn't load your share link." };
        }
        const joined = Number(q.get('joined') ?? 2);
        return {
          ok: true,
          code: 'HK4PWZ92',
          joined,
          earned: String(joined * 2),
          reward: '2',
          canRedeem: q.get('referred') !== '1',
        };
      }
      if (m.type === 'getRedeemStatus') {
        return { ok: true, canRedeem: new URLSearchParams(location.search).get('referred') !== '1' };
      }
      if (m.type === 'redeemReferral') {
        console.log('[stub] redeem', m.code);
        if (m.code === 'BADCODE1') {
          return { ok: false, error: "That code doesn't match any account. Check it against the link." };
        }
        return { ok: true, credited: '2', balance: '12', balanceTenths: 120 };
      }
      if (m.type === 'deleteAccount') return { ok: true };
      // Nothing is actually posted from the harness; ?feedback=fail is how the
      // error line gets looked at.
      if (m.type === 'sendFeedback') {
        console.log('[stub] feedback', JSON.stringify(m));
        return new URLSearchParams(location.search).get('feedback') === 'fail'
          ? { ok: false, error: "Couldn't send that. Try again in a moment." }
          : { ok: true };
      }
      if (m.type === 'buyCredits') return { ok: true };
      if (m.type === 'getTargets') {
        if (!connected) return { connected: false, targets: [], defaultKey: "" };
        // Read back from "storage" the way listTargets does, so starring a
        // calendar actually round-trips here instead of snapping back.
        const live = demoAccounts.map((a) => a.sub);
        const d = stored.defaultTarget ?? {};
        const sub = live.includes(d.accountSub) ? d.accountSub : live[0];
        // Mirrors defaultTargetKey(): a default saved as the "primary" alias
        // has to be matched to that account's real primary calendar, or the
        // picker lists it a second time as an orphan.
        const cal = d.calendarId || "primary";
        const key = (t) => t.accountSub + "|" + t.calendarId;
        const hit = demoTargets.find((t) => key(t) === sub + "|" + cal)
          ?? (cal === "primary" ? demoTargets.find((t) => t.accountSub === sub && t.primary) : null);
        return {
          connected: true,
          targets: demoTargets,
          defaultKey: hit ? key(hit) : sub + "|" + cal,
        };
      }
      return undefined;
    },
    getManifest: () => ({ version: '${EXT_VERSION}' }),
  },
  // Only getUserSettings is stubbed — it is the whole of what the popup asks
  // chrome.action for. Unpinned by default so the Done screen's pin tip is
  // visible in the harness; ?pinned=1 is the other case.
  action: {
    getUserSettings: async () => ({
      isOnToolbar: new URLSearchParams(location.search).get('pinned') === '1',
    }),
  },
  identity: {
    getRedirectURL: () => "https://preview.chromiumapp.org/",
    launchWebAuthFlow: (_opts, cb) => {
      chrome.runtime.lastError = { message: "Preview harness — Google sign-in is stubbed out." };
      cb(null);
      delete chrome.runtime.lastError;
    },
  },
  storage: {
    local: {
      // Writes are kept, not swallowed. A stub whose set() is a no-op cannot
      // exercise anything that saves and then re-reads — first-run key entry,
      // preference changes — because the reload always sees the old value.
      get: async () => ({ ...stored,
        history: structuredClone(window.__history ?? stubHistory) }),
      // Fires onChanged like the real thing, so the popup's live re-render of
      // a connect finishing in the "worker" can be exercised here.
      set: async (patch) => {
        const changes = {};
        for (const k of Object.keys(patch)) changes[k] = { oldValue: stored[k], newValue: patch[k] };
        Object.assign(stored, patch);
        storageListeners.forEach((fn) => fn(changes, "local"));
      },
    },
    session: {
      get: async () => ({ ...sessionStored }),
      set: async (patch) => {
        const changes = {};
        for (const k of Object.keys(patch)) changes[k] = { oldValue: sessionStored[k], newValue: patch[k] };
        Object.assign(sessionStored, patch);
        storageListeners.forEach((fn) => fn(changes, "session"));
      },
      // Chrome takes a string or an array of them, and callers here use both.
      // Handling only the string form made an array remove a silent no-op,
      // which is exactly the kind of thing the harness exists to catch.
      remove: async (keys) => {
        const changes = {};
        for (const key of [].concat(keys)) {
          if (!(key in sessionStored)) continue;
          changes[key] = { oldValue: sessionStored[key] };
          delete sessionStored[key];
        }
        if (!Object.keys(changes).length) return;
        storageListeners.forEach((fn) => fn(changes, "session"));
      },
    },
    onChanged: { addListener: (fn) => storageListeners.push(fn) },
  },
  // Enough of chrome.tabs for the header's calendar shortcut. A real background
  // tab is the closest stand-in the harness can manage: window.open with no
  // focus grab, so the preview keeps behaving like a popup that survives the
  // click.
  tabs: {
    create: async ({ url, active = true }) => {
      const tab = window.open(url, "_blank", "noreferrer");
      if (tab && !active) window.focus();
      return { id: 1, url, active };
    },
  },
};
</script>
`;
}

/** A fat PDF, so the over-budget / page-trim path can be exercised for real. */
export async function makeSamplePdf(pages = 312) {
  const { PDFDocument } = await import("pdf-lib");
  const doc = await PDFDocument.create();
  for (let i = 0; i < pages; i++) {
    doc.addPage([300, 400]).drawText(`page ${i + 1}`, { x: 24, y: 340 });
  }
  return doc.save();
}
