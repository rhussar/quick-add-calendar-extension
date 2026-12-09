// Every date conversion the extension does lives here, because the all-day
// end-date rule is easy to get wrong and expensive to get wrong twice.
//
// The contract: the model reports `end` for an all-day event as the LAST day
// the event covers, inclusive — that's how humans write it and how source
// documents read ("offsite Sept 3-5"). Google Calendar wants the end date
// EXCLUSIVE, so a Sept 3-5 offsite is submitted with end.date = Sept 6.
// Skip that conversion and the final day silently vanishes from the calendar.

export function localTimeZone() {
  return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
}

/** Add days to a YYYY-MM-DD string. UTC math, so DST can't shift the result. */
export function addDays(isoDate, n) {
  const [y, m, d] = isoDate.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  dt.setUTCDate(dt.getUTCDate() + n);
  return dt.toISOString().slice(0, 10);
}

/** YYYY-MM-DD out of anything date-ish the model might return. */
export function datePart(value) {
  const match = String(value ?? "").match(/^(\d{4})-(\d{2})-(\d{2})/);
  return match ? match[0] : new Date().toISOString().slice(0, 10);
}

/**
 * Normalise a model-supplied timestamp to naive local `YYYY-MM-DDTHH:MM:SS`.
 * We deliberately strip any trailing Z or ±offset: the model is told to report
 * wall-clock time in the user's zone, and we pass that zone alongside. Keeping
 * a stray "Z" would re-interpret 7:30pm local as 7:30pm UTC.
 */
export function normalizeLocalDateTime(value) {
  const raw = String(value ?? "").trim();
  const match = raw.match(/^(\d{4}-\d{2}-\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?/);
  if (!match) return `${datePart(raw)}T09:00:00`;
  const [, date, hh, mm, ss] = match;
  return `${date}T${hh}:${mm}:${ss ?? "00"}`;
}

/** Shift a naive local datetime by whole minutes. */
export function addMinutes(localDateTime, minutes) {
  const [date, time] = normalizeLocalDateTime(localDateTime).split("T");
  const [y, mo, d] = date.split("-").map(Number);
  const [h, mi, s] = time.split(":").map(Number);
  const dt = new Date(Date.UTC(y, mo - 1, d, h, mi, s));
  dt.setUTCMinutes(dt.getUTCMinutes() + minutes);
  return dt.toISOString().slice(0, 19);
}

/**
 * Build the `start`/`end` pair for the Google Calendar API.
 * Timed events send naive local time plus an explicit IANA zone, which is what
 * Calendar expects when the string carries no offset.
 */
export function toCalendarTimes(event, timeZone = localTimeZone()) {
  if (event.all_day) {
    const startDate = datePart(event.start);
    const lastDay = datePart(event.end || event.start);
    const endDate = addDays(lastDay < startDate ? startDate : lastDay, 1); // exclusive
    return { start: { date: startDate }, end: { date: endDate } };
  }

  const start = normalizeLocalDateTime(event.start);
  let end = event.end ? normalizeLocalDateTime(event.end) : addMinutes(start, 60);
  if (end <= start) end = addMinutes(start, 60); // a zero/negative span is rejected by the API
  return {
    start: { dateTime: start, timeZone },
    end: { dateTime: end, timeZone },
  };
}

/**
 * The inverse of toCalendarTimes: Google's start/end pair back into the naive
 * shape the review card edits. The exclusive end-date rule runs backwards here
 * — Google's Sept 6 is a Sept 5 last day — and getting *this* direction wrong
 * is what silently shortens an event by a day every time it's opened and saved.
 *
 * The offset on a timed event is dropped rather than converted. Every event
 * this extension writes goes out as naive local time plus an explicit zone, so
 * the wall-clock Google echoes back is the one that was meant; re-reading it
 * through the viewer's current zone would move the time on anyone who has
 * since travelled.
 */
export function fromCalendarTimes(start, end) {
  if (start?.date) {
    const startDate = datePart(start.date);
    const lastDay = end?.date ? addDays(datePart(end.date), -1) : startDate;
    return { all_day: true, start: startDate, end: lastDay < startDate ? startDate : lastDay };
  }
  const from = normalizeLocalDateTime(start?.dateTime);
  const to = end?.dateTime ? normalizeLocalDateTime(end.dateTime) : addMinutes(from, 60);
  return { all_day: false, start: from, end: to };
}

/** The `dates=` parameter for a prefilled calendar.google.com/render URL. */
export function toTemplateDates(event) {
  const strip = (s) => s.replace(/[-:]/g, "");
  if (event.all_day) {
    const startDate = datePart(event.start);
    const lastDay = datePart(event.end || event.start);
    const endDate = addDays(lastDay < startDate ? startDate : lastDay, 1); // exclusive here too
    return `${strip(startDate)}/${strip(endDate)}`;
  }
  const { start, end } = toCalendarTimes(event);
  return `${strip(start.dateTime)}/${strip(end.dateTime)}`;
}

/** Value for an <input type="datetime-local"> / <input type="date"> field. */
export function toInputValue(event, field) {
  const value = field === "end" ? event.end || event.start : event.start;
  return event.all_day ? datePart(value) : normalizeLocalDateTime(value).slice(0, 16);
}

/** Human-facing summary used on the review cards. */
export function describeWhen(event, timeZone = localTimeZone()) {
  try {
    if (event.all_day) {
      const start = datePart(event.start);
      const last = datePart(event.end || event.start);
      const fmt = (d) =>
        new Date(`${d}T12:00:00Z`).toLocaleDateString(undefined, {
          weekday: "short",
          month: "short",
          day: "numeric",
          timeZone: "UTC",
        });
      return start === last ? `${fmt(start)} · all day` : `${fmt(start)} – ${fmt(last)} · all day`;
    }
    const { start, end } = toCalendarTimes(event, timeZone);
    const s = new Date(`${start.dateTime}Z`);
    const e = new Date(`${end.dateTime}Z`);
    const day = s.toLocaleDateString(undefined, {
      weekday: "short",
      month: "short",
      day: "numeric",
      timeZone: "UTC",
    });
    const t = (d) =>
      d.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit", timeZone: "UTC" });
    return `${day} · ${t(s)} – ${t(e)}`;
  } catch {
    return `${event.start ?? "?"} – ${event.end ?? "?"}`;
  }
}
