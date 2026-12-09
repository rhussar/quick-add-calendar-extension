// A record of every event this extension has put on the calendar, so each one
// can be taken off again from Settings → History. Google hands back an event id
// on insert; without keeping it there is no way to point at the event later,
// and "undo" is impossible. Lives in chrome.storage.local beside the settings.
//
// Shape (newest batch first):
//   { id, at, calendarId, accountSub, viaTemplate,
//     events: [{ id, title, start, end, all_day, recurrence, htmlLink, removedAt }] }
//
// `recurrence` is the RRULE the event went out with, "" for a one-off — it's
// what lets History say a Remove takes a whole series off, and what a restore
// re-inserts when Google has already purged the original. Batches recorded
// before it was kept have none, which reads the same as "".
//
// `accountSub` is the Google account the batch was written with, so undo
// deletes from the right account. Batches recorded before multi-account
// support have none; readers surface "" and the caller falls back to the
// default account.
//
// A batch is one press of "Add to Calendar". `id` on an event is the Google
// event id, or null in template mode where nothing was created server-side —
// those batches are listed for completeness but can't be undone from here.
// `removedAt` is "" until the event has been deleted through History.
//
// An event edited from History has the fields above refreshed in place: the
// record is a cache of what's on the calendar, not a log of what was written.

/** Newest batches kept; older ones fall off the end. */
export const MAX_BATCHES = 50;

/* ---- pure ------------------------------------------------------------ */

export function appendBatch(history, batch) {
  return [batch, ...history].slice(0, MAX_BATCHES);
}

/** Stamp `removedAt` on the events whose Google ids are in `eventIds`. */
export function markRemoved(history, eventIds, at = new Date().toISOString()) {
  const ids = new Set(eventIds);
  return history.map((batch) => ({
    ...batch,
    events: batch.events.map((e) => (e.id && ids.has(e.id) && !e.removedAt ? { ...e, removedAt: at } : e)),
  }));
}

/**
 * Undo a removal. `restored` is a list of { id, newId?, htmlLink? }: when Google
 * could un-cancel the event in place the id is unchanged; when it had to be
 * re-inserted the record takes on the new id and link so a later Remove
 * points at the right thing.
 */
export function markRestored(history, restored) {
  const byId = new Map(restored.map((r) => [r.id, r]));
  return history.map((batch) => ({
    ...batch,
    events: batch.events.map((e) => {
      const r = e.id ? byId.get(e.id) : null;
      if (!r) return e;
      return { ...e, id: r.newId ?? e.id, htmlLink: r.htmlLink ?? e.htmlLink, removedAt: "" };
    }),
  }));
}

/**
 * Fold an edit back into the record, so the list stops naming an event by a
 * title it no longer has. Only the fields History actually stores are taken —
 * location and notes live on the calendar, and this record has never claimed
 * to know them.
 */
export function markEdited(history, eventId, fields) {
  const kept = ["title", "start", "end", "all_day", "recurrence", "htmlLink"];
  return history.map((batch) => ({
    ...batch,
    events: batch.events.map((e) => {
      if (!e.id || e.id !== eventId) return e;
      const next = { ...e };
      for (const key of kept) if (key in fields) next[key] = fields[key];
      return next;
    }),
  }));
}

/** Any recorded direct-write event by Google id, removed or not, with its calendar. */
export function findEvent(history, eventId) {
  for (const batch of history) {
    if (batch.viaTemplate) continue;
    const e = batch.events.find((x) => x.id === eventId);
    if (e) return { ...e, calendarId: batch.calendarId, accountSub: batch.accountSub ?? "", batchId: batch.id };
  }
  return null;
}

/** Direct-write events still on the calendar. */
export function pendingEvents(history) {
  const out = [];
  for (const batch of history) {
    if (batch.viaTemplate) continue;
    for (const e of batch.events) {
      if (e.id && !e.removedAt) {
        out.push({ ...e, calendarId: batch.calendarId, accountSub: batch.accountSub ?? "", batchId: batch.id });
      }
    }
  }
  return out;
}

/** Counts for the one-line summary in Settings. */
export function summarize(history) {
  let added = 0;
  let removed = 0;
  let opened = 0;
  for (const batch of history) {
    for (const e of batch.events) {
      if (batch.viaTemplate) opened++;
      else if (e.removedAt) removed++;
      else added++;
    }
  }
  return { added, removed, opened, lastAt: history[0]?.at ?? null };
}

/* ---- storage --------------------------------------------------------- */

export async function loadHistory() {
  const { history } = await chrome.storage.local.get("history");
  return Array.isArray(history) ? history : [];
}

export async function saveHistory(history) {
  await chrome.storage.local.set({ history });
}

export async function recordBatch(batch) {
  await saveHistory(appendBatch(await loadHistory(), batch));
}

export async function flagRemoved(eventIds) {
  if (!eventIds.length) return;
  await saveHistory(markRemoved(await loadHistory(), eventIds));
}

export async function flagEdited(eventId, fields) {
  await saveHistory(markEdited(await loadHistory(), eventId, fields));
}

export async function flagRestored(restored) {
  if (!restored.length) return;
  await saveHistory(markRestored(await loadHistory(), restored));
}
