// Repeating events. The model reports recurrence as an RFC 5545 RRULE string,
// which is also exactly what the Google Calendar API and the prefilled
// calendar.google.com/render URL take — so the job here is validation and
// normalisation, not translation.
//
// Two rules are easy to get wrong and impossible to notice afterwards:
//
//  * COUNT and UNTIL must never both appear. RFC 5545 forbids it and Google
//    rejects the insert outright.
//  * For a timed event, UNTIL must be UTC (`...T235959Z`). The model reports
//    wall-clock local time everywhere else, so a local UNTIL would silently
//    clip the last occurrence in a zone ahead of UTC. We keep only the date and
//    pin it to the end of that UTC day, which covers the final occurrence in
//    every zone without ever reaching the next one.

const FREQS = ["DAILY", "WEEKLY", "MONTHLY", "YEARLY"];
const DAYS = ["SU", "MO", "TU", "WE", "TH", "FR", "SA"];
const DAY_NAMES = {
  SU: "Sunday", MO: "Monday", TU: "Tuesday", WE: "Wednesday",
  TH: "Thursday", FR: "Friday", SA: "Saturday",
};
const DAY_SHORT = { SU: "Sun", MO: "Mon", TU: "Tue", WE: "Wed", TH: "Thu", FR: "Fri", SA: "Sat" };

// Everything else in an RRULE (BYHOUR, BYWEEKNO, RSCALE…) is dropped rather
// than passed through: unrecognised parts we can't describe on the review card
// would be repeating something the user was never shown.
const KEEP = ["FREQ", "INTERVAL", "COUNT", "UNTIL", "BYDAY", "BYMONTHDAY", "BYMONTH", "BYSETPOS", "WKST"];

const dateOf = (value) => String(value ?? "").slice(0, 10);
const compact = (isoDate) => isoDate.replace(/-/g, "");

/** Weekday token (MO, TU…) for a YYYY-MM-DD date. UTC math, so no DST drift. */
export function weekdayCode(isoDate) {
  const [y, m, d] = dateOf(isoDate).split("-").map(Number);
  if (!y || !m || !d) return "MO";
  return DAYS[new Date(Date.UTC(y, m - 1, d)).getUTCDay()];
}

/** Day of the month, for the "Monthly on day 15" preset. */
export function monthDay(isoDate) {
  return Number(dateOf(isoDate).slice(8, 10)) || 1;
}

function parseParts(raw) {
  // The model is asked for one RRULE line, but tolerate the shapes it drifts
  // into: a leading RRULE:, a DTSTART line stuck on the front, lowercase keys.
  const line = String(raw ?? "")
    .split(/[\r\n]+/)
    .map((s) => s.trim())
    .filter(Boolean)
    .find((s) => /FREQ=/i.test(s));
  if (!line) return null;

  const parts = new Map();
  for (const chunk of line.replace(/^RRULE:/i, "").split(";")) {
    const [key, ...rest] = chunk.split("=");
    if (!key || !rest.length) continue;
    parts.set(key.trim().toUpperCase(), rest.join("=").trim().toUpperCase());
  }
  return parts;
}

function cleanUntil(value, event) {
  const match = String(value).match(/^(\d{4})(\d{2})(\d{2})/) || String(value).match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!match) return "";
  const [, y, m, d] = match;
  const day = `${y}-${m}-${d}`;
  if (event?.start && day < dateOf(event.start)) return ""; // ends before it begins
  // All-day series take a bare date; timed ones must end on a UTC instant.
  return event?.all_day ? `${y}${m}${d}` : `${y}${m}${d}T235959Z`;
}

/**
 * Validate and normalise whatever the model (or a preset) produced into a rule
 * Google will accept, or "" when there's nothing usable. Anything unparseable
 * becomes a one-off event rather than a failed insert — the times are still
 * right, and a missed repeat is visible in a way a rejected save is not.
 */
export function normalizeRule(raw, event = {}) {
  const parts = parseParts(raw);
  if (!parts) return "";

  const freq = parts.get("FREQ");
  if (!FREQS.includes(freq)) return "";

  const out = [`FREQ=${freq}`];

  const interval = Number(parts.get("INTERVAL"));
  if (Number.isInteger(interval) && interval > 1) out.push(`INTERVAL=${interval}`);

  if (parts.has("BYDAY")) {
    const days = parts
      .get("BYDAY")
      .split(",")
      .map((token) => token.trim())
      .filter((token) => /^[+-]?\d{0,2}(SU|MO|TU|WE|TH|FR|SA)$/.test(token));
    if (days.length) out.push(`BYDAY=${days.join(",")}`);
  }

  for (const key of ["BYMONTHDAY", "BYMONTH", "BYSETPOS"]) {
    if (!parts.has(key)) continue;
    const nums = parts
      .get(key)
      .split(",")
      .map((n) => Number(n.trim()))
      .filter((n) => Number.isInteger(n) && n !== 0);
    if (nums.length) out.push(`${key}=${nums.join(",")}`);
  }

  // UNTIL wins over COUNT when the model supplies both — a stated end date is
  // the thing the source actually said, where a count is usually inferred.
  const until = parts.has("UNTIL") ? cleanUntil(parts.get("UNTIL"), event) : "";
  const count = Number(parts.get("COUNT"));
  if (until) out.push(`UNTIL=${until}`);
  else if (Number.isInteger(count) && count > 1) out.push(`COUNT=${count}`);

  if (DAYS.includes(parts.get("WKST"))) out.push(`WKST=${parts.get("WKST")}`);

  return `RRULE:${out.join(";")}`;
}

/** The parts of a normalised rule, as a plain object. */
export function ruleParts(rule) {
  const parts = parseParts(rule);
  return parts ? Object.fromEntries(parts) : {};
}

/** YYYY-MM-DD the series ends on, or "" for a rule that runs forever. */
export function untilDate(rule) {
  const until = ruleParts(rule).UNTIL ?? "";
  const match = until.match(/^(\d{4})(\d{2})(\d{2})/);
  return match ? `${match[1]}-${match[2]}-${match[3]}` : "";
}

/**
 * Set or clear the end date of a series. An empty date means "no end", which
 * also clears any COUNT — the two express the same thing and the UI only ever
 * offers the date.
 */
export function withUntil(rule, isoDate, event = {}) {
  if (!rule) return "";
  const kept = Object.entries(ruleParts(rule))
    .filter(([key]) => KEEP.includes(key) && key !== "UNTIL" && key !== "COUNT")
    .map(([key, value]) => `${key}=${value}`);
  const until = isoDate ? cleanUntil(compact(isoDate), event) : "";
  return `RRULE:${[...kept, ...(until ? [`UNTIL=${until}`] : [])].join(";")}`;
}

/** Strip the end of a series off a rule, for comparing it against the presets. */
export function withoutEnd(rule) {
  if (!rule) return "";
  const kept = Object.entries(ruleParts(rule))
    .filter(([key]) => KEEP.includes(key) && key !== "UNTIL" && key !== "COUNT")
    .map(([key, value]) => `${key}=${value}`);
  return `RRULE:${kept.join(";")}`;
}

function joinList(items) {
  if (items.length <= 2) return items.join(" and ");
  return `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`;
}

function listDays(byday) {
  const days = byday.split(",").map((d) => DAY_SHORT[d.replace(/[+-]?\d+/, "")] ?? d);
  if (days.length === 1) return DAY_NAMES[byday.replace(/[+-]?\d+/, "")] ?? days[0];
  return joinList(days);
}

const MONTH_NAMES = [
  "January", "February", "March", "April", "May", "June",
  "July", "August", "September", "October", "November", "December",
];

const WEEKDAY_SET = "MO,TU,WE,TH,FR";

/** "first", "third", "last", "second-to-last" — BYSETPOS and ordinal-BYDAY words. */
function ordinalWord(n) {
  if (n === -1) return "last";
  const abs = Math.abs(n);
  const tens = abs % 100;
  const suffix = tens >= 11 && tens <= 13 ? "th" : ({ 1: "st", 2: "nd", 3: "rd" }[abs % 10] ?? "th");
  const word = { 1: "first", 2: "second", 3: "third", 4: "fourth", 5: "fifth" }[abs] ?? `${abs}${suffix}`;
  return n < 0 ? `${word}-to-last` : word;
}

/** "1MO" → { ord: 1, day: "MO" }; "MO" → { ord: null, day: "MO" }. */
function parseDayToken(token) {
  const match = token.match(/^([+-]?\d{1,2})?(SU|MO|TU|WE|TH|FR|SA)$/);
  return match ? { ord: match[1] ? Number(match[1]) : null, day: match[2] } : null;
}

/** Comma list → integers, dropping anything that isn't one. */
function numberList(value) {
  return String(value ?? "")
    .split(",")
    .map(Number)
    .filter((n) => Number.isInteger(n) && n !== 0);
}

/** "day 15", "day 1 and 15", "the last day" — BYMONTHDAY in words. */
function monthdayPhrase(days) {
  if (days.every((n) => n > 0)) return `day ${joinList(days.map(String))}`;
  return joinList(days.map((n) => (n > 0 ? `day ${n}` : `the ${ordinalWord(n)} day`)));
}

function formatDay(isoDate) {
  return new Date(`${isoDate}T12:00:00Z`).toLocaleDateString(undefined, {
    month: "short",
    day: "numeric",
    year: "numeric",
    timeZone: "UTC",
  });
}

/**
 * Plain-English summary of a rule, for the review card and History. This is
 * what someone reads instead of the rule itself, so it has to stay honest
 * about every part we actually send — BYSETPOS, ordinal weekdays ("1MO"), and
 * BYMONTH included, or the calendar would repeat on days the user was never
 * shown ("Monthly on Monday" that actually means only the first Monday).
 */
export function describeRule(rule) {
  const parts = ruleParts(rule);
  const freq = parts.FREQ;
  if (!FREQS.includes(freq)) return "";

  const every = Number(parts.INTERVAL) > 1 ? Number(parts.INTERVAL) : 1;
  const unit = { DAILY: "day", WEEKLY: "week", MONTHLY: "month", YEARLY: "year" }[freq];

  let text;
  if (every > 1) text = `Every ${every} ${unit}s`;
  else text = { DAILY: "Daily", WEEKLY: "Weekly", MONTHLY: "Monthly", YEARLY: "Annually" }[freq];

  const tokens = (parts.BYDAY ?? "").split(",").filter(Boolean).map(parseDayToken).filter(Boolean);
  const setpos = numberList(parts.BYSETPOS);
  const months = numberList(parts.BYMONTH).filter((m) => m >= 1 && m <= 12);
  const monthdays = numberList(parts.BYMONTHDAY);

  // A yearly rule pinning one month and one day is just a date; read it as one.
  const yearlyDate =
    freq === "YEARLY" && !tokens.length && months.length === 1 && monthdays.length === 1 && monthdays[0] > 0;

  if (yearlyDate) text += ` on ${MONTH_NAMES[months[0] - 1]} ${monthdays[0]}`;
  else if (months.length) text += ` in ${joinList(months.map((m) => MONTH_NAMES[m - 1]))}`;

  if (tokens.length) {
    if (setpos.length) {
      // BYSETPOS picks occurrences out of the BYDAY set: "the first Monday",
      // "the last weekday" of each period.
      const group =
        parts.BYDAY === WEEKDAY_SET ? "weekday"
        : tokens.length === 1 ? DAY_NAMES[tokens[0].day]
        : listDays(parts.BYDAY);
      text += ` on the ${joinList(setpos.map(ordinalWord))} ${group}`;
    } else if (tokens.some((t) => t.ord !== null)) {
      // An ordinal prefix ("1MO") says the same thing inline.
      text += ` on the ${joinList(
        tokens.map((t) => (t.ord === null ? DAY_NAMES[t.day] : `${ordinalWord(t.ord)} ${DAY_NAMES[t.day]}`))
      )}`;
    } else if (freq === "WEEKLY" && parts.BYDAY === WEEKDAY_SET && every === 1) {
      text = "Every weekday";
    } else {
      text += ` on ${listDays(parts.BYDAY)}`;
    }
  } else {
    if (!yearlyDate && monthdays.length) text += ` on ${monthdayPhrase(monthdays)}`;
    // BYSETPOS with no BYDAY set filters whatever dates the other parts
    // matched — rare, but sent, so said.
    if (setpos.length) text += `, ${joinList(setpos.map(ordinalWord))} occurrence only`;
  }

  const until = untilDate(rule);
  if (until) text += `, until ${formatDay(until)}`;
  else if (Number(parts.COUNT) > 1) text += `, ${Number(parts.COUNT)} times`;

  return text;
}

/**
 * The repeat choices offered on a review card. Anchored to the event's own
 * start date, the way Google Calendar's own picker is — "Weekly on Tuesday"
 * means the Tuesday this event starts on.
 */
export function presetsFor(event = {}) {
  const day = weekdayCode(event.start);
  return [
    { rule: "", label: "Does not repeat" },
    { rule: "RRULE:FREQ=DAILY", label: "Daily" },
    { rule: `RRULE:FREQ=WEEKLY;BYDAY=${day}`, label: `Weekly on ${DAY_NAMES[day]}` },
    { rule: "RRULE:FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR", label: "Every weekday (Mon–Fri)" },
    { rule: `RRULE:FREQ=MONTHLY;BYMONTHDAY=${monthDay(event.start)}`, label: `Monthly on day ${monthDay(event.start)}` },
    { rule: "RRULE:FREQ=YEARLY", label: "Annually" },
  ];
}
