import { toCalendarTimes, toTemplateDates, fromCalendarTimes, localTimeZone } from "./datetime.js";
import { getAccessToken, updateAccount, SCOPE_MISSING_NOTE } from "./google-auth.js";

const API = "https://www.googleapis.com/calendar/v3";

/**
 * Authenticated Calendar call, on behalf of one connected account.
 *
 * Tokens are cached and refreshed by google-auth.js, but a 401 can still slip
 * through — a token revoked server-side, or clock skew making a stale one look
 * fresh. Forcing one refresh and retrying once keeps that invisible to the
 * user; without it the extension appears to randomly break.
 */
async function calendarFetch(accountSub, path, init = {}, retried = false) {
  const token = await getAccessToken(accountSub, { force: retried });
  const res = await fetch(`${API}${path}`, {
    ...init,
    headers: {
      ...(init.headers ?? {}),
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
  });

  if (res.status === 401 && !retried) {
    return calendarFetch(accountSub, path, init, true);
  }

  if (!res.ok) {
    const detail = await res.text().catch(() => "");
    let message = `Google Calendar returned ${res.status}`;
    try {
      const parsed = JSON.parse(detail);
      if (parsed?.error?.message) message += `: ${parsed.error.message}`;
    } catch {
      if (detail) message += `: ${detail.slice(0, 200)}`;
    }
    const err = new Error(message);
    err.status = res.status;
    err.google = true; // so describeError never mistakes this for an Anthropic failure

    // A 403 has two very different causes and only one of them is the user's to
    // fix. Told apart here, where the body is still in hand, so describeError
    // can point at the consent checkbox instead of at calendar sharing.
    if (res.status === 403 && /insufficientPermissions|ACCESS_TOKEN_SCOPE_INSUFFICIENT/.test(detail)) {
      err.scopeDenied = true;
      // Remembered on the account for the same reason refreshAccount remembers
      // a dead refresh token: every later call is doomed until the user sits
      // through the consent screen again, and Settings has a Reconnect button
      // standing by for exactly that.
      await updateAccount(accountSub, { needsReconnect: true, reconnectReason: SCOPE_MISSING_NOTE });
    }
    throw err;
  }

  // DELETE answers 204 with an empty body; parsing that as JSON would throw.
  if (res.status === 204) return null;
  return res.json();
}

// minAccessRole=writer is the whole writability guarantee: Google returns only
// calendars this account can actually write to, so read-only subscriptions —
// holidays, birthdays, calendars shared view-only — never reach the picker and
// can never fail with a 403 at insert time. `fields` narrows the payload to
// what's mapped below; everything else in the response is discarded anyway.
//
// colorRgbFormat=true is what makes `backgroundColor` appear at all: without
// it the entry carries only the index-based `colorId`, and every swatch comes
// back empty even though the calendars themselves list fine.
//
// One catch if this ever paginates: `fields` suppresses nextPageToken too, so
// it would have to be added back to the projection. Today maxResults=250 is
// taken as the whole list.
const CALENDAR_LIST_PLAIN = "/users/me/calendarList?minAccessRole=writer&maxResults=250";
const CALENDAR_LIST =
  `${CALENDAR_LIST_PLAIN}&colorRgbFormat=true` +
  "&fields=items(id,summary,summaryOverride,primary,backgroundColor)";

/**
 * Google sends a six-digit hex. Anything else becomes no colour at all rather
 * than a broken dot — this value is written straight into a style, so the
 * boundary is the place to be strict about it.
 */
export function normalizeColor(value) {
  return /^#[0-9a-f]{6}$/i.test(value ?? "") ? value.toLowerCase() : "";
}

export async function listCalendars(accountSub) {
  let data;
  try {
    data = await calendarFetch(accountSub, CALENDAR_LIST);
  } catch (err) {
    // The colour and projection parameters are an enrichment, not the point.
    // If Google ever refuses them, having the calendars listed matters far
    // more than having them coloured, so ask again without the extras rather
    // than reporting the account as unlistable.
    if (err?.status !== 400) throw err;
    data = await calendarFetch(accountSub, CALENDAR_LIST_PLAIN);
  }
  const calendars = (data.items ?? []).map((c) => ({
    id: c.id,
    // summaryOverride is the local rename shown in Google Calendar's own
    // sidebar — for a shared calendar, `summary` is the owner's title. Using
    // the override keeps a renamed calendar recognisable here instead of
    // reading as some other calendar entirely.
    summary: c.summaryOverride || c.summary || c.id,
    primary: Boolean(c.primary),
    // The calendar's own colour, used purely as an identity cue in the picker.
    // We never set an event's colorId — colour belongs to the calendar you
    // picked, and Google already applies it.
    color: normalizeColor(c.backgroundColor),
  }));
  await rememberCalendars(accountSub, calendars);
  return calendars;
}

/* ---- calendar name cache ---------------------------------------------- */
// The popup's target picker needs every account's calendar names the moment
// the review screen renders. Fetching them per popup-open would add a network
// round trip to every use, so listCalendars() remembers what it saw and
// cachedCalendars() serves that.
//
// The list has to expire, though: a calendar created in Google Calendar after
// the account was connected would otherwise never appear in the picker. So an
// entry is trusted for TTL and refetched after that — the picker catches up on
// its own within the window, without paying for a fetch on every popup open.

const CACHE_KEY = "calendarCache";

/** How long a remembered list is trusted before it's fetched again. */
export const CACHE_TTL_MS = 10 * 60 * 1000;

export async function rememberCalendars(accountSub, calendars) {
  const { [CACHE_KEY]: cache } = await chrome.storage.local.get(CACHE_KEY);
  await chrome.storage.local.set({
    [CACHE_KEY]: { ...(cache ?? {}), [accountSub]: { calendars, at: Date.now() } },
  });
}

export async function forgetCalendars(accountSub) {
  const { [CACHE_KEY]: cache } = await chrome.storage.local.get(CACHE_KEY);
  if (!cache?.[accountSub]) return;
  const { [accountSub]: _, ...rest } = cache;
  await chrome.storage.local.set({ [CACHE_KEY]: rest });
}

/**
 * Entries were once a bare array with no timestamp. Read those as
 * infinitely old rather than trusting them forever, so an existing install
 * refreshes once and then stores the current shape.
 */
export function readCacheEntry(cache, accountSub) {
  const entry = cache?.[accountSub];
  if (!entry) return null;
  if (Array.isArray(entry)) return { calendars: entry, at: 0 };
  return entry;
}

export function isCacheFresh(entry, now = Date.now()) {
  return Boolean(entry) && now - entry.at < CACHE_TTL_MS;
}

export async function cachedCalendars(accountSub) {
  const { [CACHE_KEY]: cache } = await chrome.storage.local.get(CACHE_KEY);
  const entry = readCacheEntry(cache, accountSub);
  if (isCacheFresh(entry)) return entry.calendars;

  try {
    return await listCalendars(accountSub);
  } catch (err) {
    // Offline, or the account needs reconnecting. A stale list still names the
    // calendars correctly in the picker, and the insert itself reports the
    // real problem — so it beats showing nothing.
    if (entry) return entry.calendars;
    throw err;
  }
}

/* ---- events ------------------------------------------------------------ */

// Every event written from here carries a private extended property saying it
// came from this extension. `private` is Google's word for "visible only on
// this calendar's copy" — not to attendees, not on screen anywhere — so it
// costs nothing to carry.
//
// It's here because History is the only record that an event was ever ours,
// and History lives in chrome.storage.local: clear the profile, or sit down at
// a second machine, and the ids are gone while the events themselves stay on
// the calendar. This mark is the copy that travels with the event, so that
// record can be rebuilt from Google instead — events.list takes a
// privateExtendedProperty filter — rather than being simply lost.
//
// Nothing reads it yet. Writing it now is the whole point: a tag can only ever
// be added going forward, so the events that carry it are the ones created
// from today on, and none of the reading is possible until some exist.
export const TAG_KEY = "quickAddCal";
export const TAG_VALUE = "1";

/** Which press of "Add to Calendar" an event came from — a batch id from History. */
export const BATCH_KEY = "quickAddCalBatch";

/**
 * Google only reads or writes conferencing when it's told the caller
 * understands it; without this parameter a createRequest is discarded in
 * silence and the event comes back with no Meet on it and no error either.
 */
const CONFERENCE = "conferenceDataVersion=1";

/**
 * Ask Google to mint a Meet link. The requestId is the idempotency key — the
 * same one twice returns the same conference rather than a second — so it's
 * random per request and never reused.
 *
 * Creation is asynchronous: the insert response usually comes back with the
 * request still "pending" and no link on it yet. Nothing here waits for it,
 * because nothing here shows the link — the event's own page does, by which
 * time Google has filled it in.
 */
function meetRequest() {
  return {
    createRequest: {
      requestId: crypto.randomUUID(),
      conferenceSolutionKey: { type: "hangoutsMeet" },
    },
  };
}

export async function insertEvent(accountSub, event, calendarId = "primary", batchId = "") {
  const timeZone = localTimeZone();
  const { start, end } = toCalendarTimes(event, timeZone);

  const body = {
    summary: event.title || "(untitled)",
    start,
    end,
    // Google's API defaults every event to "opaque" — time blocked out — but
    // Google Calendar's own UI creates all-day events as free. Left to the
    // default, a conference read off a flyer, a birthday, a "registration
    // closes Friday" would each show the user as busy for whole days, and
    // anyone checking their availability — a colleague, a booking page,
    // Google's own "find a time" — would believe it.
    //
    // An answer from the card's More section wins outright; the rule is only
    // what an event nobody touched follows. Empty means untouched, which is
    // why it isn't resolved before it gets here.
    transparency: event.transparency || (event.all_day ? "transparent" : "opaque"),
    // "default" is the calendar's own setting, and Google assumes it when the
    // field is absent — so sending it would be writing down a non-decision.
    ...(event.visibility && event.visibility !== "default" ? { visibility: event.visibility } : {}),
    ...(event.location ? { location: event.location } : {}),
    // Google takes a list of RRULE/EXRULE/RDATE lines; we only ever write one
    // rule, and the event's own start supplies the DTSTART it repeats from.
    ...(event.recurrence ? { recurrence: [event.recurrence] } : {}),
    ...(event.description ? { description: event.description } : {}),
    ...(event.conference ? { conferenceData: meetRequest() } : {}),
    // Ours, and which batch it belongs to. updateEvent's PATCH never mentions
    // extendedProperties, so an edit leaves the mark where it is.
    extendedProperties: {
      private: { [TAG_KEY]: TAG_VALUE, ...(batchId ? { [BATCH_KEY]: batchId } : {}) },
    },
  };

  const created = await calendarFetch(
    accountSub,
    `/calendars/${encodeURIComponent(calendarId)}/events?${CONFERENCE}`,
    { method: "POST", body: JSON.stringify(body) }
  );

  // A conference we asked for and didn't get. Google has three ways to say no
  // and only one of them is loud: a create request it couldn't fulfil comes
  // back with status "failure", a calendar that doesn't do Meet refuses the
  // solution type, and an insert that never carried conferenceDataVersion has
  // the whole field dropped on the floor with a 200 and no complaint at all.
  // None of them is an error to throw — the event is on the calendar and the
  // user wants it there — but a tickbox that quietly does nothing is worse
  // than one that admits it didn't work, so the caller is told.
  const status = created.conferenceData?.createRequest?.status?.statusCode;
  const conferenceMade =
    Boolean(created.hangoutLink) || (Boolean(created.conferenceData) && status !== "failure");

  // Everything History needs to describe the event later, so the record is
  // self-contained rather than re-derived from a request that's gone.
  return {
    conferenceFailed: Boolean(event.conference) && !conferenceMade,
    id: created.id,
    htmlLink: created.htmlLink,
    title: body.summary,
    start: event.start,
    end: event.end,
    all_day: Boolean(event.all_day),
    recurrence: event.recurrence || "",
  };
}

/**
 * Read one event back off the calendar, in the shape the review card edits.
 * History keeps only enough to describe an event in a list — no location, no
 * notes — so the card is filled from Google rather than from the record, and
 * shows anything changed in Google Calendar since we wrote it.
 */
export async function getEvent(accountSub, calendarId, eventId) {
  const e = await calendarFetch(
    accountSub,
    `/calendars/${encodeURIComponent(calendarId)}/events/${encodeURIComponent(eventId)}?${CONFERENCE}`
  );
  const { all_day, start, end } = fromCalendarTimes(e.start, e.end);
  return {
    id: e.id,
    title: e.summary ?? "",
    start,
    end,
    all_day,
    // We only ever write a single RRULE. Anything else Google is carrying for
    // the series — EXDATE, RDATE — isn't ours and is left untouched by only
    // ever reading and writing this one line.
    recurrence: (e.recurrence ?? []).find((line) => /^RRULE:/i.test(line)) ?? "",
    location: e.location ?? "",
    description: e.description ?? "",
    // Google leaves both out of a response when they sit at their default, so
    // absence is a value here rather than a gap — busy, and "whatever the
    // calendar says". Resolved on the way in so the More section always has
    // something definite to show, and so the snapshot an edit is diffed
    // against says the same thing the calendar does.
    transparency: e.transparency || "opaque",
    visibility: e.visibility || "default",
    // A boolean, because that's all the card offers: whether this event has a
    // video call. hangoutLink covers the ones Google has finished creating,
    // conferenceData the ones it hasn't yet and the third-party ones — a Zoom
    // added by some other add-on counts, and must, or the checkbox would offer
    // to "add" a call to an event that already has one.
    conference: Boolean(e.hangoutLink || e.conferenceData),
    htmlLink: e.htmlLink ?? "",
    cancelled: e.status === "cancelled",
  };
}

/**
 * Apply an edit — and only the edit. `changes` carries the fields the user
 * actually touched, because History has no record of the location or notes an
 * event went out with, let alone anything typed into Google Calendar since:
 * sending a whole event body built from what we know would erase both. A PATCH
 * of the difference can't.
 *
 * Times move as a set — Google rejects a start and end of different kinds, and
 * the all-day flag decides the kind — so a change to any one of them re-sends
 * all three.
 *
 * A video call is the same deal: `false` here means "take the call off this
 * event", which is a real edit, and its absence means the checkbox was never
 * touched. Removing covers third-party conferencing too — clearing is clearing,
 * whoever put the Zoom there.
 *
 * Busy/free and visibility ride the same rule as everything else, and that
 * rule is what makes them safe to send at all: an event already on the
 * calendar carries either the default insertEvent chose or something changed
 * by hand in Google Calendar, and a body built from what this card knows
 * couldn't tell those apart. The diff can — an untouched control isn't in
 * `changes`, so it is never written back over.
 */
export async function updateEvent(accountSub, calendarId, eventId, changes) {
  const body = {};
  if ("title" in changes) body.summary = changes.title || "(untitled)";
  // An empty string is how Google is told to clear a field, which is exactly
  // what emptying the box on the card means.
  if ("location" in changes) body.location = changes.location ?? "";
  if ("description" in changes) body.description = changes.description ?? "";
  if ("recurrence" in changes) body.recurrence = changes.recurrence ? [changes.recurrence] : [];
  if ("transparency" in changes) body.transparency = changes.transparency || "opaque";
  // Writing "default" is how the calendar's own setting is restored, so this
  // one is sent as-is rather than omitted the way insertEvent omits it.
  if ("visibility" in changes) body.visibility = changes.visibility || "default";
  // null is how a conference is cleared; a fresh createRequest is how one is
  // added. Either way the URL below has to carry conferenceDataVersion, or
  // Google drops this field without complaining.
  if ("conference" in changes) body.conferenceData = changes.conference ? meetRequest() : null;
  if ("start" in changes) {
    const { start, end } = toCalendarTimes(changes, localTimeZone());
    body.start = start;
    body.end = end;
  }

  const updated = await calendarFetch(
    accountSub,
    `/calendars/${encodeURIComponent(calendarId)}/events/${encodeURIComponent(eventId)}?${CONFERENCE}`,
    { method: "PATCH", body: JSON.stringify(body) }
  );

  const { all_day, start, end } = fromCalendarTimes(updated.start, updated.end);
  // Shaped like insertEvent's return for the same reason: it's what History
  // folds back into its record.
  return {
    id: updated.id,
    htmlLink: updated.htmlLink,
    title: updated.summary ?? "",
    start,
    end,
    all_day,
    recurrence: (updated.recurrence ?? []).find((line) => /^RRULE:/i.test(line)) ?? "",
  };
}

/**
 * Take an event off the calendar again — the undo half of insertEvent. One
 * already deleted by hand in Google Calendar comes back 404 (or 410 for a
 * purged one); that's the outcome we wanted, not a failure, so it's reported
 * as `gone` rather than thrown.
 */
export async function deleteEvent(accountSub, calendarId, eventId) {
  try {
    await calendarFetch(
      accountSub,
      `/calendars/${encodeURIComponent(calendarId)}/events/${encodeURIComponent(eventId)}`,
      { method: "DELETE" }
    );
    return { gone: false };
  } catch (err) {
    if (err?.status === 404 || err?.status === 410) return { gone: true };
    throw err;
  }
}

/**
 * Undo a delete. Google doesn't destroy a deleted event, it marks it
 * `cancelled` and keeps it in the trash for a while; setting the status back
 * to `confirmed` puts it back on the calendar with the same id and every field
 * intact — location, notes, anything edited since. Returns null when the event
 * is really gone (404/410), so the caller can fall back to re-inserting it.
 */
export async function restoreEvent(accountSub, calendarId, eventId) {
  try {
    const restored = await calendarFetch(
      accountSub,
      `/calendars/${encodeURIComponent(calendarId)}/events/${encodeURIComponent(eventId)}`,
      { method: "PATCH", body: JSON.stringify({ status: "confirmed" }) }
    );
    return { id: restored.id, htmlLink: restored.htmlLink };
  } catch (err) {
    if (err?.status === 404 || err?.status === 410) return null;
    throw err;
  }
}

/**
 * Prefilled "new event" URL — the no-setup path, used until a Google account
 * is connected. Same exclusive all-day end date rule applies here.
 */
export function templateUrl(event) {
  const params = new URLSearchParams({
    action: "TEMPLATE",
    text: event.title || "(untitled)",
    dates: toTemplateDates(event),
  });
  if (event.location) params.set("location", event.location);
  // The render URL's `recur` parameter wants the bare RRULE line.
  if (event.recurrence) params.set("recur", event.recurrence);
  if (event.description) params.set("details", event.description);
  if (!event.all_day) params.set("ctz", localTimeZone());

  return `https://calendar.google.com/calendar/render?${params.toString()}`;
}
