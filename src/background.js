import { insertEvent, deleteEvent, restoreEvent, getEvent, updateEvent, templateUrl, cachedCalendars, listCalendars } from "./calendar.js";
import { accounts as googleAccounts, resolveTarget, defaultTargetKey, ReconnectRequiredError, connectAccount, updateAccount, asOwnPopup } from "./google-auth.js";
import {
  loadSettings,
  saveSettings,
  countAdd,
  isRatingDue,
  snoozeRating,
  retireRating,
} from "./settings.js";
import {
  extractHosted,
  renewSession,
  getBalance,
  checkoutUrl,
  purchases,
  deleteAccount,
  sendFeedback,
  referralInfo,
  redeemStatus,
  redeemReferral,
  InsufficientCreditsError,
} from "./hosted.js";
import { loadHistory, recordBatch, flagRemoved, flagRestored, flagEdited, pendingEvents, findEvent } from "./history.js";
import { redact } from "./redact.js";
// Inlined by the bundler as a data URL — see the loader in build.mjs for why
// the card can neither fetch this file nor link to it.
import REVIEW_LOGO from "../public/icons/icon128.png";

// The service worker owns every network call. A popup is destroyed the instant
// it loses focus, which would abort an in-flight request mid-extraction; the
// worker survives that. The popup's open port also resets the worker's 30s idle
// timer, which matters when a large PDF takes a while to come back.

/**
 * Stash results so a popup that got dismissed mid-flight can pick them back up
 * instead of the user paying for the same extraction twice.
 */
async function stash(state) {
  await chrome.storage.session.set({ lastResult: { ...state, at: Date.now() } });
}

/**
 * Posting to a port whose popup has closed throws. That's the normal end of a
 * request here — the popup is meant to be dismissable — so it can't be allowed
 * to blow up the handler and skip the stash or the spend record.
 */
function post(port, message) {
  try {
    port.postMessage(message);
  } catch {
    // Popup went away. The result is stashed; there's nowhere to deliver it.
  }
}

// Chrome shuts an idle service worker down after 30 seconds, and an in-flight
// fetch does not count as activity — only extension events and API calls reset
// that timer. A large PDF goes up whole, twice (once to count tokens, once to
// extract), which is minutes of silence: long enough for Chrome to kill the
// worker mid-request and take the answer with it. That is what "lost contact
// with the background process" was. Touching an extension API on a timer keeps
// the worker resident, and the same tick doubles as a progress line so a two
// minute wait reads as progress rather than a hang.
const KEEPALIVE_MS = 20_000;

function startKeepalive(port, initialLabel) {
  const startedAt = Date.now();
  let label = initialLabel;
  // A stage can be a plain string or { id, message }. The "reading" stage is
  // the one the popup dresses up with rotating phrases; it gets a flag and the
  // start time so the popup can keep its own clock between our 20s ticks.
  let stageId = null;

  const status = (message) => ({
    type: "status",
    message,
    rotate: stageId === "reading",
    startedAt,
  });

  // The same residency that keeps a request alive is what a pending update has
  // to wait for — see the update section below. Reloading now would throw away
  // work the user has already paid for.
  let stopped = false;
  noteBusy();

  const tick = setInterval(() => {
    // Any extension API call resets the idle timer. Callback form deliberately:
    // it can't leave a floating rejection behind inside an interval.
    chrome.runtime.getPlatformInfo(() => void chrome.runtime.lastError);
    const seconds = Math.round((Date.now() - startedAt) / 1000);
    post(port, status(`${label} (${seconds}s)`));
  }, KEEPALIVE_MS);

  post(port, status(label));

  return {
    stage(next) {
      stageId = typeof next === "object" ? next.id : null;
      label = typeof next === "object" ? next.message : next;
      post(port, status(label));
    },
    stop() {
      // Idempotent: a handler that stops in a `finally` and again on its way
      // out must not decrement the busy count twice.
      if (stopped) return;
      stopped = true;
      clearInterval(tick);
      noteIdle();
    },
  };
}

/**
 * Hosted mode: one round trip to the backend, which measures the input, prices
 * it, charges, and calls the model with the owner's key. No client-side
 * preflight — the server owns pricing, and it alone decides what a request
 * costs. Anything dearer than the silent threshold comes back as a quote for
 * the user to accept, and the retry carries the figure they agreed to.
 */
async function handleExtractHosted(port, msg) {
  const alive = startKeepalive(port, "Sending it over…");
  try {
    const result = await extractHosted({
      inputs: msg.inputs,
      pageCount: msg.pageCount,
      acceptTenths: msg.acceptTenths ?? null,
      onProgress: (stage) => alive.stage(stage),
    });
    const payload = {
      type: "extracted",
      events: result.events,
      charged: result.charged,
      balance: result.balance,
    };
    await stash(payload);
    post(port, payload);
  } catch (err) {
    if (err?.quote) {
      post(port, {
        type: "creditQuote",
        price: err.price,
        priceTenths: err.priceTenths,
        balance: err.balance,
        inputTokens: err.inputTokens,
      });
      return;
    }
    if (err instanceof InsufficientCreditsError) {
      post(port, { type: "outOfCredits", price: err.price, balance: err.balance });
      return;
    }
    post(port, {
      type: "error",
      message: describeError(err),
      needsSignIn: Boolean(err?.needsSignIn),
    });
  } finally {
    alive.stop();
  }
}

async function handleAddEvents(port, msg) {
  const [accountList, { defaultTarget }] = await Promise.all([googleAccounts(), loadSettings()]);
  // The review screen may have picked a different (account, calendar) pair for
  // this batch; otherwise the saved default decides. No target at all means no
  // account is connected, and events go out as prefilled Calendar pages.
  const target = resolveTarget(accountList, defaultTarget, msg.target);
  const results = [];
  // Minted here rather than at recordBatch below, because every event goes out
  // carrying it: the batch is identifiable on the calendar itself, not only in
  // the History row that names it.
  const batchId = crypto.randomUUID();
  // A long agenda is a long sequence of round trips to Google; same worker
  // timeout applies.
  const alive = startKeepalive(port, `Adding ${msg.events.length} event${msg.events.length === 1 ? "" : "s"}…`);

  for (const event of msg.events) {
    try {
      if (target) {
        results.push({
          ok: true,
          ...(await insertEvent(target.accountSub, event, target.calendarId, batchId)),
        });
      } else {
        // No Google account connected yet: hand the user a prefilled Calendar
        // page instead of failing. One click to save, zero setup required.
        const url = templateUrl(event);
        await chrome.tabs.create({ url, active: results.length === 0 });
        results.push({
          ok: true,
          title: event.title,
          htmlLink: url,
          viaTemplate: true,
          start: event.start,
          end: event.end,
          all_day: Boolean(event.all_day),
          recurrence: event.recurrence || "",
        });
      }
    } catch (err) {
      results.push({ ok: false, title: event.title, error: describeError(err) });
    }
  }

  // Remember what went on the calendar so History can take it off again.
  // Recorded before delivering, like the stash: if the popup is already gone
  // this is the only place the new event ids survive.
  const added = results.filter((r) => r.ok);
  if (added.length) {
    await recordBatch({
      id: batchId,
      at: Date.now(),
      calendarId: target?.calendarId ?? "primary",
      accountSub: target?.accountSub ?? "",
      viaTemplate: !target,
      events: added.map((r) => ({
        id: r.viaTemplate ? null : r.id,
        title: r.title,
        start: r.start ?? null,
        end: r.end ?? null,
        all_day: Boolean(r.all_day),
        recurrence: r.recurrence ?? "",
        htmlLink: r.htmlLink,
        removedAt: "",
      })),
    });
    // One press of the button that worked is one use, whatever it carried.
    // Here rather than in the popup, for the same reason as the record above:
    // this is the last point that is guaranteed to run.
    await countAdd();
    // And, if this use earned it, the store-review ask — put on the page the
    // user is looking at, not inside the popup. See offerReviewAsk.
    await offerReviewAsk();
  }

  post(port, { type: "added", results, viaTemplate: !target });
  await chrome.storage.session.remove("lastResult");
  // Last, not first: stop() is what releases a held update, and a reload
  // between the insert and recordBatch would strand events on the calendar
  // with no History row to undo them by.
  alive.stop();
}

const NOT_CONNECTED = "This event was added by a Google account that's no longer connected.";

/**
 * The account a History record should be acted on with. Records from before
 * multi-account support carry no accountSub — those follow today's default
 * account. A record whose account has since been disconnected gets null, not a
 * silent fallback: deleting "the same" event id in a different account can
 * only 404 or, worse, touch the wrong thing.
 */
function routeAccount(recordSub, accountList, fallback) {
  const sub = recordSub || fallback?.accountSub || "";
  return sub && accountList.some((a) => a.sub === sub) ? sub : null;
}

/**
 * Undo: delete events by Google id, in the calendar each was written to.
 * Sequential like the adds — Google's per-user quota is generous but bursty
 * parallel deletes are what trip it. Successes are flagged in History even if
 * the popup has gone away, so the list is truthful next time it opens.
 */
async function handleUndoEvents(port, msg) {
  const wanted = new Set(msg.eventIds ?? []);
  const targets = pendingEvents(await loadHistory()).filter((e) => wanted.has(e.id));
  const [accountList, { defaultTarget }] = await Promise.all([googleAccounts(), loadSettings()]);
  const fallback = resolveTarget(accountList, defaultTarget);
  const alive = startKeepalive(port, `Removing ${targets.length} event${targets.length === 1 ? "" : "s"}…`);
  const results = [];

  for (const target of targets) {
    const sub = routeAccount(target.accountSub, accountList, fallback);
    if (!sub) {
      results.push({ id: target.id, ok: false, title: target.title, error: NOT_CONNECTED });
      continue;
    }
    try {
      await deleteEvent(sub, target.calendarId, target.id);
      results.push({ id: target.id, ok: true, title: target.title });
    } catch (err) {
      results.push({ id: target.id, ok: false, title: target.title, error: describeError(err) });
    }
  }

  await flagRemoved(results.filter((r) => r.ok).map((r) => r.id));
  post(port, { type: "undone", results });
  alive.stop();
}

/**
 * Undo an undo: put a just-removed event back. Un-cancelling in place is the
 * happy path — same id, nothing lost. If Google has already purged it the
 * record still carries enough to re-insert a bare copy (title, times), which
 * gets a fresh id that History adopts.
 */
async function handleRestoreEvents(port, msg) {
  const history = await loadHistory();
  const targets = (msg.eventIds ?? []).map((id) => findEvent(history, id)).filter(Boolean);
  const [accountList, { defaultTarget }] = await Promise.all([googleAccounts(), loadSettings()]);
  const fallback = resolveTarget(accountList, defaultTarget);
  const alive = startKeepalive(port, `Restoring ${targets.length} event${targets.length === 1 ? "" : "s"}…`);
  const results = [];

  for (const target of targets) {
    const sub = routeAccount(target.accountSub, accountList, fallback);
    if (!sub) {
      results.push({ id: target.id, ok: false, title: target.title, error: NOT_CONNECTED });
      continue;
    }
    try {
      const back = await restoreEvent(sub, target.calendarId, target.id);
      if (back) {
        results.push({ id: target.id, ok: true, title: target.title, htmlLink: back.htmlLink });
      } else {
        const created = await insertEvent(
          sub,
          {
            title: target.title,
            start: target.start,
            end: target.end,
            all_day: target.all_day,
            recurrence: target.recurrence || "",
          },
          target.calendarId,
          // The replacement stands in for the original, so it carries the same
          // batch — findEvent hands it over with the record.
          target.batchId
        );
        results.push({ id: target.id, ok: true, title: target.title, newId: created.id, htmlLink: created.htmlLink });
      }
    } catch (err) {
      results.push({ id: target.id, ok: false, title: target.title, error: describeError(err) });
    }
  }

  await flagRestored(results.filter((r) => r.ok));
  post(port, { type: "restored", results });
  alive.stop();
}

/**
 * Resolve a History record to the account that can act on it. The three ways
 * this fails — no record, no account, event gone — are the same for reading an
 * event and for writing one, so both handlers ask here first. Anything it
 * throws is caught by the caller: a handler that returns without posting
 * leaves the popup waiting on a reply that will never arrive.
 */
async function resolveForEdit(eventId) {
  const target = findEvent(await loadHistory(), eventId);
  if (!target) return { error: "That event is no longer in this extension's history." };
  const [accountList, { defaultTarget }] = await Promise.all([googleAccounts(), loadSettings()]);
  const sub = routeAccount(target.accountSub, accountList, resolveTarget(accountList, defaultTarget));
  if (!sub) return { error: NOT_CONNECTED };
  return { sub, target };
}

/** A 404/410 on an edit means someone deleted it in Google Calendar meanwhile. */
const GONE = "That event isn't on the calendar any more — it was deleted somewhere else.";

/**
 * Fill the edit card. Read from Google rather than from the record: History
 * never stored the location or the notes, and the event may have been changed
 * in Google Calendar since it was written.
 */
async function handleEditEvent(port, msg) {
  try {
    const { sub, target, error } = await resolveForEdit(msg.eventId);
    if (error) return post(port, { type: "editReady", ok: false, error });
    const event = await getEvent(sub, target.calendarId, target.id);
    if (event.cancelled) return post(port, { type: "editReady", ok: false, error: GONE });
    post(port, { type: "editReady", ok: true, event, calendarId: target.calendarId });
  } catch (err) {
    const gone = err?.status === 404 || err?.status === 410;
    post(port, { type: "editReady", ok: false, error: gone ? GONE : describeError(err) });
  }
}

/**
 * Fill the whole-batch editor: every event the Done screen just listed, read
 * back from Google the same way a single edit is. Events that can't be read
 * (deleted meanwhile, account gone) are reported by title rather than sinking
 * the batch — the others are still worth editing.
 */
async function handleEditBatch(port, msg) {
  const events = [];
  const failed = [];
  const alive = startKeepalive(port, `Opening ${msg.eventIds.length} event${msg.eventIds.length === 1 ? "" : "s"}…`);
  for (const eventId of msg.eventIds) {
    try {
      const { sub, target, error } = await resolveForEdit(eventId);
      if (error) {
        failed.push({ eventId, error });
        continue;
      }
      const event = await getEvent(sub, target.calendarId, target.id);
      if (event.cancelled) failed.push({ eventId, error: GONE });
      else events.push(event);
    } catch (err) {
      failed.push({ eventId, error: describeError(err) });
    }
  }
  alive.stop();
  if (!events.length) {
    return post(port, { type: "editBatchReady", ok: false, error: failed[0]?.error ?? GONE });
  }
  post(port, { type: "editBatchReady", ok: true, events, failed });
}

/**
 * Apply the whole-batch editor's edits: one PATCH per event that changed,
 * each reported on its own — a batch where one event was deleted meanwhile
 * shouldn't take the other saves down with it.
 */
async function handleUpdateBatch(port, msg) {
  const results = [];
  const alive = startKeepalive(port, `Updating ${msg.updates.length} event${msg.updates.length === 1 ? "" : "s"}…`);
  for (const { eventId, changes } of msg.updates) {
    try {
      const { sub, target, error } = await resolveForEdit(eventId);
      if (error) {
        results.push({ eventId, ok: false, error });
        continue;
      }
      const saved = await updateEvent(sub, target.calendarId, target.id, changes ?? {});
      await flagEdited(target.id, saved);
      results.push({ eventId, ok: true, event: saved });
    } catch (err) {
      const gone = err?.status === 404 || err?.status === 410;
      results.push({ eventId, ok: false, error: gone ? GONE : describeError(err) });
    }
  }
  alive.stop();
  post(port, { type: "batchSaved", results });
}

/**
 * Apply an edit. `msg.changes` is the difference the popup measured against
 * what it was handed, so untouched fields are never sent and can't be cleared
 * by a record that never knew them.
 */
async function handleUpdateEvent(port, msg) {
  try {
    const { sub, target, error } = await resolveForEdit(msg.eventId);
    if (error) return post(port, { type: "eventSaved", ok: false, error });
    const saved = await updateEvent(sub, target.calendarId, target.id, msg.changes ?? {});
    // Keep the record in step, or History goes on listing the old title.
    await flagEdited(target.id, saved);
    post(port, { type: "eventSaved", ok: true, event: saved });
  } catch (err) {
    const gone = err?.status === 404 || err?.status === 410;
    post(port, { type: "eventSaved", ok: false, error: gone ? GONE : describeError(err) });
  }
}

function describeError(err) {
  const message = redact(err?.message ?? String(err));
  // Every failure the user is shown passes through here, so this is the one
  // place that can put the real thing — class, message, stack — in front of
  // whoever is debugging it. The friendly sentences below are deliberately
  // lossy: "Couldn't reach the network" is true of a dozen different faults,
  // and without this there is no way to tell them apart after the fact. Goes to
  // the service worker console only, and redacted, because an API error body
  // can echo a key straight back.
  console.error("[quick-add-calendar]", err?.name ?? "Error", redact(err?.stack ?? String(err)));
  // Above both branches below on purpose: a withheld permission arrives wearing
  // either hat — a flagged Google 403 from a live call, or a ReconnectRequired
  // from the refresh — and it is the same fact with the same fix either way.
  // Lower down it would read as an expired sign-in, which is the one thing it
  // isn't: the token is alive, it simply isn't allowed.
  if (err?.scopeDenied) {
    return "Google didn't grant calendar permission — reconnect the account in Settings and leave every permission ticked.";
  }
  if (err instanceof ReconnectRequiredError) {
    return "Your Google account needs a fresh sign-in — reconnect it in Settings.";
  }
  if (err?.google) {
    // Calendar API failures, flagged at the fetch, so a Google 401 is told apart
    // from any other 401 and gets the one fix that applies to it.
    if (err.status === 401) return "Google sign-in expired — reconnect the account in Settings.";
    if (err.status === 403 && /rate ?limit|quota|usage/i.test(message)) {
      return "Google Calendar is rate-limiting requests. Wait a moment and try again.";
    }
    if (err.status === 403) return "Google said no — that account may not have access to the chosen calendar.";
    if (err.status === 404) return "That calendar wasn't found. Pick a different one in Settings.";
    return message;
  }
  if (/Failed to fetch|NetworkError/i.test(message)) {
    return "Couldn't reach the network. Check your connection and try again.";
  }
  return message;
}

/* ------------------------------------------------------- store review ask -- */

// The published listing's reviews tab. The unpacked dev build has an id of its
// own, so this is the store's id spelled out rather than built from
// chrome.runtime.id — pointing a user at the dev id is a 404 with nothing to
// say why.
const REVIEW_URL =
  "https://chromewebstore.google.com/detail/quick-add-calendar/dlbhijiimnofokdgdeikpenhmphnfgpn/reviews";

/**
 * Offer the ask, on the add that earned it. The card goes onto the page right
 * away — while the popup is still open, which is when the activeTab grant it
 * rides on is beyond doubt — and the card itself waits for the page to get
 * focus back before showing anything. An extension popup holds focus while it
 * is up, so "the page has focus again" is the popup closing, which is the
 * moment there is room for a card in the middle of the screen.
 *
 * Decided here rather than in the popup because the popup is gone by the time
 * any of it is seen.
 */
async function offerReviewAsk() {
  const settings = await loadSettings();
  // Three uses in, and once more if the first was waved away — the whole of
  // how often this is allowed to appear lives in isRatingDue.
  if (!isRatingDue(settings)) return;
  // A page that can't take it — chrome://, the Web Store, a PDF, a fresh tab —
  // leaves the ask owed, and the next popup close tries again. See retry below.
  if (!(await injectReviewAsk(settings.theme))) {
    await chrome.storage.session.set({ rateArmed: true });
  }
}

/**
 * The second chance. An ask that had nowhere to go when it was earned tries
 * again every time the popup closes, because by then the user may well be
 * looking at an ordinary page.
 */
async function retryReviewAsk() {
  const { rateArmed } = await chrome.storage.session.get("rateArmed");
  if (!rateArmed) return;
  const { theme } = await loadSettings();
  if (await injectReviewAsk(theme)) await chrome.storage.session.remove("rateArmed");
}

/**
 * Put the card on the page the user is looking at. Answers whether it landed.
 *
 * Injection rides on activeTab — the grant made by opening the popup in the
 * first place — so no host permission is asked for and nothing is put on any
 * page the user was not just on.
 */
async function injectReviewAsk(theme) {
  try {
    const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    if (!tab?.id) return false;
    // A url is readable only where there is permission to read it, which is
    // the same grant the injection needs — so a missing url is not a no, and
    // the call below is the real test. A url that *is* readable and isn't a
    // web page saves an attempt that could only throw.
    if (tab.url && !/^https?:/.test(tab.url)) return false;
    await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: paintReviewAsk,
      args: [theme === "dark", REVIEW_LOGO],
    });
    return true;
  } catch (err) {
    // The popup that asked for this closed a moment ago, so there is nobody to
    // tell. Logged rather than swallowed: an ask that never appears is exactly
    // the kind of silence that looks like nothing was ever built.
    console.warn("[quick-add-calendar] review ask not shown:", err?.message ?? err);
    return false;
  }
}

/**
 * Runs in the page, not in here. Serialized by Chrome and evaluated in the
 * isolated world, so it can reach chrome.runtime but nothing in this file —
 * every value it needs arrives through `args`, and nothing it declares may
 * refer to module scope.
 *
 * The card lives in a closed shadow root: a page's own stylesheet can't reach
 * into one, which is the only way a card built here looks the same on a plain
 * article and on an app that has restyled every element on the page.
 */
function paintReviewAsk(dark, logo) {
  const HOST_ID = "quick-add-calendar-review-ask";
  if (document.getElementById(HOST_ID)) return;

  const palette = dark
    ? { bg: "#16181d", fg: "#e5e7eb", muted: "#b4bac4", line: "#2e323b", accent: "#3b82f6", accentFg: "#0b1220" }
    : { bg: "#ffffff", fg: "#111827", muted: "#4b5563", line: "#e5e7eb", accent: "#2563eb", accentFg: "#ffffff" };

  const host = document.createElement("div");
  host.id = HOST_ID;
  // `all: initial` first, so a page that styles div { } can't reach this
  // element; the layer's own rules follow and win by being later in the same
  // block. The z-index is the maximum a page can hold, because some pages
  // hold it.
  host.style.cssText =
    "all: initial; position: fixed; inset: 0; z-index: 2147483647; contain: layout style;";
  const root = host.attachShadow({ mode: "closed" });

  root.innerHTML = `
    <style>
      :host { all: initial; }
      * { box-sizing: border-box; margin: 0; font-family: system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; }
      .dim {
        position: fixed; inset: 0; display: flex; align-items: center; justify-content: center;
        padding: 24px; background: rgba(17, 24, 39, 0.45);
        animation: fade 140ms ease-out;
      }
      .card {
        position: relative; width: 100%; max-width: 400px;
        display: flex; flex-direction: column; align-items: center; gap: 14px;
        padding: 26px 26px 22px; border-radius: 16px; text-align: center;
        background: ${palette.bg}; color: ${palette.fg};
        box-shadow: 0 18px 50px rgba(0, 0, 0, 0.3);
        animation: rise 160ms cubic-bezier(0.2, 0.8, 0.3, 1);
      }
      /* The extension's own icon, at the size a 128px source can carry. It is
         drawn on white, so on a dark card it gets the white back — a navy
         outline on a near-black card is a smudge. The star fallback keeps the
         accent chip it was always in. */
      .mark { display: flex; width: 52px; height: 52px; }
      .mark img { display: block; width: 100%; height: 100%; }
      .mark.logo-tile { padding: 6px; border-radius: 14px; background: #ffffff; }
      .mark.star {
        width: 40px; height: 40px; padding: 8px; border-radius: 999px;
        background: ${palette.accent}; color: ${palette.accentFg};
      }
      h2 { font-size: 20px; font-weight: 650; line-height: 1.25; }
      p { font-size: 14px; line-height: 1.5; color: ${palette.muted}; }
      .row { display: flex; gap: 10px; width: 100%; margin-top: 4px; }
      button { font: inherit; font-size: 14px; font-weight: 550; cursor: pointer; border-radius: 10px; }
      .answer { padding: 11px 16px; border: 1px solid transparent; }
      .ghost { background: transparent; color: ${palette.fg}; border-color: ${palette.line}; }
      .primary { flex: 1; background: ${palette.accent}; color: ${palette.accentFg}; }
      .x {
        position: absolute; top: 10px; right: 12px; padding: 4px 6px;
        border: 0; background: none; color: ${palette.muted}; font-size: 17px; line-height: 1;
      }
      .x:hover { color: ${palette.fg}; }
      button:focus-visible { outline: 2px solid ${palette.accent}; outline-offset: 2px; }
      @keyframes fade { from { opacity: 0 } }
      @keyframes rise { from { opacity: 0; transform: translateY(8px) scale(0.97) } }
      @media (prefers-reduced-motion: reduce) { .dim, .card { animation: none } }
    </style>
    <div class="dim">
      <div class="card" role="dialog" aria-modal="true" aria-label="Enjoying Quick Add Calendar?">
        <button class="x" type="button" title="Not now" aria-label="Not now">&#10005;</button>
        ${
          logo
            ? `<span class="mark${dark ? " logo-tile" : ""}"><img src="${logo}" alt="" /></span>`
            : `<span class="mark star">
                 <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                   <path d="M12 3.5l2.6 5.3 5.9.9-4.25 4.14 1 5.86L12 16.95 6.75 19.7l1-5.86L3.5 9.7l5.9-.9z" />
                 </svg>
               </span>`
        }
        <h2>Enjoying Quick Add?</h2>
        <p>A review on the Chrome Web Store takes a minute, and it&rsquo;s how other people find it.</p>
        <div class="row">
          <button class="answer ghost" type="button" data-answer="did">Already did</button>
          <button class="answer primary" type="button" data-answer="go">Write a review</button>
        </div>
      </div>
    </div>
  `;

  // Captured, so a page that swallows keydown on its way up can't take Escape
  // away from a card covering it. Ignored until the card is actually up: the
  // page is still the user's to type on while this waits for focus.
  const onKey = (e) => {
    if (e.key === "Escape" && shown) answer("later");
  };

  function answer(which) {
    document.removeEventListener("keydown", onKey, true);
    host.remove();
    // The page may have been torn down, or the extension reloaded, between the
    // card going up and a button being pressed. Either way the answer is worth
    // no error on somebody else's site.
    try {
      chrome.runtime.sendMessage({ type: "rateAnswer", answer: which });
    } catch {}
  }

  root.querySelector(".x").addEventListener("click", () => answer("later"));
  // The dim, but only the dim: a click that lands on the card is not a click
  // on what is behind it.
  root.querySelector(".dim").addEventListener("click", (e) => {
    if (e.target === root.querySelector(".dim")) answer("later");
  });
  for (const b of root.querySelectorAll(".answer")) {
    b.addEventListener("click", () => answer(b.dataset.answer));
  }
  // Built now, shown when the page has focus again. An extension popup holds
  // focus for as long as it is open, so this is how a card injected during the
  // add waits for the popup to close without the worker having to guess when
  // that happened. A page that already has focus — the popup was closed before
  // the events finished landing — shows it on the next frame instead.
  host.style.display = "none";
  let shown = false;
  const reveal = () => {
    if (shown) return;
    shown = true;
    host.style.display = "block";
    root.querySelector(".x").focus();
  };

  document.documentElement.append(host);
  document.addEventListener("keydown", onKey, true);
  if (document.hasFocus()) requestAnimationFrame(reveal);
  else window.addEventListener("focus", reveal, { once: true });
}

/* -------------------------------------------------------------- install -- */

/**
 * First install opens the welcome page: where Chrome put the extension, and how
 * to pin it. Chrome drops a new extension into the puzzle-piece menu rather
 * than onto the toolbar, and an icon nobody can find is an install that never
 * gets used — of the installs that never signed in, not finding it is the
 * leak nothing else in the extension could see. The page watches for the pin
 * and hands straight over to the popup once it lands; see welcome.html.
 *
 * This replaced opening Google Calendar, which showed where events would go
 * but not where the thing that puts them there had gone.
 *
 * Only on a true install. onInstalled also fires for every update, and store
 * updates roll out silently to every installed user within hours of approval —
 * reacting to those would open an unasked-for tab on every machine running
 * this, which is the difference between a welcome and a hijack.
 */
chrome.runtime.onInstalled.addListener(({ reason }) => {
  if (reason !== "install") return;
  // The unpacked build is named "… (Dev)" by build.mjs, and loading or
  // reloading it counts as an install — without this, every reload during
  // development opens another welcome tab. To look at the page from a dev
  // build, open chrome-extension://<dev id>/welcome.html directly.
  if (chrome.runtime.getManifest().name.endsWith("(Dev)")) return;
  // No `tabs` permission needed: creating a tab has never required one, which
  // is why the checkout flow above can do the same thing.
  chrome.tabs.create({ url: chrome.runtime.getURL("welcome.html") });
});

/* ---------------------------------------------------------------- update -- */

// Chrome downloads an approved update on its own schedule but will not swap it
// in while the extension is in use, and "in use" is the normal state here: the
// popup holds a port for as long as it is open, and startKeepalive pins the
// worker for the length of an extraction. Left alone, the new version waits for
// the browser to restart — which for anyone who never quits Chrome is not a
// wait measured in hours.
//
// onUpdateAvailable is Chrome offering the swap early, and reload() is how the
// offer is taken. It tears the worker down on the spot, so it can only be taken
// when nothing is in flight: a reload mid-extraction loses an answer the user
// has already been charged for. The flag therefore survives until the last port
// closes and the last request finishes, and the swap happens in the gap.
//
// Nothing here fires in the unpacked build — onUpdateAvailable is a store
// mechanism — so development is unaffected.

let openPorts = 0;
let busyRequests = 0;
let updatePending = false;

function noteBusy() {
  busyRequests += 1;
}

function noteIdle() {
  busyRequests -= 1;
  applyUpdateIfIdle();
}

function applyUpdateIfIdle() {
  if (updatePending && openPorts === 0 && busyRequests === 0) chrome.runtime.reload();
}

chrome.runtime.onUpdateAvailable.addListener(() => {
  updatePending = true;
  applyUpdateIfIdle();
});

/**
 * One-shot requests from the popup and the review card: each is answered once,
 * through `respond`, and returns true to hold the channel open while it works.
 */
chrome.runtime.onMessage.addListener((msg, _sender, respond) => {
  if (msg?.type === "getTargets") {
    listTargets({ refresh: Boolean(msg.refresh) })
      .then(respond)
      .catch(() => respond({ connected: false, targets: [], defaultKey: "" }));
    return true;
  }
  if (msg?.type === "getBalance") {
    getBalance()
      .then(respond)
      .catch(() => respond({ ok: false, balance: null, email: "" }));
    return true;
  }
  if (msg?.type === "getPurchases") {
    purchases()
      .then((list) => respond({ ok: true, purchases: list }))
      .catch((err) => respond({ ok: false, error: describeError(err) }));
    return true;
  }
  if (msg?.type === "deleteAccount") {
    deleteAccount()
      .then(() => respond({ ok: true }))
      .catch((err) => respond({ ok: false, error: describeError(err) }));
    return true;
  }
  if (msg?.type === "sendFeedback") {
    // Anonymous and unauthenticated, but still the worker's call to make: the
    // popup bundle is asserted to contain no quickaddcal.com URL at all.
    sendFeedback(msg)
      .then(() => respond({ ok: true }))
      .catch((err) => respond({ ok: false, error: describeError(err) }));
    return true;
  }
  if (msg?.type === "rateAnswer") {
    // "later" is the ×, the dim and Escape; the two buttons both retire it.
    // Answered from a content script on someone's page, so nothing here trusts
    // the message for anything but which of three words it carried.
    const answer = msg.answer;
    const done = answer === "later" ? snoozeRating() : retireRating();
    done.then(() => {
      if (answer === "go") chrome.tabs.create({ url: REVIEW_URL, active: true });
      respond({ ok: true });
    });
    return true;
  }
  if (msg?.type === "getReferral") {
    referralInfo()
      .then((info) => respond({ ok: true, ...info }))
      .catch((err) => respond({ ok: false, error: describeError(err) }));
    return true;
  }
  if (msg?.type === "getRedeemStatus") {
    redeemStatus()
      .then((res) => respond({ ok: true, ...res }))
      .catch((err) => respond({ ok: false, error: describeError(err) }));
    return true;
  }
  if (msg?.type === "redeemReferral") {
    redeemReferral(msg.code ?? "")
      .then((res) => respond({ ok: true, ...res }))
      .catch((err) => respond({ ok: false, error: describeError(err) }));
    return true;
  }
  if (msg?.type === "buyCredits") {
    // The checkout page opens in a tab, which takes focus and closes the
    // popup — the webhook has usually credited the purchase before the user
    // is back to see the new balance.
    checkoutUrl(msg.pack ?? "15")
      .then((url) => chrome.tabs.create({ url }))
      .then(() => respond({ ok: true }))
      .catch((err) => respond({ ok: false, error: describeError(err) }));
    return true;
  }
});

/**
 * Every place a batch could land: each connected account crossed with its
 * calendars, plus which pair is the default. This is the popup's only route to
 * a calendar name — the popup itself never touches the Calendar API, so the
 * fetch paths stay out of its bundle entirely.
 *
 * Names come from the cache by default, so opening the review screen costs no
 * network. `refresh` forces a live listing instead: Settings is where someone
 * goes having just made a calendar in Google, and waiting out the cache TTL
 * there would read as the new calendar simply being missing.
 */
async function listTargets({ refresh = false } = {}) {
  const [accountList, { defaultTarget }] = await Promise.all([googleAccounts(), loadSettings()]);
  const resolved = resolveTarget(accountList, defaultTarget);
  const targets = [];
  for (const account of accountList) {
    // An account that needs reconnecting cannot be written to at all, so giving
    // it a row — the fallback below included — is offering a destination that
    // would fail on arrival. Settings already lists no calendars for these; this
    // keeps the review picker honest about it too.
    if (account.needsReconnect) continue;
    let calendars;
    try {
      calendars = refresh ? await listCalendars(account.sub) : await cachedCalendars(account.sub);
    } catch {
      // Listing failed (offline, or the account needs a reconnect). The account
      // still has a primary calendar; `fallback` lets Settings say so rather
      // than presenting a guess as the account's real calendar list.
      calendars = [{ id: "primary", summary: "Primary calendar", primary: true, fallback: true }];
    }
    for (const c of calendars) {
      targets.push({
        accountSub: account.sub,
        email: account.email,
        calendarId: c.id,
        summary: c.summary,
        primary: Boolean(c.primary),
        // "" for the synthetic fallback above, and for entries cached before
        // colours were kept; those render no dot at all.
        color: c.color ?? "",
        fallback: Boolean(c.fallback),
      });
    }
  }
  return {
    connected: accountList.length > 0,
    targets,
    defaultKey: defaultTargetKey(targets, resolved),
  };
}

/**
 * The whole Google sign-in — calendar and credits identity both — run here
 * because the consent window takes focus and destroys the popup that asked for
 * it. By the time the user is back, the account is stored and the session is
 * open — or the failure is stashed twice: once for Settings, and once under the
 * key that puts it on screen the moment the caller reopens. Mirrors what the
 * Options page used to do inline: first listing doubles as a smoke test and
 * fills the calendar cache; a first account becomes the default, and a first
 * account also becomes the signed-in one.
 * Returns { sub, idToken } on success, null on failure.
 */
async function handleConnectGoogle(from) {
  try {
    const { sub, idToken } = await connectAccount();

    // The listing doubles as a smoke test, but it is not the connection. Being
    // offline, or holding a calendar list Google won't serve, must not cost the
    // user their default calendar and their credits session: the account is
    // genuinely usable without it, and the picker fills itself in on the next
    // Settings visit. So the failure is carried, not thrown.
    let calendars = [];
    let listingError = "";
    try {
      calendars = await listCalendars(sub);
    } catch (err) {
      listingError = describeError(err);
    }
    // Only with a list in hand. Every test below asks whether this account
    // actually holds some calendar, and an empty list answers no to all of
    // them — which would quietly overwrite a reconnecting account's real choice
    // with "primary". connectAccount has already carried that choice across
    // (see preferredCalendarId there), and resolveTarget falls back to the
    // primary calendar by itself, so leaving this alone is the same answer
    // without the damage.
    if (!listingError) {
      const primary = calendars.find((c) => c.primary)?.id ?? calendars[0]?.id ?? "primary";
      const { defaultTarget } = await loadSettings();
      const list = await googleAccounts();
      const defaultGone = !defaultTarget.accountSub || !list.some((a) => a.sub === defaultTarget.accountSub);
      // A migrated pre-multi-account calendar choice sticks if this account
      // actually has that calendar; otherwise the account's primary. A reconnect
      // keeps whatever calendar the account already had picked.
      const keep = defaultGone && calendars.some((c) => c.id === defaultTarget.calendarId);
      const record = list.find((a) => a.sub === sub);
      const already = record?.preferredCalendarId && calendars.some((c) => c.id === record.preferredCalendarId);
      await updateAccount(sub, {
        preferredCalendarId: keep ? defaultTarget.calendarId : already ? record.preferredCalendarId : primary,
      });
      if (defaultGone) {
        await saveSettings({
          defaultTarget: { accountSub: sub, calendarId: keep ? defaultTarget.calendarId : primary },
        });
      }
    }
    // Cleared, then re-stated if the listing was the one thing that didn't
    // work. The connection itself succeeded, so this belongs in Settings —
    // where a missing calendar list is both visible and fixable — rather than
    // on the screen the user is about to be handed back.
    await chrome.storage.session.remove(["googleConnectError", "connectFailed"]);
    if (listingError) await chrome.storage.session.set({ googleConnectError: listingError });

    // Signing in and connecting a calendar are one act, not two: the Google
    // account that owns the calendar is the account the credits belong to, so
    // the same consent window settles both. Only when there is no session yet
    // — connecting a *second* calendar account must not silently move the
    // credits identity (and balance) over to it.
    //
    // A failure here leaves the calendar connected and stashes its own error:
    // the account is genuinely usable for the prefilled-tab path either way,
    // and rolling the connect back would be a worse answer than saying so.
    const { hostedToken } = await loadSettings();
    if (!hostedToken) {
      try {
        // The id_token from the consent exchange is seconds old — reusing it
        // saves a whole refresh round trip on the sign-in path.
        await renewSession(idToken);
      } catch (err) {
        await chrome.storage.session.set({ hostedSignInError: describeError(err) });
      }
    }
    return { sub, idToken };
  } catch (err) {
    const reason = describeError(err);
    // Two keys, two readers, deliberately. googleConnectError is Settings' copy
    // and waits there to be visited. connectFailed is the one boot() acts on:
    // it says this open was caused by an attempt that just failed, so the
    // reason is owed to the user now rather than whenever they next happen to
    // wander into Settings. It carries the surface that asked, because where a
    // failure belongs depends on what the user was doing — see the reopen.
    await chrome.storage.session.set({ googleConnectError: reason, connectFailed: { reason, from } });
    return null;
  }
}

/**
 * One sign-in at a time. The consent window closing is not the end of the
 * flow — the code exchange, calendar listing, and (hosted) session exchange
 * are still running here — and a second launchWebAuthFlow while one is live
 * makes Chrome's identity API fail with a raw error, so while a flow is in
 * flight new requests join it instead of starting another.
 *
 * Deliberately worker-local state, not a storage flag. A flag in
 * chrome.storage.session outlives the worker: Chrome kills an idle worker
 * after 30s, the cleanup never runs, and the stale flag sits there until the
 * browser restarts. `signInFlight` dies with the worker, which is correct —
 * if the worker is gone, so is the flow it was guarding.
 *
 * Stale errors from earlier attempts are cleared up front so a new attempt is
 * judged only by what it did itself.
 */
let signInFlight = null;

function startSignIn(run) {
  if (signInFlight) return signInFlight;
  signInFlight = (async () => {
    try {
      await chrome.storage.session.remove([
        "googleConnectError",
        "hostedSignInError",
        "connectFailed",
      ]);
      await run();
    } finally {
      signInFlight = null;
    }
  })();
  return signInFlight;
}

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== "calendar-extension") return;

  // An open port is half of what makes Chrome hold an update back, so it is
  // counted here rather than inferred. Disconnect is the popup closing, which
  // is the moment a deferred swap becomes free to happen.
  openPorts += 1;
  port.onDisconnect.addListener(() => {
    openPorts -= 1;
    applyUpdateIfIdle();
    // An ask that had nowhere to go when it was earned gets another try, now
    // that the user may have moved to a page that can take it. Not awaited — a
    // disconnect handler has nobody to report back to — so it carries its own
    // catch rather than surfacing as an unhandled rejection.
    retryReviewAsk().catch(() => {});
  });

  port.onMessage.addListener((msg) => {
    if (msg.type === "extract") handleExtractHosted(port, msg);
    else if (msg.type === "addEvents") handleAddEvents(port, msg);
    else if (msg.type === "undoEvents") handleUndoEvents(port, msg);
    else if (msg.type === "restoreEvents") handleRestoreEvents(port, msg);
    else if (msg.type === "editEvent") handleEditEvent(port, msg);
    else if (msg.type === "updateEvent") handleUpdateEvent(port, msg);
    else if (msg.type === "editBatch") handleEditBatch(port, msg);
    else if (msg.type === "updateBatch") handleUpdateBatch(port, msg);
    // One flow behind both names: connecting a calendar and signing in are the
    // same consent window and the same account, so they run the same handler.
    // The consent window destroyed the popup that asked, so the flow brings the
    // extension back itself — on every outcome, not just the good one. Success
    // lands on the stashed draft or review state, where the user left off; a
    // failure lands on the sign-in screen carrying its reason. Letting a
    // failure close in silence is the extension vanishing mid-task, which is
    // how one unticked permission box became an extension that appeared to do
    // nothing at all.
    //
    // No user gesture survives the consent window, so openPopup() will usually
    // refuse and the window fallback carries it. Chrome reports cancelled,
    // closed and denied identically, so someone who simply walked away gets the
    // window too — the price of everyone else learning why nothing happened.
    else if (msg.type === "connectGoogle" || msg.type === "hostedSignIn")
      startSignIn(async () => {
        // Which surface asked, so a failure can come back to it. connectGoogle
        // is only ever sent from Settings and hostedSignIn only ever from the
        // mid-task screens, so this is the whole distinction.
        await handleConnectGoogle(msg.type === "connectGoogle" ? "settings" : "signin");
        openPopupSurface();
      });
    else if (msg.type === "discardStash") chrome.storage.session.remove("lastResult");
  });
});

/* --------------------------------------------------------------- omnibox -- */

// "q" in the address bar, then Space or Tab, and what follows is typed straight
// at this extension. It goes through the same door as everything else: the text
// is left where the popup's boot() already looks for an interrupted draft, so
// the omnibox needs no flow of its own. Signed in, boot() runs it to the review
// screen; signed out, the text is waiting in the box. Either way nothing
// reaches a calendar without being reviewed first.

chrome.omnibox.setDefaultSuggestion({
  description: "Add to calendar: <match>%s</match>",
});

/**
 * Show the popup, whichever way this Chrome allows.
 *
 * openPopup() landed in Chrome 127 and the manifest still supports 120, so it
 * can be missing outright; where it exists it demands a user gesture, and
 * whether the omnibox confers one is not something to bet the feature on. The
 * window is the fallback both cases fall into — no extra permission, and
 * popup.html is a plain extension page that runs there as it does in the bar.
 */
function openPopupSurface() {
  const inWindow = () =>
    asOwnPopup(() =>
      chrome.windows.create({
        url: chrome.runtime.getURL("popup.html"),
        type: "popup",
        width: 400,
        height: 640,
      }),
    );

  if (!chrome.action?.openPopup) return inWindow();
  try {
    // Chrome resolves this when the popup opens and rejects when it may not —
    // no gesture, or another window owns the bar — so the fallback hangs off
    // both the rejection and the synchronous throw older builds still do.
    Promise.resolve(chrome.action.openPopup()).catch(inWindow);
  } catch {
    inWindow();
  }
}

chrome.omnibox.onInputEntered.addListener((text) => {
  const draft = String(text ?? "").trim();
  if (!draft) return openPopupSurface();

  // Deliberately not awaited. User activation does not survive an await, and
  // openPopup() needs whatever gesture the omnibox carries — so the write is
  // started and the popup asked for in the same turn. The write is a session
  // storage put; the popup behind it has a bundle to parse first, so boot()
  // cannot beat it to the read.
  chrome.storage.session.set({ pendingDraft: { text: draft, at: Date.now() } });
  openPopupSurface();
});

/* ---------------------------------------------------------- context menu -- */

// Highlight text on any page, right-click, "Add to Calendar". Same door as the
// omnibox — the selection is left as pendingDraft for boot() to find, and the
// popup is asked for in the same turn — but marked prefillOnly: a right-click
// is too easy to hit by accident to charge for, so the text lands in the box
// for the user to confirm rather than extracting on its own.
//
// info.selectionText is a flattened copy: Chrome collapses the selection's
// line breaks into spaces and caps it around a thousand characters. The real
// text — spacing, returns, full length — is read back from the page itself
// with chrome.scripting, under the activeTab grant the menu click confers.
// That read is a round trip, and openPopup() can't wait for one (activation
// doesn't survive it), so the flattened copy is stashed first and the exact
// one overwrites it when it lands — usually long before the popup's bundle
// has parsed, and the popup watches for the correction besides.

const SELECTION_MENU_ID = "quick-add-selection";

// Registered on every worker start, not just onInstalled: the menu registry
// outlives the worker, but a removeAll + create pair is idempotent and immune
// to the duplicate-id error a bare create() hits after a restart.
chrome.contextMenus.removeAll(() => {
  chrome.contextMenus.create({
    id: SELECTION_MENU_ID,
    title: 'Add "%s" to Calendar',
    contexts: ["selection"],
  });
});

chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (info.menuItemId !== SELECTION_MENU_ID) return;
  const flattened = String(info.selectionText ?? "").trim();
  if (!flattened) return openPopupSurface();

  const stash = (text) =>
    chrome.storage.session.set({
      pendingDraft: { text, at: Date.now(), prefillOnly: true },
    });

  // Not awaited, for the same reason as the omnibox: the click's user
  // activation has to still be live when openPopup() asks for it.
  stash(flattened);

  // The exact selection, from the frame the click landed in. Best-effort:
  // pages scripting can't reach (chrome://, the Web Store, the PDF viewer)
  // keep the flattened copy, which is what this feature always shipped.
  if (tab?.id != null) {
    chrome.scripting
      .executeScript({
        target: { tabId: tab.id, ...(info.frameId ? { frameIds: [info.frameId] } : {}) },
        func: () => String(window.getSelection()),
      })
      .then(([res]) => {
        const exact = String(res?.result ?? "").trim();
        if (exact) return stash(exact);
        // The script ran and came back with nothing: the selection lived in a
        // frame the click didn't name, or the page dropped it when focus moved.
        // The flattened copy stands, which is correct — but silently, and a
        // silent correct is indistinguishable from a silent bug.
        console.warn("selection correction came back empty:", tab.url ?? "(url withheld)");
      })
      .catch((err) => {
        // Pages scripting can't reach — chrome://, the Web Store, the PDF
        // viewer — keep the flattened copy, which is how this feature has
        // always behaved there. Anything else reaching here is the reported
        // loss of indents and line breaks, and while this catch was empty it
        // left no trace anywhere: no message, no log, nothing to ask about.
        console.warn(
          "selection correction failed:",
          tab.url ?? "(url withheld)",
          err?.message ?? err
        );
      });
  }

  openPopupSurface();
});
