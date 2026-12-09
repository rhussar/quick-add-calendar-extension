import { DEFAULT_CAP_USD } from "./cost.js";

// chrome.storage.local, deliberately not .sync — sync would replicate the API
// key to Google's servers, which is not where a user's Anthropic key belongs.

// The consent screen's current revision. Bumped when the privacy notice
// changes materially (v2: hosted mode routes content through quickaddcal.com),
// so everyone — including existing users — acknowledges the new text once.
export const CONSENT_VERSION = 2;

// The store-review ask, counted in uses rather than days installed: someone who
// has put three batches of events on their calendar has had the product work
// for them three times, and that is the only honest moment to ask for a
// review. A use is one press of "Add to Calendar" — a paste of ten events is
// one experience, not ten.
export const RATE_FIRST_ADD = 3;
// Dismissing with the × means "not now", so the ask comes back once, five uses
// later. "Already did" and taking the link retire it for good.
export const RATE_SNOOZE_ADDS = 5;

export const DEFAULTS = {
  // "hosted" runs extractions through quickaddcal.com on the built-in credits;
  // "byok" is the original direct-to-Anthropic path with the user's own key.
  // "" means "not decided yet" — resolved at read time by migrateSettings:
  // an existing key holder stays byok, everyone else defaults to hosted.
  mode: "",
  hostedToken: "",
  hostedEmail: "",
  hostedBalance: null,
  apiKey: "",
  capUSD: DEFAULT_CAP_USD,
  // Where events land: one connected Google account (by its stable `sub` id)
  // and a calendar on it. accountSub "" means "the first account connected" —
  // both the fresh-install state and what a pre-multi-account calendarId
  // migrates to. The review screen can override this per batch.
  defaultTarget: { accountSub: "", calendarId: "primary" },
  // Not exposed in the UI — a power knob that made Options longer without
  // earning its place. Change the default here if extractions need more depth.
  effort: "medium",
  spendDate: "",
  spendTotal: 0,
  // Lifetime running total, never reset. Shown beside today's in the popup's
  // settings screen so the cost of the thing is never a mystery.
  spendAllTime: 0,
  // Whether this install has ever copied its referral link. The Share row at
  // the foot of the credits run is a coloured invitation until it has been
  // acted on, and a plain row afterwards — an invitation that keeps shouting
  // after you have answered it is just noise on a screen you open often.
  //
  // Keyed on copying rather than on opening the Share screen: looking at it is
  // curiosity, copying the link is the answer to the question it asked.
  hasShared: false,
  // The last thank-you gift the popup announced, by campaign name (see
  // /api/me's `gift`). A gift whose campaign differs gets one tip, then this
  // records it so the next open stays quiet.
  giftSeen: "",
  // ISO timestamp of the first-run data-use acknowledgement. Chrome Web Store
  // policy requires an explicit user action, so absence means "not yet asked".
  consentedAt: "",
  // Which revision of the notice was acknowledged. 0 predates versioning, so
  // a consentedAt with version 0 re-asks once with the current text.
  consentVersion: 0,
  // Display preferences. Applied to <html> as data attributes — see applyPrefs.
  textSize: "small", // "small" | "large"
  theme: "light", // "light" | "dark"
  // Events this extension has added, so they can be removed again from
  // Settings → History. Shape and helpers live in history.js.
  history: [],
  // How many times the user has reached the input screen, ever — sessions that
  // got into the app, not popup windows that opened. Its only reader is the
  // one-time tip about the header's calendar icon, but it keeps counting past
  // that: a plain lifetime total is easier to reason about than a counter that
  // stops, and cheaper than a flag per thing worth timing.
  opens: 0,
  // Uses that landed: presses of "Add to Calendar" that put at least one event
  // on a calendar, ever. Counted by the worker, which is the only party that
  // knows an add succeeded when the popup has already been closed. History
  // can't stand in for it — that record is capped at 50 batches and removals
  // rewrite it, where this only ever goes up.
  adds: 0,
  // The `adds` total at which the store-review ask is next due, and the flag
  // that retires it for good. See RATE_FIRST_ADD.
  rateNextAdd: RATE_FIRST_ADD,
  rateDone: false,
};

/**
 * Push the display preferences onto the document so the stylesheet can react.
 * Called on load by both the popup and the options page, and again whenever
 * a preference changes.
 */
export function applyPrefs({ textSize, theme }) {
  const root = document.documentElement;
  root.dataset.size = textSize === "large" ? "large" : "small";
  root.dataset.theme = theme === "dark" ? "dark" : "light";
}

/**
 * Lift a pre-multi-account `calendarId` into `defaultTarget`. Read-time only
 * and idempotent, so nothing needs a one-shot upgrade step; the legacy key is
 * left in storage and simply stops being consulted.
 */
export function migrateSettings(stored) {
  const { calendarId, ...rest } = stored;
  if (!rest.defaultTarget && calendarId) {
    rest.defaultTarget = { accountSub: "", calendarId };
  }
  // Events go to the primary calendar now — there is no longer any way to
  // nominate a different one as the default, so a calendar picked back when
  // there was one is dropped. Which *account* it named still stands; only the
  // calendar moves.
  if (rest.defaultTarget && rest.defaultTarget.calendarId !== "primary") {
    rest.defaultTarget = { ...rest.defaultTarget, calendarId: "primary" };
  }
  // Credits are the only engine the product offers, so mode is pinned here
  // rather than read out of storage — including for an install that was on its
  // own key before. The key stays in storage, and the popup's setup screen, key
  // field and spend cap are still in the markup, unreachable.
  //
  // The worker's half is gone (2026-09-17): its own-key extraction branch and
  // key check were the only users of the Anthropic SDK — 142 KB parsed on every
  // service-worker start, for a path this line makes unreachable and the
  // manifest's connect-src (no api.anthropic.com) would block anyway. The
  // extraction core it called, extract.js and cost.js, is still here and still
  // tested. Bringing own-key back now means a client in the worker again (the
  // SDK, or a fetch to /v1/messages), api.anthropic.com back in the manifest's
  // host_permissions, the "Runs on" row in popup.html, and this line.
  rest.mode = "hosted";
  return rest;
}

// Not the first open — a first-timer has a product to work out and doesn't
// need a second thing to read. By the fourth, the basics have landed and
// there's room for an aside.
export const CAL_TIP_ON_OPEN = 4;

/**
 * Whether this open is the one that earns the calendar tip. Equality, not a
 * threshold: the tip appears on exactly one open and never again, which is what
 * makes it a tip rather than a banner. Pure, so the timing is pinned by tests
 * instead of by reading the popup's boot order.
 */
export function isCalTipOpen(opens) {
  return opens === CAL_TIP_ON_OPEN;
}

/**
 * Whether this install has earned the store-review ask. A threshold, where the
 * calendar tip uses equality: that tip is drawn the instant its screen opens,
 * but this one waits out the confetti and can be missed when the popup is shut
 * first. A missed ask should carry to the next use rather than be spent.
 */
export function isRatingDue({ adds, rateNextAdd, rateDone }) {
  return !rateDone && adds >= (rateNextAdd || RATE_FIRST_ADD);
}

/** Where the × puts the next ask. */
export function snoozedUntil(adds) {
  return adds + RATE_SNOOZE_ADDS;
}

/** Whether the current revision of the data-use notice has been acknowledged. */
export function hasConsented({ consentedAt, consentVersion }) {
  return Boolean(consentedAt) && consentVersion >= CONSENT_VERSION;
}

export async function loadSettings() {
  const stored = await chrome.storage.local.get([...Object.keys(DEFAULTS), "calendarId"]);
  return { ...DEFAULTS, ...migrateSettings(stored) };
}

export async function saveSettings(partial) {
  await chrome.storage.local.set(partial);
}

const today = () => new Date().toISOString().slice(0, 10);

/** Add to the running total, rolling it over at midnight. */
export async function recordSpend(amount) {
  const { spendDate, spendTotal, spendAllTime } = await loadSettings();
  const date = today();
  const total = (spendDate === date ? spendTotal : 0) + amount;
  await saveSettings({ spendDate: date, spendTotal: total, spendAllTime: spendAllTime + amount });
  return total;
}

export async function todaysSpend() {
  const { spendDate, spendTotal } = await loadSettings();
  return spendDate === today() ? spendTotal : 0;
}

/** Both meters at once — what the popup's settings screen shows. */
export async function spendTotals() {
  const { spendDate, spendTotal, spendAllTime } = await loadSettings();
  return { today: spendDate === today() ? spendTotal : 0, allTime: spendAllTime };
}

/* ---- the store-review ask -------------------------------------------- */

/**
 * Count one use that landed. Called by the worker rather than the popup,
 * beside the History record and for the same reason: the popup may already be
 * gone by the time the last event is written, and a use that isn't counted is
 * an ask that never comes.
 */
export async function countAdd() {
  const { adds } = await loadSettings();
  await saveSettings({ adds: adds + 1 });
}

/** The ×: not now. One more ask, RATE_SNOOZE_ADDS uses from here. */
export async function snoozeRating() {
  const { adds } = await loadSettings();
  await saveSettings({ rateNextAdd: snoozedUntil(adds) });
}

/** Answered — by writing a review or by having written one. Never ask again. */
export async function retireRating() {
  await saveSettings({ rateDone: true });
}
