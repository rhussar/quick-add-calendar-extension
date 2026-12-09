// What the spinner says while the model is reading. This is the one wait that
// can run a while — a fat PDF is a minute or two — and a fixed line goes stale
// fast, so the popup cycles through these. Light, calendar-flavoured, and none
// of them name the model: the product is the calendar, not the plumbing.

export const READING_PHRASES = [
  "Squinting at the fine print…",
  "Hunting for dates…",
  "Reading between the lines…",
  "Sorting the AMs from the PMs…",
  "Working out which Tuesday…",
  "Finding the where and the when…",
  "Turning words into calendar squares…",
  "Sniffing out the start time…",
  "Chasing down the end time…",
  "Consulting the calendar gnomes…",
  "Translating “next Thursday”…",
  "Wrangling time zones…",
  "Circling the important bits…",
  "Asking nicely for the details…",
  "Reading it twice to be sure…",
  "Herding events into rows…",
  "Counting the days…",
  "Untangling the who, what, when…",
  "Decoding the invite…",
  "Sifting through the small print…",
];

/** How often the popup swaps to the next phrase. */
export const PHRASE_MS = 3500;

// What the empty input box suggests before anyone's typed anything. The box
// accepts typed text, pasted text, screenshots, and PDFs — one static line
// can't say all of that without turning into a paragraph, so it cycles
// through examples instead, one per input kind.

// The line that always shows first: the whole app in one sentence, for the
// open where someone is still working out what this is. The shuffled examples
// below take over from the second beat.
export const PLACEHOLDER_LEAD = "Paste an email or drop a file — we'll add the events to your calendar";

export const PLACEHOLDER_EXAMPLES = [
  "Drag any file, image, or PDF onto this box",
  "Copy a text conversation about plans and drop it here",
  "Paste an email thread — we'll pull out the details",
  "📸 Paste a screenshot of an invite",
  "📄 Drop in a PDF itinerary or ticket",
];

/** How often the empty input box swaps to the next placeholder example. */
export const PLACEHOLDER_MS = 7000;

/** How long the cross-fade between placeholder examples takes, each way. */
export const PLACEHOLDER_FADE_MS = 250;

/**
 * A fresh shuffle each run so the same three don't lead every time. Fisher–
 * Yates; returns a new array.
 */
export function shufflePhrases(list = READING_PHRASES) {
  const out = [...list];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}
