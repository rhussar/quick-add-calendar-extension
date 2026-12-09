import { MODEL, preflight, actualCost } from "./cost.js";
import { normalizeRule } from "./recurrence.js";

export const MAX_TOKENS = 8000;

// Stable across every request, so it stays a cacheable prefix. Anything that
// changes per-request — the clock, the timezone — goes in the user turn instead;
// a timestamp up here would invalidate the cache on every single call.
export const EXTRACTION_INSTRUCTIONS = `You pull calendar events out of whatever a person hands you: pasted text, a PDF, or a screenshot of an email, flyer, ticket, or schedule.

Return every distinct event you find. A conference agenda or class syllabus legitimately holds many; a dinner invitation holds one; a page with no event at all holds none, and an empty list is the right answer there.

Fields:

- title — what the person would want to read on their calendar. Short and specific: "Dentist — Dr. Alvarez", not "Appointment". Leave out marketing filler.
- start / end — see the timing rules below.
- all_day — true when the source gives a date but no clock time, or explicitly spans whole days.
- location — somewhere a map could find: venue name and address, or the meeting URL for something virtual. Empty string when the source doesn't say.
- recurrence — an RFC 5545 RRULE when the source describes something that repeats ("every Tuesday and Thursday", "weekly through Oct 26", "first Monday of the month"), and an empty string otherwise. Details below.
- description — the details worth keeping: agenda, dress code, confirmation or seat numbers, dial-in details, who else is coming, what to bring. Empty string when the other fields already carry everything. Don't restate the title.
- shows_as — whether this should block time on the person's calendar. Answer "busy" or "free" only when the source actually settles it. A holiday, a birthday, a bin collection, "registration closes Friday", an open house you can drop into, anything marked optional — these occupy no part of anyone's day, and they are "free". An appointment, a shift, a booked table, a flight, a class you have to be at are "busy". Empty string otherwise, and that is the answer most of the time: an empty one lets the default stand — a whole-day thing shows as free, something with a clock time shows as busy — and that default is right far more often than a guess would be. Answer only when the source gives you the reason.
- needs_meet — whether to put a video call on the event. True whenever the source asks for one in words: "Google Meet", "add a Meet", "over Meet", "video call", "let's do a video chat" — someone who names it is asking for it, and that is the clearest true there is. True as well when the event is plainly a meeting that will happen over video without a link to join it by: a remote call, a 1:1 with someone in another city, an interview described as virtual or as a phone screen. False for anything with a real place to be, and false for anything that isn't a meeting at all — a dinner, a flight, a lecture, a deadline. False too whenever the source already carries a joining link of its own, a Meet link included: that link belongs in location or description, and standing a second room up beside it sends people to the wrong one. A true creates a call and says on screen that it did, so a wrong true costs someone a link to go and delete — when the source neither names a video call nor plainly describes one, false.
- confidence — about whether the date you landed on is actually settled, not about how much work it took to get there. "high" when the source states the date outright, and equally when it gives a relative phrase you can resolve exactly against the current date — "tomorrow", "tn", "next Wednesday" are all settled once you know today, so they are high, with one exception noted in the timing rules. "medium" only when the date could genuinely land in two places: a year the source never states, a weekday that contradicts its own date, "sometime next week", or "next Wednesday" said on a Wednesday. "low" when the source doesn't really give a date and you inferred one. This drives a warning badge on the review screen, so keep it for dates that are worth a second look — flagging one you are sure of just teaches people to ignore the flag.
- time_confidence — the same idea, but about the clock time rather than the date, and only meaningful when all_day is false. "high" when the source states an explicit time ("3pm", "15:00", "at noon"). "medium" when it only names a part of the day — "tonight", "Friday evening", "tomorrow morning" — so the hour was picked to fit that phrase rather than read outright. "low" when the source gives no time at all and one was invented outright. Ignore this field's badge-worthiness for an all-day event; there's no clock time to question.

Timing rules:

- The user turn carries the current date, time, weekday, and IANA timezone. Treat that as ground truth. Resolving a phrase against a clock you have been given is arithmetic, not guesswork — work the date out, commit to it, and never ask the reader to supply or confirm what day it is.
- "Tomorrow" is the day after the current date. "Tonight" is the current date, in the evening.
- People type these short, and every one of them means what it looks like. Tomorrow: "tm", "tmw", "tmr", "tmrw", "tomo", "2moro". Tonight: "tn", "tnite", "tonite", "2nite" — "tn" is always this, in any casing, even though it also happens to be Tennessee's postal abbreviation; nothing here is ever about a US state. Today: "td", "tdy". Beyond those, "eod" is late on the current day, "eow" is the end of the current work week, "wknd" is the coming weekend, "nxt wk" is next week, and clipped weekday names ("mon", "tues", "weds", "thur", "thurs", "sat", "sun") mean the weekday they abbreviate.
- "Next Wednesday" is the soonest Wednesday from the current date looking forward — not the one in the week after that. The same goes for "this Wednesday" and for every other weekday.
- The one case to flag: when the current day already is that weekday. "This Wednesday" then means today, and "next Wednesday" means seven days out. Resolve it that way, but give that event confidence "medium" — someone saying "next Wednesday" on a Wednesday could plausibly have meant either, and it is the rare date genuinely worth a second look.
- Report wall-clock time in the user's timezone, formatted YYYY-MM-DDTHH:MM:SS, with no trailing "Z" and no offset. When the source states a different timezone, convert into the user's.
- For all-day events use YYYY-MM-DD for both start and end, and set end to the LAST day the event covers. An offsite running Sept 3-5 ends 2026-09-05.
- Given a start time but no end, choose a duration that fits the kind of event: an hour for a meeting or a meal, two for a film or concert, the stated duration for a flight.
- When a phrase names a part of the day but no clock time — "tonight", "tomorrow morning", "Friday evening" — pick an hour that actually fits it, rather than falling back on the start of the day.

Recurrence rules:

- start and end always describe the FIRST occurrence, never the whole span. A class meeting Tuesdays and Thursdays 10:05-11:25 from Aug 31 to Oct 26 starts on the first Tuesday or Thursday on or after Aug 31, ends the same morning at 11:25, and carries the repetition in recurrence.
- Write one RRULE line, no DTSTART and no newlines: "RRULE:FREQ=WEEKLY;BYDAY=TU,TH;UNTIL=20261026". Supported parts are FREQ (DAILY, WEEKLY, MONTHLY, YEARLY), INTERVAL, BYDAY, BYMONTHDAY, BYMONTH, BYSETPOS, and one of UNTIL or COUNT — never both.
- UNTIL is the last date the series runs, written YYYYMMDD.
- Use recurrence only for a genuinely repeating event. A handful of separately-dated sessions with different topics or times are distinct events; list them individually.
- Don't also spell the repetition out in description — recurrence carries it.

- A year is often missing. Prefer the reading that places the event in the near future rather than the recent past, unless the source is clearly describing something that already happened.

Work only from what you were given. When a field isn't in the source, leave it empty rather than inventing something plausible — a blank location is far more useful than a confidently wrong address.`;

export const EVENT_SCHEMA = {
  type: "object",
  properties: {
    events: {
      type: "array",
      items: {
        type: "object",
        properties: {
          title: { type: "string" },
          start: { type: "string" },
          end: { type: "string" },
          all_day: { type: "boolean" },
          location: { type: "string" },
          recurrence: { type: "string" },
          description: { type: "string" },
          shows_as: { type: "string", enum: ["", "busy", "free"] },
          needs_meet: { type: "boolean" },
          confidence: { type: "string", enum: ["high", "medium", "low"] },
          time_confidence: { type: "string", enum: ["high", "medium", "low"] },
        },
        required: [
          "title",
          "start",
          "end",
          "all_day",
          "location",
          "recurrence",
          "description",
          "shows_as",
          "needs_meet",
          "confidence",
          "time_confidence",
        ],
        additionalProperties: false,
      },
    },
  },
  required: ["events"],
  additionalProperties: false,
};

/**
 * Assemble the user turn. Documents and images go first, then the text —
 * Anthropic's guidance for document blocks, and it reads better for vision too.
 */
export function buildContent({ text = "", files = [], now, timeZone }) {
  const content = [];

  for (const file of files) {
    if (file.kind === "pdf") {
      content.push({
        type: "document",
        source: { type: "base64", media_type: "application/pdf", data: file.base64 },
      });
    } else if (file.kind === "image") {
      content.push({
        type: "image",
        source: { type: "base64", media_type: file.mediaType, data: file.base64 },
      });
    }
  }

  const header =
    `Current date and time: ${now}\n` +
    `Timezone: ${timeZone}\n\n` +
    (content.length
      ? "Pull the events out of the attached file(s)"
      : "Pull the events out of the text below");
  const body = text.trim() ? `${header}, plus this text:\n\n${text.trim()}` : `${header}.`;
  content.push({ type: "text", text: body });

  return content;
}

/**
 * One extracted event, in the shape the rest of the extension speaks.
 *
 * The model answers in plain words — "free", "needs a video call" — because
 * that is what it can be asked for reliably. Google's vocabulary is
 * `transparency` and `conferenceData`, and the review card edits Google's. The
 * translation happens once, here, rather than being repeated by every screen
 * that touches an event.
 *
 * An empty shows_as stays empty rather than being resolved to a value: empty
 * is what lets insertEvent apply its own rule — all-day free, timed busy — and
 * what keeps the card's More section closed, since nothing surprising was
 * decided. Filling it in here would throw that distinction away at the one
 * point it is still known.
 */
export function normalizeEvent(event) {
  return {
    ...event,
    recurrence: normalizeRule(event.recurrence, event),
    transparency:
      event.shows_as === "free" ? "transparent" : event.shows_as === "busy" ? "opaque" : "",
    conference: Boolean(event.needs_meet),
  };
}

/** The first text block — not content[0], which is a thinking block when thinking runs. */
function firstTextBlock(content) {
  return content.find((block) => block.type === "text")?.text ?? "";
}

/**
 * Count, gate, then extract. Throws OverBudgetError before spending anything if
 * the request would breach the cap.
 */
export async function extractEvents({
  client,
  inputs,
  effort = "medium",
  capUSD,
  pageCount,
  onProgress = () => {},
}) {
  const system = [{ type: "text", text: EXTRACTION_INSTRUCTIONS }];
  const messages = [{ role: "user", content: buildContent(inputs) }];

  // Two uploads of the same document, so two waits worth naming: an attachment
  // large enough to be slow is large enough that a silent spinner looks stuck.
  onProgress("Measuring size and cost…");
  const { inputTokens, estimate } = await preflight({
    client,
    system,
    messages,
    maxTokens: MAX_TOKENS,
    capUSD,
    pageCount,
  });

  // The reading stage is the long one; the popup rotates through a set of
  // phrases for it (see phrases.js), so it's flagged rather than worded here.
  onProgress({ id: "reading", message: "Reading it over…" });
  const response = await client.messages.create({
    model: MODEL,
    max_tokens: MAX_TOKENS,
    thinking: { type: "adaptive" },
    output_config: { effort, format: { type: "json_schema", schema: EVENT_SCHEMA } },
    system,
    messages,
  });

  // A policy decline returns HTTP 200 with empty content, so this has to be
  // checked before touching content — otherwise it reads as an empty result.
  if (response.stop_reason === "refusal") {
    throw new Error(
      "The model declined to process this content. Try rephrasing, or extract the event details by hand."
    );
  }
  if (response.stop_reason === "max_tokens") {
    throw new Error(
      "The response was cut off before it finished. This usually means too many events at once — try a smaller page range or fewer files."
    );
  }

  const raw = firstTextBlock(response.content);
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`The response wasn't valid JSON: ${raw.slice(0, 200)}`);
  }

  // Normalise here rather than at insert time, so every later stage — the
  // review card, the template URL, History — sees a rule Google will accept or
  // no rule at all, and never a half-parsed one.
  const events = (Array.isArray(parsed.events) ? parsed.events : []).map(normalizeEvent);

  return {
    events,
    inputTokens,
    estimate,
    cost: actualCost(response.usage),
    usage: response.usage,
  };
}
