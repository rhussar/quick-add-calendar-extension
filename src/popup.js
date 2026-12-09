import { toBase64 } from "./base64.js";
import { downscaleImage } from "./image.js";
import { MAX_UPLOAD_BYTES, MAX_HOSTED_BODY_BYTES, MAX_PDF_PAGES, DEFAULT_CAP_USD, formatUSD } from "./cost.js";
import { localTimeZone, toInputValue, datePart, normalizeLocalDateTime } from "./datetime.js";
import { loadSettings, saveSettings, spendTotals, applyPrefs, hasConsented, isCalTipOpen, CONSENT_VERSION } from "./settings.js";
import { loadHistory, summarize } from "./history.js";
import {
  shufflePhrases,
  PHRASE_MS,
  PLACEHOLDER_LEAD,
  PLACEHOLDER_EXAMPLES,
  PLACEHOLDER_MS,
  PLACEHOLDER_FADE_MS,
} from "./phrases.js";
import { presetsFor, normalizeRule, withUntil, withoutEnd, untilDate, describeRule } from "./recurrence.js";
import { forgetCalendars } from "./calendar.js";
import { accounts, disconnectAccount, clientConfigured, calendarName } from "./google-auth.js";

const $ = (id) => document.getElementById(id);
const SCREENS = ["welcome", "how", "how2", "how3", "consent", "mode", "credits", "quote", "setup", "input", "budget", "review", "done", "busy", "error", "settings", "history", "account", "purchases", "share", "edit"];

// Whether events write straight to a calendar depends on a Google account
// being connected, which can change while the popup is open — so it's state
// fetched from the worker, not a constant. Until it arrives (or with no
// account connected) we hand off to a prefilled Google Calendar tab; that tab
// takes focus, which destroys the popup, so the user never sees the result
// screen — everything they need to know has to be said before they click.
let targetInfo = null; // { connected, targets: [{accountSub, email, calendarId, summary}], defaultKey }
let chosenTargetKey = ""; // review-screen override; "" means the default

async function refreshTargets({ refresh = false } = {}) {
  let info;
  try {
    info = await chrome.runtime.sendMessage({ type: "getTargets", refresh });
  } catch {
    // Worker mid-restart; the template fallback still works.
  }
  targetInfo = info ?? { connected: false, targets: [], defaultKey: "" };
  if (screen === "review") renderTargetRow();
  return targetInfo;
}

const state = {
  files: [], // { id, name, kind, mediaType, bytes, pageCount? }
  events: [],
  budget: null,
  quote: null, // the server's price for this input, awaiting a yes
};

/**
 * The PDF helpers, loaded the first time a PDF shows up. pdf-lib is ~420 KB of
 * what used to be a ~490 KB popup, parsed on every open whether or not a PDF was
 * anywhere near it; the build splits pdf.js into its own chunk so it arrives on
 * demand instead. The promise is kept, so a second PDF — or the slice at send
 * time — reuses the module rather than asking again. A failed load is not kept:
 * caching the rejection would break every PDF for the rest of the popup's life
 * over one bad moment.
 */
let pdfModule = null;
const pdfTools = () =>
  (pdfModule ??= import("./pdf.js").catch((err) => {
    pdfModule = null;
    throw err;
  }));

let port = connect();
let screen = null;
refreshTargets();
let pending = null; // "extract" | "add" — what the busy screen is waiting on

// The page range the last extraction was sent with. A credit quote (or an
// over-budget estimate) answers that exact request, so accepting it has to
// carry the same trim — without this, a trimmed >100-page PDF is re-sent
// whole, bounces off the page-limit check, and the accept leads nowhere.
let sentRange = null;

function connect() {
  const p = chrome.runtime.connect({ name: "calendar-extension" });
  p.onMessage.addListener(onMessage);
  p.onDisconnect.addListener(() => {
    port = null;
    // A disconnect while waiting means the worker went away mid-request — the
    // reply is never coming. Without this the spinner runs forever with no way
    // out but closing the popup, and a History change is stuck on "Removing…".
    const lost = "Lost contact with the extension's background process.";
    if (historyBusy) recoverHistory(lost);
    else if (opening || editBusy) recoverEdit(lost);
    else if (pending === "add" && screen === "review") recoverAdd(lost);
    else if (screen === "busy") recover();
  });
  return p;
}

/**
 * The worker died mid-request. If it got as far as stashing a result then the
 * answer is already paid for and sitting in session storage — show that rather
 * than an error. Only for extractions: a half-finished add would re-offer
 * events that may already be on the calendar.
 */
async function recover() {
  const { lastResult } = pending === "extract" ? await chrome.storage.session.get("lastResult") : {};
  if (screen !== "busy") return; // something else already moved us along

  if (lastResult?.events?.length && Date.now() - lastResult.at < 10 * 60 * 1000) {
    state.events = lastResult.events;
    renderReview(lastResult);
    return;
  }
  showError(
    "Lost contact with the extension's background process before it finished. Try again — " +
      "with a big PDF, trimming to the pages that carry the dates makes this much less likely."
  );
}

/**
 * The worker died part-way through a History change. Whatever it managed to
 * delete before it went is already flagged in storage, so re-reading the list
 * is both the way to unstick the buttons and the honest answer to "what's on
 * my calendar now" — no need to throw the user onto the error screen for it.
 */
async function recoverHistory(reason) {
  stopWatchdog();
  historyBusy = null;
  if (screen !== "history") return;
  await openHistory();
  historyMessage(`${reason} This list is what's on your calendar now.`, "warn");
}

/**
 * A message the worker never answers. Nothing throws, the port stays open, and
 * the reply simply never comes — which is exactly what a background process
 * running a different build of this extension looks like from in here.
 *
 * Every request the popup makes *in place* arms this. Those are the ones that
 * need it: a request behind the busy screen is covered by the disconnect
 * handler, but a row that says "Opening…" has nothing to fall back on and would
 * sit there for as long as the popup stays open.
 */
const REPLY_TIMEOUT_MS = 12_000;
let watchdog = null;

function armWatchdog() {
  clearTimeout(watchdog);
  watchdog = setTimeout(giveUpWaiting, REPLY_TIMEOUT_MS);
}

function stopWatchdog() {
  clearTimeout(watchdog);
  watchdog = null;
}

function giveUpWaiting() {
  watchdog = null;
  const reason = "The extension's background process didn't answer.";
  if (opening || editBusy) recoverEdit(reason);
  else if (historyBusy) recoverHistory(reason);
}

/**
 * The worker died while an event was being opened or saved. A read that never
 * arrived costs nothing — say so and put the list back. A write is different:
 * the PATCH may well have gone through before the worker went, so the honest
 * answer is that we don't know, and the link to Google is how to find out.
 */
function recoverEdit(reason) {
  const wasSaving = editBusy;
  const wasDeleting = editDeleting;
  stopWatchdog();
  opening = null;
  editBusy = false;
  editDeleting = false;
  $("edit-save").textContent = updateLabel();
  if (wasSaving && screen === "edit") {
    refreshEditSave();
    editMessage(
      wasDeleting
        ? `${reason} Open the event in Google Calendar to see whether it was deleted.`
        : `${reason} Open the event in Google Calendar to see whether the change went through.`,
      "warn"
    );
    return;
  }
  repaintOrigin();
  originMessage(`${reason} Nothing was changed.`, "warn");
}

function send(msg) {
  if (!port) port = connect();
  port.postMessage(msg);
}

// The Settings screen and everything one level under it — the set the header
// treats as "in Settings", and the titles those sub-screens carry.
const SUB_TITLES = {
  history: "History",
  account: "Account",
  credits: "Add credits",
  purchases: "Purchases",
  share: "Share",
};
const SETTINGS_SCREENS = new Set(["settings", ...Object.keys(SUB_TITLES)]);

// Screens that put their heading and a back arrow in the header title bar
// instead of carrying their own. Review joins the Settings family here, but
// only for the title bar — it isn't "in Settings", so the gear stays unpressed
// and available.
// Edit joins them too. Not a Settings screen though — it's reached from the
// Done screen as often as from History, so the gear stays unpressed.
// Done wears the title bar as well: the count is its heading, and the header's
// arrow is the way back into the cards — the screen's own Go back button is
// gone.
// Everything before the disclosure is agreed to: the tour plus the disclosure
// itself. These screens share one header rule — no gear.
const ONBOARDING_SCREENS = new Set(["welcome", "how", "how2", "how3", "consent"]);

const TITLED_SCREENS = new Set([...SETTINGS_SCREENS, "review", "edit", "done", ...ONBOARDING_SCREENS]);
// Except the welcome step, which keeps the product name in the band and
// carries its own heading below it — the one screen where naming the app is
// the point rather than a repetition. It stays an onboarding screen for
// everything else that follows from that (no gear, no progress bar).
TITLED_SCREENS.delete("welcome");

// The tour's headings, lifted out of the screens and into the header. Each step
// said its name twice — once in the band, once as an h2 under it — and the band
// was saying the product's name to someone three steps into being told what the
// product is. The h2s are gone from the markup; these are the same words.
const ONBOARDING_TITLES = {
  how: "Two ways to add events",
  how2: "Two ways to add events",
  how3: "Straight to your calendar",
  consent: "How this works",
};

// Review's title counts what was found, so it can't live in the static map
// above. renderReview sets it before handing over to show().
let reviewTitle = "";

// Done's title counts what actually landed, the same way. renderDone sets it.
let doneTitle = "";

// Whether there is an account for the header's account button to open. Two
// things decide whether that button shows — which screen is up, and this — and
// they're settled in different places at different times (show() on every
// navigation, renderGoogle() after an async read). Keeping the answer here and
// painting from one function stops the later of the two from undoing the other.
let hasAccount = false;

/** Show the header's account button on Settings alone, once there's an account. */
function paintAccountButton(name) {
  $("account-open").hidden = !(name === "settings" && hasAccount);
}

// The tour's two shapes. A first run opens on the welcome screen and carries on
// into the disclosure; a replay from the Account screen skips the welcome and
// stops at the last step, because the disclosure was agreed to long ago. The
// dots count whichever run is actually happening — a fixed five would promise
// the replay two steps it never shows.
const TOUR_RUNS = {
  first: ["welcome", "how", "how2", "how3", "consent"],
  replay: ["how", "how2", "how3"],
};

/**
 * The tour's progress and its way back, placed at the top of whichever step is
 * showing. Both live outside the screens — they belong to the run, not to any
 * one step — so each is moved into the step rather than copied into all five.
 */
function paintTourProgress(name) {
  const steps = TOUR_RUNS[tourReturnTo ? "replay" : "first"];
  const at = steps.indexOf(name);
  const onTour = at >= 0;

  // Two steps carry no bar. Welcome measures nothing yet — it is the invitation
  // rather than a step through anything. The disclosure is a decision, not a
  // stop on a tour, and a progress bar over it nudges toward agreeing to get
  // through. Both still count in the run: that is what puts two segments behind
  // you by the second screen, and it leaves a segment standing for the
  // disclosure that is still to come.
  const BARLESS = new Set(["welcome", "consent"]);
  $("tour-bars").hidden = !onTour || BARLESS.has(name);
  if (!onTour) return;

  // At the head of the step, directly under the title band — prepended, so it
  // is the first thing in the screen and reads as belonging to the title
  // rather than to the button row it used to sit above. `.screen` is a flex
  // column with its own gap, so the space below it needs no margin here.
  // Moved only when it isn't already where it belongs, so a re-render doesn't
  // tear it out and put it back.
  const screenEl = document.getElementById(`screen-${name}`);
  if (screenEl && $("tour-bars").parentElement !== screenEl) {
    screenEl.prepend($("tour-bars"));
  }

  // The bars are aria-hidden; this is the same fact in words.
  $("tour-progress-text").textContent = `Step ${at + 1} of ${steps.length}`;

  const track = $("tour-bars-track");
  // Rebuilt only when the run changes shape. Reusing the segments is what lets
  // the next one fill in rather than blink — a fresh element has no previous
  // colour to transition from.
  if (track.children.length !== steps.length) {
    track.replaceChildren(
      ...steps.map(() => {
        const bar = document.createElement("span");
        bar.className = "tour-bar";
        return bar;
      }),
    );
  }
  // Filled up to and including this step, so the second screen shows two.
  for (const [i, bar] of [...track.children].entries()) {
    bar.classList.toggle("is-done", i <= at);
  }
}

function show(name, busyText = "") {
  const previous = screen;
  screen = name;
  for (const s of SCREENS) $(`screen-${s}`).hidden = s !== name;
  // The discard question floats above the screens rather than inside one, so
  // it has to be closed here — otherwise it could be left hanging over a
  // screen it has nothing to do with.
  $("review-confirm").hidden = true;
  $("edit-confirm").hidden = true;
  if (name === "busy") $("busy-text").textContent = busyText;
  else stopPhrases();
  if (name === "input") startPlaceholderRotation();
  else stopPlaceholderRotation();
  // History and Account are screens inside Settings: same header treatment,
  // each with its own title.
  const inSettings = SETTINGS_SCREENS.has(name);
  const titled = TITLED_SCREENS.has(name);
  $("settings-btn").setAttribute("aria-pressed", String(inSettings));
  // The header doubles as the title bar for any screen that has one.
  $("brand-main").hidden = titled;
  $("brand-settings").hidden = !titled;
  $("brand-title").textContent =
    name === "review"
      ? reviewTitle
      : name === "done"
        ? doneTitle
        : name === "edit"
          ? editingBatch
            ? "Edit events"
            : "Edit event"
          : ONBOARDING_TITLES[name] ?? SUB_TITLES[name] ?? "Settings";
  // The tour is forward-only — nothing has wired a way back through it — so its
  // title bar is a title and nothing else. Done has nowhere to go back to
  // either: the batch is on the calendar, and the row titles are the way back
  // into any one card. Every other titled screen was reached from somewhere
  // and keeps the arrow that returns there.
  $("settings-back").hidden = ONBOARDING_SCREENS.has(name) || name === "done";
  $("settings-back").disabled = false;
  // Settings can't open over the spinner: recover() keys off screen === "busy",
  // and a worker death while settings is showing would otherwise go unnoticed.
  $("settings-btn").disabled = name === "busy";
  paintAccountButton(name);
  paintTourProgress(name);
  // The gear lives on the home screen — and on Done, where the task is over
  // and wandering into Settings loses nothing. Everywhere else it was one
  // more door on a screen that already has a job, and mid-task (review, edit)
  // a way to get lost. Hidden, not disabled: a dead-looking gear reads as
  // something broken.
  $("settings-btn").hidden = name !== "input" && name !== "done";

  // The tip belongs to the input screen alone — everywhere else it would point
  // at an icon the header has replaced with a title bar.
  if (name === "input") noteInputScreen();
  else hideCalTip();

  // The icon and product name are a "start over" shortcut, but only once a run
  // has finished. Live anywhere else it would be a one-click way to lose a
  // draft or discard events that have already been paid for.
  const home = $("brand-home");
  home.disabled = name !== "done";
  home.title = home.disabled ? "" : "Start over";

  // Focus follows the screen. Whatever was focused — usually the button that
  // caused the change — is now inside a hidden section, which leaves a keyboard
  // user with no position and a screen reader with nothing to announce. Landing
  // on the new screen's heading reads the screen out and puts Tab back at the
  // top of it. Skipped on the first render so opening the popup doesn't grab
  // focus out of nowhere.
  if (previous && previous !== name) {
    const section = $(`screen-${name}`);
    const target = section.querySelector(".head") ?? section;
    target.tabIndex = -1;
    target.focus({ preventScroll: true });
  }

  // The box is the exception, and it overrides the rule above — including on
  // the first render, which that rule skips. Pasting is why this popup opens,
  // and text pasted with nothing focused goes nowhere: the document-level
  // paste handler catches files, not text. A screen reader hears the box's own
  // label, which on this screen is the announcement worth making anyway.
  if (name === "input") $("text").focus({ preventScroll: true });
}

/* --------------------------------------------------------------- phrases -- */

// The model-reading wait gets a rotating line instead of one fixed status. The
// worker flags that stage and sends when it started; the popup keeps its own
// clock so the seconds count stays live between the worker's 20s keepalive
// ticks — which, being flagged too, are ignored while the rotation is running
// rather than jerking the text back to a stale line.
let phraseTimer = null;

function startPhrases(startedAt) {
  if (phraseTimer) return; // already rotating; a keepalive tick doesn't reset it
  const phrases = shufflePhrases();
  let i = 0;
  const paint = () => {
    const seconds = Math.round((Date.now() - startedAt) / 1000);
    // Seconds appear once the wait is long enough to want reassurance.
    const clock = seconds >= 20 ? ` (${seconds}s)` : "";
    show("busy", phrases[i % phrases.length] + clock);
    i++;
  };
  paint();
  phraseTimer = setInterval(paint, PHRASE_MS);
}

function stopPhrases() {
  if (!phraseTimer) return;
  clearInterval(phraseTimer);
  phraseTimer = null;
}

// The empty input box cycles its placeholder through examples of what it
// accepts — typed text, a pasted conversation, a screenshot, a PDF — so
// nobody has to read one crowded instruction line to learn the box takes
// more than plain text. Only ever changes the placeholder attribute, so it's
// harmless to leave running while the box holds text (the browser just
// doesn't show it). Each swap fades the old line out, swaps the text while
// it's invisible, then fades the new one in, rather than jump-cutting.
let placeholderTimer = null;

function startPlaceholderRotation() {
  if (placeholderTimer) return;
  // The lead sentence opens every time; the shuffle only decides what follows.
  const examples = [PLACEHOLDER_LEAD, ...shufflePhrases(PLACEHOLDER_EXAMPLES)];
  const textEl = $("text");
  let i = 0;
  textEl.placeholder = examples[i]; // shown immediately, no fade needed
  const swap = () => {
    textEl.classList.add("placeholder-fade");
    setTimeout(() => {
      i = (i + 1) % examples.length;
      textEl.placeholder = examples[i];
      textEl.classList.remove("placeholder-fade");
    }, PLACEHOLDER_FADE_MS);
  };
  placeholderTimer = setInterval(swap, PLACEHOLDER_MS);
}

function stopPlaceholderRotation() {
  if (!placeholderTimer) return;
  clearInterval(placeholderTimer);
  placeholderTimer = null;
  // Undo mid-fade state so the box shows its full-opacity placeholder next
  // time the input screen opens, instead of a transparent leftover.
  $("text").classList.remove("placeholder-fade");
}

/**
 * Drop the worker's saved result. Without this, leaving the review screen and
 * reopening the popup restores the same events again — there'd be no way back
 * to the input screen inside the ten-minute window.
 */
function discardStash() {
  send({ type: "discardStash" });
}

/* ---------------------------------------------------------------- files --- */

const mb = (bytes) => (bytes / 1e6).toFixed(bytes < 1e7 ? 1 : 0);
const attachedBytes = () => state.files.reduce((sum, f) => sum + f.size, 0);

/**
 * The bytes behind an attachment, by whichever route still works.
 *
 * A File is a snapshot, not a live handle: the browser records the path, the
 * size and the modification time when the file was handed over, and refuses the
 * read if any of the three has moved on since — NotFoundError while the path is
 * still empty, NotReadableError once it holds something other than what was
 * promised. A macOS screenshot produces both in turn: the drag from its
 * floating thumbnail begins before the PNG is finished, so the file is written
 * underneath a snapshot already taken of it.
 *
 * The way back is a handle rather than a snapshot. getAsFileSystemHandle gives
 * one whose getFile() returns the file as it is now, every time it is called;
 * webkitGetAsEntry is the same idea a generation older, kept because it is
 * available where the newer one isn't. Both come from the drop and are tried
 * after the File itself, which costs nothing when it works — and all of them
 * again over about a second and a half, which is what covers a file still being
 * written when it lands.
 */
const READ_ATTEMPT_WAITS = [0, 150, 450, 900];

async function readBytes(file, source) {
  // Awaited once, not per round: the drop handed this over as a promise, and it
  // resolves to the same handle however often it is asked. A rejection became a
  // null where it was captured, so there is nothing to catch here.
  const handle = (await source?.handle) ?? null;
  const entry = source?.entry?.file ? source.entry : null;

  const routes = [
    ["file", () => file],
    ...(handle ? [["handle", () => handle.getFile()]] : []),
    ...(entry ? [["entry", () => freshFile(entry)]] : []),
  ];

  const tried = [];
  let failure;

  for (const wait of READ_ATTEMPT_WAITS) {
    if (wait) await new Promise((resolve) => setTimeout(resolve, wait));

    for (const [route, open] of routes) {
      try {
        return new Uint8Array(await (await open()).arrayBuffer());
      } catch (err) {
        failure = err;
        tried.push(`${route}:${err?.name ?? "?"}`);
      }
    }
  }

  // Logged here because only this loop knows which routes existed at all: an
  // absent handle and a handle that threw look identical from the outside, and
  // that difference is the whole diagnosis.
  console.warn(`attachment read failed after ${tried.length} attempts —`, tried.join(" "));
  throw failure;
}

/** The entry's current view of the file, as a promise rather than a callback. */
const freshFile = (entry) => new Promise((resolve, reject) => entry.file(resolve, reject));

/**
 * What went wrong, in words that name the way out. NotFoundError is specific
 * enough to say why; NotReadableError covers both a file rewritten under its
 * snapshot and a folder Chrome has no access to, so it doesn't guess between
 * them — the two share the same way out anyway.
 */
function readFailure(name, err, dropped) {
  if (!dropped) return `Couldn't read ${name}.`;
  return err?.name === "NotFoundError"
    ? `Couldn't read ${name} — it moved or was still saving when it was dropped. Paste it in, or use Attach file.`
    : `Couldn't read ${name} — Chrome couldn't open it after the drop. Paste it in, or use Attach file.`;
}

function addFiles(fileList, { sources = [], dropped = false } = {}) {
  setMessage($("input-error"), "");

  for (const [index, file] of [...fileList].entries()) {
    const isPdf = file.type === "application/pdf" || /\.pdf$/i.test(file.name);
    const isImage = file.type.startsWith("image/");
    if (!isPdf && !isImage) {
      fail(`${file.name} isn't a PDF or an image.`);
      continue;
    }
    // Both caught here rather than after a slow base64 encode of something the
    // API would reject on arrival. The cap is on the whole request, so it's the
    // running total that matters, not just this one file.
    if (file.size > MAX_UPLOAD_BYTES) {
      fail(`${file.name} is ${mb(file.size)}MB — the limit is ${mb(MAX_UPLOAD_BYTES)}MB.`);
      continue;
    }
    if (attachedBytes() + file.size > MAX_UPLOAD_BYTES) {
      fail(`That would come to ${mb(attachedBytes() + file.size)}MB of attachments — the limit is ${mb(MAX_UPLOAD_BYTES)}MB in one go.`);
      continue;
    }

    const entry = {
      id: crypto.randomUUID(),
      name: file.name || (isPdf ? "document.pdf" : "screenshot.png"),
      kind: isPdf ? "pdf" : "image",
      mediaType: isPdf ? "application/pdf" : file.type || "image/png",
      size: file.size,
      bytes: null,
      pageCount: null,
    };
    state.files.push(entry);
    renderChips();

    readBytes(file, sources[index]).then(async (bytes) => {
      entry.bytes = bytes;
      if (entry.kind === "pdf") {
        try {
          entry.pageCount = await (await pdfTools()).readPageCount(entry.bytes);
        } catch (err) {
          console.warn("page count failed", entry.name, err);
          fail(`Couldn't read ${entry.name}. It may be corrupt or password-protected.`);
          removeFile(entry.id);
          return;
        }
      } else {
        // Shrink before anything downstream sees it, so the size on the chip and
        // the running total against the upload limit are both the real payload.
        const shrunk = await downscaleImage(entry.bytes, entry.mediaType);
        entry.bytes = shrunk.bytes;
        entry.mediaType = shrunk.mediaType;
        entry.size = shrunk.bytes.byteLength;
      }
      renderChips();
    }).catch((err) => {
      // The read itself failed (file moved or rewritten since the snapshot was
      // taken, gone from disk, permissions, memory). Without this the rejection
      // is unhandled, the chip says "reading…" forever, and Next keeps
      // answering "still reading a file".
      //
      // The reason is logged rather than swallowed: every one of these looks
      // identical from the outside, and a dead-end message with nothing behind
      // it is how a bug like this stays unexplained.
      console.warn("attachment read failed", entry.name, err?.name, err?.message, err);
      fail(readFailure(entry.name, err, dropped));
      removeFile(entry.id);
    });
  }
}

function removeFile(id) {
  state.files = state.files.filter((f) => f.id !== id);
  renderChips();
}

function renderChips() {
  const box = $("chips");
  box.replaceChildren();
  box.hidden = state.files.length === 0;

  for (const f of state.files) {
    const chip = document.createElement("div");
    chip.className = "chip";

    const label = document.createElement("span");
    const detail = f.pageCount ? ` · ${f.pageCount}p` : f.bytes ? "" : " · reading…";
    label.textContent = f.name + detail;
    chip.append(label);

    const x = document.createElement("button");
    x.type = "button";
    x.textContent = "×";
    x.title = `Remove ${f.name}`;
    x.addEventListener("click", () => removeFile(f.id));
    chip.append(x);

    box.append(chip);
  }
}

function fail(message) {
  setMessage($("input-error"), message, "error");
}

/* --------------------------------------------------------------- sending -- */

async function buildInputs(range) {
  const files = [];
  for (const f of state.files) {
    if (!f.bytes) continue;
    let bytes = f.bytes;
    if (f.kind === "pdf" && range) {
      ({ bytes } = await (await pdfTools()).slicePages(f.bytes, range.from, range.to));
    }
    files.push({ kind: f.kind, mediaType: f.mediaType, base64: toBase64(bytes) });
  }

  const now = new Date();
  return {
    text: $("text").value,
    files,
    now: `${normalizeLocalDateTime(
      new Date(now.getTime() - now.getTimezoneOffset() * 60000).toISOString()
    )} (${now.toLocaleDateString(undefined, { weekday: "long" })})`,
    timeZone: localTimeZone(),
  };
}

/** Total PDF pages in play — what the trim suggestion is calculated against. */
function totalPdfPages() {
  return state.files
    .filter((f) => f.kind === "pdf")
    .reduce((sum, f) => sum + (f.pageCount ?? 0), 0);
}

async function startExtract({ range = null, overrideCap = null, acceptTenths = null } = {}) {
  if (!$("text").value.trim() && state.files.length === 0) {
    fail("Add some text or a file first.");
    return;
  }
  if (state.files.some((f) => !f.bytes)) {
    fail("Still reading a file — try again in a second.");
    return;
  }

  // Hosted extraction needs a session, and the session comes from Google
  // sign-in — asked for here, at the moment it's needed, not at install.
  // After the empty-input check: Next on a blank box should say "add some
  // text first", not demand an account.
  const { mode, hostedToken } = await loadSettings();
  if (mode === "hosted" && !hostedToken) return promptSignIn();

  // The API reads at most MAX_PDF_PAGES of any one PDF. Catching that here saves
  // a slow upload of something the API was always going to refuse, and hands
  // the user the same trim control the cost cap uses.
  const pagesOf = (f) =>
    range ? Math.min(f.pageCount ?? 0, range.to - range.from + 1) : (f.pageCount ?? 0);
  const oversized = state.files.find((f) => f.kind === "pdf" && pagesOf(f) > MAX_PDF_PAGES);
  if (oversized) {
    renderPageLimit(oversized, pagesOf(oversized));
    return;
  }

  // Encoding a large PDF is the slow local step; name it so the wait reads as
  // progress rather than a hang.
  const hasPdf = state.files.some((f) => f.kind === "pdf");
  show("busy", range ? "Trimming pages…" : hasPdf ? "Reading the PDF…" : "Preparing…");
  pending = "extract";
  sentRange = range;
  try {
    const inputs = await buildInputs(range);
    // The hosted service takes ~4MB of payload where a direct Anthropic call
    // takes 23MB — and the chip check upstream only knows the larger figure,
    // so a mid-size PDF passes every earlier gate and would upload, wait, and
    // bounce. Measured here on the encoded payload, after any trim, so the
    // answer is exact and the failure costs a local encode, not a round trip.
    if (mode === "hosted") {
      const payload = inputs.text.length + inputs.files.reduce((sum, f) => sum + f.base64.length, 0);
      if (payload > MAX_HOSTED_BODY_BYTES) {
        renderPayloadLimit(inputs, payload, range);
        return;
      }
    }
    send({
      type: "extract",
      inputs,
      pageCount: range ? range.to - range.from + 1 : totalPdfPages() || null,
      overrideCap,
      acceptTenths,
    });
    // The text's fate now rests with the extraction (and the worker's own
    // lastResult stash) — a kept keystroke-draft would put an already-handled
    // draft back in the box on the next open.
    clearTimeout(draftSaveTimer);
    chrome.storage.session.remove("pendingDraft");
  } catch (err) {
    showError(err.message ?? String(err));
  }
}

/**
 * Sign-in stands between the draft and the extraction. The Google consent
 * window destroys this popup, so the draft is stashed first — text only:
 * file bytes can run to 23MB and chrome.storage.session holds ~10MB, so
 * attachments are stored by name and re-attached by hand after sign-in.
 */
async function promptSignIn() {
  await chrome.storage.session.set({
    pendingDraft: {
      text: $("text").value,
      fileNames: state.files.map((f) => f.name),
      at: Date.now(),
    },
  });
  showModeScreen();
}

/**
 * Pick the interrupted extraction back up. The sign-in window destroyed the
 * popup mid-task, and what the user came back for is the events — not the
 * input screen with their own text read back to them — so a text-only draft
 * runs straight through to the review screen. Attachments can't ride along
 * (their bytes never fit the session stash), so a draft that had files lands
 * on the input screen to be re-attached.
 */
function resumeDraft(draft) {
  $("text").value = draft.text ?? "";
  if (draft.fileNames?.length) {
    show("input");
    setMessage(
      $("input-error"),
      `Signed in. Re-attach ${draft.fileNames.join(", ")} and press Create events.`,
      "hint"
    );
    return;
  }
  if (!draft.text?.trim()) return show("input");
  startExtract();
}

/* -------------------------------------------------------------- messages -- */

function onMessage(msg) {
  if (msg.type === "status") {
    // A History remove or restore runs in place, and so does opening or saving
    // an edit — and now the add itself, which holds the review screen instead
    // of flashing a spinner for a near-instant write. Their keepalive ticks
    // still arrive — they're what keeps the worker resident — but the button
    // that started each one is already saying what's happening, so they're
    // dropped rather than pulling the popup onto the busy screen.
    if (historyBusy || opening || editBusy) return;
    if (pending === "add" && screen === "review") return;
    if (msg.rotate) startPhrases(msg.startedAt);
    else {
      stopPhrases();
      show("busy", msg.message);
    }
  } else if (msg.type === "extracted") {
    state.events = msg.events;
    renderReview(msg);
  } else if (msg.type === "overBudget") {
    renderBudget(msg);
  } else if (msg.type === "added") {
    // The review screen's button was holding the fort; put it back before the
    // screen changes so a later visit doesn't find it mid-sentence.
    resetConfirm();
    renderDone(msg);
    // Only here, on a fresh landing — renderDone also repaints the screen
    // after edits and deletes, and those don't earn a second party.
    if (msg.results.some((r) => r.ok)) celebrate();
  } else if (msg.type === "undone") {
    // The same reply serves two callers: History's Undo buttons and the edit
    // card's trash. Only one can be in flight at a time, so the flag decides.
    if (editDeleting) renderEditDeleted(msg);
    else renderUndone(msg);
  } else if (msg.type === "restored") {
    renderRestored(msg);
  } else if (msg.type === "editReady") {
    renderEditor(msg);
  } else if (msg.type === "eventSaved") {
    renderSaved(msg);
  } else if (msg.type === "editBatchReady") {
    renderBatchEditor(msg);
  } else if (msg.type === "batchSaved") {
    renderBatchSaved(msg);
  } else if (msg.type === "creditQuote") {
    renderQuote(msg);
  } else if (msg.type === "outOfCredits") {
    openCredits("input", { blocked: true });
  } else if (msg.type === "error") {
    // If the review screen's button was mid-"Adding…", put it back — whatever
    // screen the error lands on, the review state shouldn't stay frozen.
    if (pending === "add") resetConfirm();
    // A missing key or sign-in isn't a failure, it's an unfinished setup.
    if (msg.needsSetup) show("setup");
    else if (msg.needsSignIn) {
      showModeScreen(msg.message);
    }
    else showError(msg.message);
  }
}

/** The sign-in screen, optionally carrying the error that sent us here. */
function showModeScreen(message = "") {
  // A build without the Web client ID can't run the flow at all — say so
  // instead of offering a button that would fail silently. Same guard the
  // Settings connect button uses.
  if (!clientConfigured()) {
    message = "Google sign-in isn't configured in this build yet.";
  }
  setMessage($("mode-msg"), message, message ? "error" : "hint");
  $("mode-hosted").disabled = !clientConfigured();
  show("mode");
}

function showError(message) {
  $("error-text").textContent = message;
  // Offer the shortcut only for failures Settings can actually fix.
  $("error-options").hidden = !/api key/i.test(message);
  show("error");
}

/* ---------------------------------------------------------------- budget -- */

/**
 * The server priced this one above the silent threshold and is waiting for a
 * yes. The exact figure it quoted is echoed back on approval, so what gets
 * charged is what was shown: a price that moved in between has to be quoted
 * again rather than slipping through.
 */
function renderQuote(msg) {
  state.quote = msg;
  const pages = totalPdfPages();
  const size = `${pages ? `${pages} pages · ` : ""}${msg.inputTokens.toLocaleString()} tokens`;
  // The server prices before it checks the balance, so a quote can land that
  // the account can't actually cover. Say that plainly and point at the fix
  // rather than letting them press a button that only fails.
  const short = parseFloat(msg.balance) < parseFloat(msg.price);

  const price = withThousands(msg.price);
  const balance = withThousands(msg.balance);
  $("quote-detail").textContent = short
    ? `${size} — this needs ${price} credits and you have ${balance}.`
    : `${size} — this will use ${price} of your ${balance} credits.`;
  $("quote-go").textContent = short ? "Add credits" : `Use ${price} credits`;
  $("quote-hint").hidden = short;
  show("quote");
}

function renderBudget(msg) {
  state.budget = msg;
  const tokens = msg.inputTokens.toLocaleString();
  const pages = msg.pageCount ? `${msg.pageCount} pages · ` : "";

  $("budget-head").textContent = "Too expensive to send";
  $("budget-anyway").hidden = false;
  $("budget-detail").textContent =
    `${pages}${tokens} tokens ≈ ${formatUSD(msg.estimate)} — over your ${formatUSD(msg.capUSD)} cap.`;

  // Trimming is only offered when exactly one PDF is attached; with several,
  // "pages 1–12" has no single meaning and a wrong guess wastes a real call.
  const pdfs = state.files.filter((f) => f.kind === "pdf");
  const canTrim = pdfs.length === 1 && msg.suggestedPages > 0;

  $("budget-range").hidden = !canTrim;
  $("budget-trim").hidden = !canTrim;

  if (canTrim) {
    const total = pdfs[0].pageCount;
    $("page-from").value = 1;
    $("page-from").max = total;
    $("page-to").value = msg.suggestedPages;
    $("page-to").max = total;
    $("range-hint").textContent =
      `About ${msg.suggestedPages} of ${total} pages fit under the cap. Event details are usually near the front.`;
  }

  show("budget");
}

/**
 * The page ceiling is the API's, not the wallet's, so there's no "send anyway"
 * to offer — trimming is the only way through. Reuses the budget screen because
 * the choice being asked for is identical: which pages actually matter.
 */
function renderPageLimit(pdf, pages) {
  state.budget = null;

  $("budget-head").textContent = "Too many pages to send";
  $("budget-detail").textContent =
    `${pdf.name} is ${pages} pages. Only ${MAX_PDF_PAGES} pages of a PDF can be read at a time, ` +
    `so pick the pages worth sending.`;

  $("page-from").value = 1;
  $("page-from").max = pdf.pageCount;
  $("page-to").value = MAX_PDF_PAGES;
  $("page-to").max = pdf.pageCount;
  $("range-hint").textContent = "Event details are usually near the front.";

  $("budget-range").hidden = false;
  $("budget-trim").hidden = false;
  $("budget-anyway").hidden = true;

  show("budget");
}

/**
 * The payload ceiling is the platform's, like the page ceiling — no "send
 * anyway" to offer, trimming is the only way through. Only PDF pages can
 * shrink; typed text and (already-downscaled) images are what they are, so
 * the page suggestion is computed against the room they leave over.
 */
function renderPayloadLimit(inputs, payload, range) {
  state.budget = null;
  const pdfs = state.files.filter((f) => f.kind === "pdf");
  const fixed =
    inputs.text.length +
    inputs.files.filter((f) => f.kind !== "pdf").reduce((sum, f) => sum + f.base64.length, 0);
  const pdfShare = payload - fixed;
  const total = pdfs[0]?.pageCount ?? 0;
  const spanPages = range ? range.to - range.from + 1 : total;
  // Same ~10% slack as the cost suggestion: page size is uneven, and a range
  // that lands just under the ceiling would often bounce on the re-measure.
  const fit =
    pdfShare > 0
      ? Math.floor(spanPages * ((MAX_HOSTED_BODY_BYTES - fixed) / pdfShare) * 0.9)
      : 0;
  // One PDF, and a smaller range would actually help. A single page too big
  // on its own, or images alone busting the limit, get the plain message.
  const canTrim = pdfs.length === 1 && fit >= 1 && fit < spanPages;

  $("budget-head").textContent = "Too big to send";
  $("budget-detail").textContent =
    `That comes to ${mb(payload)}MB encoded — the most one extraction can carry is ${mb(MAX_HOSTED_BODY_BYTES)}MB. ` +
    (canTrim
      ? "Pick the pages worth sending."
      : "Send less at once — remove an attachment, or split it into smaller pieces.");

  if (canTrim) {
    const from = range?.from ?? 1;
    $("page-from").value = from;
    $("page-from").max = total;
    $("page-to").value = Math.min(total, from + fit - 1);
    $("page-to").max = total;
    $("range-hint").textContent = `About ${fit} pages at a time should fit. Event details are usually near the front.`;
  }

  $("budget-range").hidden = !canTrim;
  $("budget-trim").hidden = !canTrim;
  $("budget-anyway").hidden = true;

  show("budget");
}

/* ---------------------------------------------------------------- review -- */

/**
 * Signed out, the confirm button isn't "add" at all — it's a Google sign-in,
 * so it wears Google's button rather than the app's blue primary. Google's
 * guidelines don't allow their mark on an arbitrary fill, and the standard
 * shape is also what makes it read as a sign-in before the label is.
 */
function setConfirmIsSignIn(on) {
  $("confirm").classList.toggle("btn-google", on);
  $("confirm").classList.toggle("btn-primary", !on);
  // toggleAttribute, not .hidden: `hidden` is an HTMLElement property and this
  // is an <svg>, so the assignment would set a stray JS property and leave the
  // attribute — and the global [hidden] rule — exactly where they were.
  $("confirm-gmark").toggleAttribute("hidden", !on);
}

/**
 * The destination row under the cards: the calendar picker and the confirm
 * button's label. When accounts are connected the picker covers every
 * (account, calendar) pair, preset to the default. Runs again when getTargets
 * answers, since the review screen usually renders first.
 */
function renderTargetRow() {
  const direct = Boolean(targetInfo?.connected);

  // No account connected: the primary button becomes the sign-in, and that is
  // the only way forward from here. Signing in is what the credits mode needs
  // anyway, so there's no second escape hatch competing with it.
  const picker = $("target-picker");
  const caret = $("target-caret");
  const select = $("target-select");

  if (!direct || !targetInfo.targets.length) {
    setConfirmIsSignIn(!direct);
    $("confirm-label").textContent = direct ? "Add to Calendar" : "Sign in with Google";
    picker.hidden = true;
    return;
  }
  setConfirmIsSignIn(false);
  // The button says the action and nothing else now — the calendar it lands on
  // is the picker's job, on the other side of the row.
  $("confirm-label").textContent = "Add to Calendar";

  // Same label Settings uses for a calendar row — just the name, colour
  // carried by the swatch rather than spelled out in text. With several
  // accounts connected two calendars can share a name, but the swatch plus
  // the account picked in Settings is what "chosen calendar" already means
  // everywhere else in this popup.
  select.replaceChildren();
  for (const t of targetInfo.targets) {
    const opt = document.createElement("option");
    opt.value = `${t.accountSub}|${t.calendarId}`;
    opt.textContent = calendarName(t);
    select.append(opt);
  }
  // A default that isn't among the listed calendars (stale cache, migrated
  // id) still has to be representable, or the picker would lie about where
  // events are going.
  if (targetInfo.defaultKey && ![...select.options].some((o) => o.value === targetInfo.defaultKey)) {
    const opt = document.createElement("option");
    opt.value = targetInfo.defaultKey;
    opt.textContent = targetInfo.defaultKey.split("|")[1] ?? targetInfo.defaultKey;
    select.append(opt);
  }
  const wanted = chosenTargetKey || targetInfo.defaultKey;
  select.value = [...select.options].some((o) => o.value === wanted)
    ? wanted
    : (select.options[0]?.value ?? "");

  // The pill shows up connected either way — knowing where an event lands is
  // worth saying even when it lands in the only place it can — but with one
  // destination there is nothing to open, so the caret and the select go and
  // it reads as the label it has become.
  //
  // Counted in options, not targets: an orphaned default adds the synthetic
  // option above, and treating the row as settled then would let the picker
  // misstate where events are going — the exact thing that option exists to
  // prevent.
  const hasChoice = select.options.length > 1;
  picker.hidden = false;
  picker.classList.toggle("is-static", !hasChoice);
  caret.hidden = !hasChoice;
  select.disabled = !hasChoice;
  paintTarget();
}

/** The picker's swatch and name, reflecting whichever calendar is chosen. */
function paintTarget() {
  const select = $("target-select");
  // The selected option's own text, not a recomputed name: an orphaned
  // default (stale cache, migrated id) has no matching entry in
  // targetInfo.targets, and its option already carries the right fallback.
  $("target-name").textContent = select.selectedOptions[0]?.textContent ?? "";
  const chosen = targetInfo?.targets.find((t) => `${t.accountSub}|${t.calendarId}` === select.value);
  setSwatchColor($("target-swatch"), chosen?.color);
}

/**
 * Colour one swatch, or hide it when Google gave us no colour — a calendar
 * cached before colours were kept, or the synthetic "Primary calendar" stand-in
 * for an account whose list wouldn't load. A grey swatch would claim the
 * calendar is grey, which is a different lie from saying nothing.
 */
function setSwatchColor(swatch, color) {
  swatch.hidden = !color;
  if (color) swatch.style.background = color;
}

/**
 * Below this the balance earns a mention on the review screen. Above it the
 * figure is just noise beside the heading — the balance has a home in Settings
 * and announces itself anyway when it runs out or when a run needs quoting.
 */
/**
 * One event's share of what the extraction cost, as a signed label.
 *
 * The charge is per *run*, not per event: the server prices off measured input
 * tokens before the model is called (site/api/extract.js), so the figure is
 * fixed before anything is found and a paste yielding six events costs exactly
 * what the same paste yielding one would. Dividing it is therefore a
 * presentation choice, not an accounting one — the authoritative total is the
 * one in the ledger, which Settings → History reads.
 *
 * Because of that, shares are rounded independently and need not sum back to
 * the charge: three events splitting 0.5 credits each show 0.17, totalling
 * 0.51. Exactness lives in the ledger; this is a hint next to a delete button.
 */
function costShare(msg, n) {
  if (msg.charged != null) {
    // Hosted mode. "0" means the run was refunded (a decline or a truncated
    // answer) — nothing was taken, so there's nothing to report.
    const total = parseFloat(msg.charged);
    if (!Number.isFinite(total) || total === 0) return "";
    const each = total / n;
    // Credits are whole tenths in the ledger, but a share rarely lands on one;
    // two decimals covers the splits that don't, and Number() drops the
    // trailing zero so a clean 0.50 still reads "0.5".
    const figure = Number.isInteger(each) ? String(each) : String(Number(each.toFixed(2)));
    return `${figure} ${figure === "1" ? "credit" : "credits"}`;
  }
  // Own-key mode prices in dollars. formatUSD already floors at "<$0.01",
  // which is exactly what a share of a fraction of a cent should say.
  const each = (msg.cost ?? 0) / n;
  return each > 0 ? formatUSD(each) : "";
}

function renderReview(msg) {
  const n = state.events.length;
  // The heading goes to the header title bar; show() reads it from here.
  reviewTitle = n === 0 ? "No events found" : `Found ${n} event${n === 1 ? "" : "s"}`;

  // What the run took rides on the cards, an equal share each — so an empty
  // result, having no cards, shows no figure at all. The run did charge: the
  // server prices off the input before the model is called, so a paste too
  // thin to yield an event costs what a rich one does. But answering "nothing
  // found" with a bill lands as a charge for a failure, and the failure is
  // usually a paste the user can simply redo with more in it. The charge is
  // still on the record — Settings → History and the balance both have it.
  // This hides the figure, not the accounting.
  const share = n === 0 ? "" : costShare(msg, n);

  $("confirm").disabled = n === 0;

  chosenTargetKey = ""; // a fresh batch starts at the default target
  renderTargetRow();

  const box = $("cards");
  box.replaceChildren();

  if (n === 0) {
    const p = document.createElement("p");
    p.className = "muted";
    p.textContent = "Nothing in there looked like an event. Try adding more detail.";
    box.append(p);
  }

  state.events.forEach((event, i) => {
    event.include = true;
    box.append(buildCard(event, i, share));
  });

  show("review");
}

/** The card-corner trash, shared by the review cards and the edit card. */
function buildTrashButton(label) {
  const button = document.createElement("button");
  button.type = "button";
  // `danger` is what wins the red hover: the bare .card-remove:hover rule ties
  // with .icon-btn:hover on specificity and loses on order.
  button.className = "icon-btn card-remove danger";
  button.title = label;
  button.setAttribute("aria-label", label);
  button.innerHTML =
    '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" ' +
    'stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
    '<path d="M4 7h16M10 11v6M14 11v6M5 7l1 13h12l1-13M9 7V4h6v3" />' +
    "</svg>";
  return button;
}

/**
 * `standalone` is the edit screen's card: one event, already on the calendar,
 * with no batch to be dropped from and no share of an extraction to carry. The
 * fields and their validation are identical — that's the whole point of reusing
 * this rather than writing a second, subtly different form.
 *
 * `onDelete` puts the review card's trash in the standalone card's footer,
 * wired to the caller instead of to the batch — both editors pass their
 * confirm-then-delete flow, each aimed at the card's own event.
 */
function buildCard(event, index, share = "", { standalone = false, onDelete = null } = {}) {
  const card = document.createElement("div");
  card.className = "card";

  // Every property sits in the same two-column grid — caption on the left,
  // control on the right — so Title / Starts / Ends / Location / Notes read as
  // one aligned list instead of a mix of captioned dates and bare text boxes.
  const props = document.createElement("div");
  props.className = "props";

  // A row is a caption + a control. The visible caption repeats per card, so
  // the accessible name carries the event number too — otherwise a screen
  // reader hears "Starts" three times.
  const addRow = (caption, control) => {
    // Slugged, not just lowercased: an id containing a space is invalid, and
    // the label's `for` silently stops matching — which costs the caption its
    // click target and the control its accessible name.
    const id = `ev-${index}-${caption.toLowerCase().replace(/\s+/g, "-")}`;
    control.id = id;
    control.setAttribute("aria-label", `${caption} — event ${index + 1}`);
    const label = document.createElement("label");
    label.htmlFor = id;
    label.textContent = caption;
    props.append(label, control);
    return control;
  };

  // The model reports two independent confidences per event — one for the
  // date, one for the clock time — each its own badge in the card's footer
  // rather than tinting the date/time fields: the tint had to be strong
  // enough to see, which put a colour wash behind the one value on the card
  // you most need to read. Tracked separately so "the date might be off" and
  // "the time is a guess" don't get confused for each other — they call for
  // different amounts of scrutiny — and collapsed back into a single badge
  // only when both carry the same degree of doubt (see sameDoubt below). An
  // all-day event has no clock time to question, so its time flag never shows.
  const dateUncertain = Boolean(event.confidence) && event.confidence !== "high";
  const dateLow = event.confidence === "low";
  const dateFlagText = dateLow ? "Double-check date" : "Confirm date";
  const dateWhy = dateLow
    ? "The source didn't actually state this date — it was inferred. Check it before saving."
    : "This date could genuinely be read two ways — “next Wednesday” said on a Wednesday, a year the source never stated, a vague “sometime next week”. Worth a glance.";

  // A video call nobody asked for out loud. Only on a review card: `needs_meet`
  // is the model's own answer, and an event opened from History has no such
  // thing — a call on that one is simply a call it already has.
  const meetAdded = !standalone && Boolean(event.needs_meet);

  const timeUncertain = !event.all_day && Boolean(event.time_confidence) && event.time_confidence !== "high";
  const timeLow = event.time_confidence === "low";
  const timeFlagText = timeLow ? "Double-check time" : "Confirm time";
  const timeWhy = timeLow
    ? "The source didn't actually state a time — it was invented. Check it before saving."
    : "The source named a part of the day rather than a clock time — “Friday evening”, “tomorrow morning” — so the hour was picked to fit it. Worth a glance.";

  // Both doubtful to the same degree is one badge, not two. Two side by side
  // repeat the same verb at you and read as twice the trouble, when the
  // scrutiny they ask for is the same scrutiny — you are going to look at the
  // start field once either way.
  //
  // Only when the degree matches. A low date beside a medium time stays two
  // badges: "invented" and "picked to fit" are different amounts of doubt, and
  // flattening them into one word would throw away the distinction these two
  // confidences are tracked separately to keep.
  const sameDoubt = dateUncertain && timeUncertain && dateLow === timeLow;
  const bothFlagText = dateLow ? "Double-check time and date" : "Confirm time and date";
  const bothWhy = dateLow
    ? "The source didn't actually state this date or a time — both were inferred. Check them before saving."
    : "The date could genuinely be read two ways — “next Wednesday” said on a Wednesday, a year the source never stated — and the source named a part of the day rather than a clock time, so the hour was picked to fit. Worth a glance.";

  card.append(props);

  // Built here, filled and appended far below: the More toggle moves between
  // this and the grid as it opens, so both homes have to exist before the
  // drawer can be wired up.
  const foot = document.createElement("div");
  foot.className = "card-foot";

  // The foot can legitimately empty out: an open drawer takes the toggle with
  // it, and a standalone card carries neither a cost nor, if the caller gave
  // it no delete, a trash. Hidden rather than left in place, because an empty
  // flex row still spends the card's row gap and reads as a gap under the last
  // field. Not simply left off the card — the toggle has to have somewhere to
  // come back to when the drawer shuts.
  const syncFoot = () => (foot.hidden = !foot.childElementCount);

  // Title row: just the caption and the editable title, like every other field.
  const title = document.createElement("input");
  title.type = "text";
  title.className = "title";
  title.value = event.title ?? "";
  title.placeholder = "Add a title";
  title.addEventListener("input", () => (event.title = title.value));
  addRow("Title", title);

  // Dates — swapped between date and datetime-local by the all-day toggle.
  // Both feed the repeat control below, which is built after them.
  let refreshRepeat = () => {};
  // And the busy/free control in More, which follows the all-day flag until
  // somebody answers it outright. Declared here, assigned with the rest of
  // that section, for the same reason refreshRepeat is.
  let syncShows = () => {};
  const dateInputs = {};
  const makeDateInput = (field) => {
    const input = document.createElement("input");
    input.type = event.all_day ? "date" : "datetime-local";
    input.value = toInputValue(event, field);
    input.addEventListener("change", () => {
      // A cleared field would otherwise write ":00" or silently become today.
      if (!input.value) {
        input.value = toInputValue(event, field);
        return;
      }
      event[field] = event.all_day ? datePart(input.value) : `${input.value}:00`;
      if (field === "start") refreshRepeat();
    });
    return input;
  };
  for (const [field, caption] of [
    ["start", "Starts"],
    ["end", "Ends"],
  ]) {
    dateInputs[field] = addRow(caption, makeDateInput(field));
  }

  // All day — sits in the control column under Ends, no caption of its own.
  const allDayLabel = document.createElement("label");
  allDayLabel.className = "inline props-span";
  const allDay = document.createElement("input");
  allDay.type = "checkbox";
  allDay.checked = Boolean(event.all_day);
  allDay.addEventListener("change", () => {
    event.all_day = allDay.checked;
    // Keep the day, drop or add the clock component so the inputs stay valid.
    event.start = allDay.checked ? datePart(event.start) : `${datePart(event.start)}T09:00:00`;
    event.end = allDay.checked ? datePart(event.end) : `${datePart(event.end)}T10:00:00`;
    for (const field of ["start", "end"]) {
      const fresh = makeDateInput(field);
      fresh.id = dateInputs[field].id;
      fresh.setAttribute("aria-label", dateInputs[field].getAttribute("aria-label"));
      dateInputs[field].replaceWith(fresh);
      dateInputs[field] = fresh;
    }
    refreshRepeat();
    syncShows();
  });
  allDayLabel.append(allDay, document.createTextNode("All day"));
  props.append(allDayLabel);

  // Repeat — the model's own rule when it found one, otherwise a set of
  // presets anchored to this event's start date, the way Google's own picker
  // works. The end of the series gets its own field because "every Tuesday"
  // and "every Tuesday until December" are wildly different things to agree to.
  const repeat = document.createElement("select");
  const until = document.createElement("input");
  until.type = "date";
  until.title = "Last day the event repeats. Leave blank to repeat indefinitely.";
  const untilLabel = document.createElement("label");
  untilLabel.textContent = "Until";

  const syncUntil = () => {
    const on = Boolean(event.recurrence);
    untilLabel.hidden = !on;
    until.hidden = !on;
    until.min = datePart(event.start);
    until.value = untilDate(event.recurrence);
  };

  // Rebuilt whenever the start date or the all-day toggle moves, because both
  // the preset labels ("Weekly on Tuesday") and the UNTIL format depend on them.
  refreshRepeat = () => {
    event.recurrence = normalizeRule(event.recurrence, event);
    const base = withoutEnd(event.recurrence);
    const options = presetsFor(event);
    // A rule the presets don't cover — every other week, first Monday of the
    // month — is offered as itself rather than rounded to the nearest preset.
    if (base && !options.some((o) => o.rule === base)) {
      options.splice(1, 0, { rule: base, label: describeRule(base) });
    }
    repeat.replaceChildren();
    for (const option of options) {
      const el = document.createElement("option");
      el.value = option.rule;
      el.textContent = option.label;
      repeat.append(el);
    }
    repeat.value = base;
    syncUntil();
  };

  repeat.addEventListener("change", () => {
    // Keep the end date across a change of pattern: someone who set "until
    // December" then switched from weekly to daily still means until December.
    event.recurrence = repeat.value ? normalizeRule(withUntil(repeat.value, until.value, event), event) : "";
    syncUntil();
  });
  until.addEventListener("change", () => {
    event.recurrence = normalizeRule(withUntil(event.recurrence, until.value, event), event);
    syncUntil();
  });

  addRow("Repeat", repeat);
  untilLabel.htmlFor = `ev-${index}-until`;
  until.id = untilLabel.htmlFor;
  until.setAttribute("aria-label", `Repeat until — event ${index + 1}`);
  props.append(untilLabel, until);
  refreshRepeat();

  const location = document.createElement("input");
  location.type = "text";
  location.placeholder = "Add a location";
  location.value = event.location ?? "";
  location.addEventListener("input", () => (event.location = location.value));
  addRow("Location", location);

  const notes = document.createElement("textarea");
  notes.rows = 2;
  notes.placeholder = "Add notes";
  notes.value = event.description ?? "";
  notes.addEventListener("input", () => (event.description = notes.value));
  addRow("Notes", notes);

  /* ---- More ------------------------------------------------------------ */
  // The card's second tier: fields worth being able to set, not worth reading
  // past on every event in a ten-event agenda. They stay in the same grid
  // rather than getting a panel of their own, so an opened drawer reads as
  // more of the card instead of something stuck underneath it.
  //
  // Deliberately not in the card foot beside the trash: that corner is
  // destructive and stays quiet until hover, and a disclosure nobody can see
  // is a disclosure nobody opens.
  const moreRows = [];
  const addMoreRow = (caption, control) => {
    addRow(caption, control);
    moreRows.push(control.previousElementSibling, control);
    return control;
  };

  // Lives in the card foot when the drawer is shut, so a closed drawer costs
  // the card nothing: it shares the line the trash was sitting on alone.
  const more = document.createElement("button");
  more.type = "button";
  more.className = "card-more";
  // Word first, chevron after it — the label is what's being read, and the
  // arrow is the bit that says which way it goes.
  more.innerHTML =
    '<span class="card-more-word"></span>' +
    '<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" ' +
    'stroke-width="3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
    '<path d="M6 9l6 6 6-6" /></svg>';
  const moreWord = more.querySelector(".card-more-word");


  // A video call. The checkbox is the whole control: ticking it asks Google to
  // mint a Meet link, clearing it takes off whatever call is on the event.
  //
  // The label is fixed at build time, and only an event read back off the
  // calendar can earn the vaguer one: a call already on it might have come
  // from somewhere else — a Zoom dropped in by another add-on — so that one
  // says "Video call" rather than claiming to be something it hasn't checked.
  // A review card is always about to create a Meet, ticked or not, and says
  // so; the tick is the answer to it, not a description of the event.
  const meetLabel = document.createElement("label");
  meetLabel.className = "inline props-span";
  const meet = document.createElement("input");
  meet.type = "checkbox";
  meet.checked = Boolean(event.conference);
  meet.id = `ev-${index}-conference`;
  meet.addEventListener("change", () => (event.conference = meet.checked));
  meetLabel.append(
    meet,
    document.createTextNode(standalone && event.conference ? "Video call" : "Add Google Meet")
  );

  props.append(meetLabel);
  moreRows.push(meetLabel);


  // Busy/free. The rule — all-day free, timed busy — is what an untouched
  // event follows, and `event.transparency` stays empty for exactly as long as
  // nobody has said otherwise; insertEvent applies the same rule at the far
  // end. Picking a value here is what makes it an answer rather than a default.
  const derivedShows = () => (event.all_day ? "transparent" : "opaque");
  const shows = document.createElement("select");
  for (const [value, label] of [
    ["opaque", "Busy"],
    ["transparent", "Free"],
  ]) {
    const option = document.createElement("option");
    option.value = value;
    option.textContent = label;
    shows.append(option);
  }
  syncShows = () => (shows.value = event.transparency || derivedShows());
  shows.addEventListener("change", () => (event.transparency = shows.value));
  syncShows();
  addMoreRow("Shows as", shows);

  // Visibility. "default" is the calendar's own setting rather than a value of
  // its own, which is why it's the empty answer here and an omitted field at
  // insert time. Confidential is left out: Google keeps it for compatibility
  // and treats it as default anyway, so it would be a third word for a thing
  // that already has two.
  const visibility = document.createElement("select");
  for (const [value, label] of [
    ["default", "Calendar default"],
    ["public", "Public"],
    ["private", "Private"],
  ]) {
    const option = document.createElement("option");
    option.value = value;
    option.textContent = label;
    visibility.append(option);
  }
  visibility.value = event.visibility || "default";
  visibility.addEventListener("change", () => (event.visibility = visibility.value));
  addMoreRow("Visibility", visibility);

  more.setAttribute("aria-controls", moreRows.filter((el) => el.id).map((el) => el.id).join(" "));

  /**
   * Open and shut, and the toggle's two homes.
   *
   * Shut it sits in the foot, sharing the line the trash and the cost are on,
   * so a closed drawer costs the card nothing. Open it moves into the caption
   * cell of its own first row — the video-call tickbox has no caption, so that
   * cell is empty and the toggle is free there too.
   *
   * The point of the move is that it isn't one to look at: the first drawer
   * row opens exactly where the foot was standing, so the button stays put on
   * screen while three rows appear beneath it. Left in the foot it was pushed
   * a hundred pixels down by the rows it had just revealed, which is a long
   * way to go looking for the control you were holding.
   */
  const setMoreOpen = (open) => {
    // A move is a detach and a re-attach, and focus doesn't always survive one.
    // Only ever restored to the element that already had it, so the initial
    // render can't steal focus from the page.
    const hadFocus = document.activeElement === more;
    more.setAttribute("aria-expanded", String(open));
    moreWord.textContent = open ? "Less" : "More";
    // Same reason every caption on this card carries the event number: the
    // word repeats once per card, and on a ten-event batch "More, button" ten
    // times over says nothing about which event it belongs to.
    more.setAttribute("aria-label", `${moreWord.textContent} — event ${index + 1}`);
    for (const el of moreRows) el.hidden = !open;
    if (open) props.insertBefore(more, meetLabel);
    else foot.prepend(more);
    syncFoot();
    if (hadFocus) more.focus();
  };
  more.addEventListener("click", () => setMoreOpen(more.getAttribute("aria-expanded") !== "true"));

  // Closed is the resting state, but only when there is nothing in here to
  // find. An event whose busy/free or visibility differs from what the rule
  // would have picked opens the drawer itself — a value nobody chose, sitting
  // behind a disclosure nobody opened, is the exact thing this screen exists
  // to catch. It's how an event marked Private in Google Calendar says so when
  // it's opened from History.
  setMoreOpen(
    Boolean(event.conference) ||
      (Boolean(event.transparency) && event.transparency !== derivedShows()) ||
      Boolean(event.visibility && event.visibility !== "default")
  );


  // The date and time warnings, on a row of their own directly under the
  // fields they are about. They used to share the foot with the cost and the
  // trash; More needs that line more than they do, and at the large text size
  // a long badge plus a cost plus two controls no longer fit on one — the
  // credits figure wrapped mid-word. Given a row to itself the warning also
  // stops reading as a caption on the trash can beside it.
  if (dateUncertain || timeUncertain || meetAdded) {
    // A shared wrapper, not two loose badges: it keeps a card with two of them
    // to one row, aligned with the fields above rather than each finding its
    // own edge.
    const flags = document.createElement("div");
    flags.className = "flags";
    // `low` is the invented-outright tier and wears the amber; medium stays
    // grey. The severity has to reach the eye before the wording does.
    const addFlag = (text, why, low) => {
      const flag = document.createElement("span");
      flag.className = low ? "flag flag-warn" : "flag";
      flag.textContent = text;
      flag.title = why;
      flags.append(flag);
      return flag;
    };
    if (sameDoubt) {
      addFlag(bothFlagText, bothWhy, dateLow);
    } else {
      if (dateUncertain) addFlag(dateFlagText, dateWhy, dateLow);
      if (timeUncertain) addFlag(timeFlagText, timeWhy, timeLow);
    }
    // After the warnings, and never in the amber tier: nothing is wrong here,
    // something was added. It says so because a link appearing on an event you
    // didn't ask for one on is a surprise, however small, and the fix — the
    // tickbox in More — is a click away rather than a trip to Google Calendar.
    //
    // Tied to the tickbox rather than fixed at build time: untick it and the
    // badge is describing something that is no longer true.
    if (meetAdded) {
      const flag = addFlag(
        "Google Meet added",
        "This read as a video call, so a Meet link was added to it. Untick Add Google Meet under More if it shouldn't have one.",
        false
      );
      meet.addEventListener("change", () => {
        flag.hidden = !meet.checked;
        // On a card whose only flag was this one, hiding the badge would leave
        // an empty row still spending the card's row gap.
        flags.hidden = ![...flags.children].some((el) => !el.hidden);
      });
    }
    card.append(flags);
  }

  // Card footer: the More toggle at the leading edge when the drawer is shut,
  // the run's per-event share and the remove button at the trailing one.
  // Removing is a per-event action, so it belongs to the card rather than the
  // screen — quiet until hovered, the way a card's own controls usually sit. It
  // doesn't touch state.events: the event is only marked out of the batch,
  // which is what makes Undo free.
  // This event's share of the run. Sits beside the remove button because the
  // two answer the same question — what dropping this one is worth.
  if (share) {
    const cost = document.createElement("span");
    cost.className = "card-cost";
    cost.textContent = share;
    cost.title = "This event's share of what the extraction cost";
    foot.append(cost);
  }
  if (standalone) {
    if (onDelete) {
      // The same trash in the same corner as the review cards, but the event
      // is already on the calendar, so this one has to mean it — the caller
      // brings the confirm.
      const del = buildTrashButton("Delete this event");
      del.addEventListener("click", () => onDelete());
      foot.append(del);
    }
    // Appended whether or not it has anything in it right now: syncFoot keeps
    // an empty one out of the layout, and the toggle needs the element to
    // still be on the card for the drawer to shut back into.
    syncFoot();
    card.append(foot);
    return card;
  }

  const remove = buildTrashButton("Remove this event");
  remove.setAttribute("aria-label", `Remove event ${index + 1}`);
  // Recomputed once the foot's own contents are in; the drawer wired itself up
  // before any of them existed.
  remove.addEventListener("click", () => {
    event.include = false;
    card.replaceWith(buildRemoved(event, index, share));
    refreshConfirm();
  });
  foot.append(remove);
  syncFoot();
  card.append(foot);

  return card;
}

/**
 * What stands in for a removed card: one line saying so and the way back.
 * Swaps itself for a rebuilt card on Undo, so nothing about the event is lost
 * — the edits are still on the object the card was reading from.
 */
function buildRemoved(event, index, share = "") {
  const strip = document.createElement("div");
  strip.className = "card card-removed";

  const label = document.createElement("span");
  label.className = "muted small";
  label.textContent = event.title ? `Removed “${event.title}”` : "Event removed";

  const undo = document.createElement("button");
  undo.type = "button";
  undo.className = "linkish";
  undo.textContent = "Undo";
  undo.addEventListener("click", () => {
    event.include = true;
    strip.replaceWith(buildCard(event, index, share));
    refreshConfirm();
  });

  strip.append(label, undo);
  return strip;
}

function refreshConfirm() {
  $("confirm").disabled = !state.events.some((e) => e.include);
}

/** Put the review button back after an in-place add ends, however it ends. */
function resetConfirm() {
  pending = null;
  renderTargetRow(); // restores whichever label the signed-in state calls for
  refreshConfirm();
}

/**
 * The worker died while an add was in flight on the review screen. Some of
 * the batch may already be on the calendar — the writes are sequential — so
 * the honest answer is "check", not "retry".
 */
function recoverAdd(reason) {
  resetConfirm();
  showError(
    `${reason} Some of the events may still have been added — check History before trying again.`
  );
}

/* ------------------------------------------------------------------ done -- */

/**
 * Confetti for a landing that went well. Hand-rolled on a canvas — the popup
 * ships no animation library and shouldn't grow one for two seconds of paper.
 * The canvas floats over everything, takes no clicks, and removes itself when
 * the show ends; anyone who asked their OS for less motion gets none.
 */
function celebrate() {
  if (matchMedia("(prefers-reduced-motion: reduce)").matches) return;
  document.querySelector(".confetti")?.remove();

  const canvas = document.createElement("canvas");
  canvas.className = "confetti";
  // Sized to the popup column, not the viewport — in a tab (the dev preview)
  // the page is wider than the app, and confetti past the popup's edge would
  // celebrate over empty page.
  const tokens = getComputedStyle(document.documentElement);
  const w = (canvas.width = Math.min(
    document.documentElement.clientWidth,
    parseInt(tokens.getPropertyValue("--popup-w")) || Infinity
  ));
  const h = (canvas.height = document.documentElement.clientHeight);
  document.body.append(canvas);
  const ctx = canvas.getContext("2d");

  // The app's own palette, so the party matches the theme it lands in.
  const colors = ["--accent", "--ok", "--warn", "--danger"]
    .map((t) => tokens.getPropertyValue(t).trim())
    .filter(Boolean)
    .concat(["#ec4899", "#06b6d4"]);

  const pieces = Array.from({ length: 80 }, () => ({
    x: Math.random() * w,
    // A shallow band just above the top edge: staggered enough to fall as a
    // shower rather than a curtain, close enough that every piece gets seen
    // before the fade.
    y: -10 - Math.random() * 130,
    vx: (Math.random() - 0.5) * 70,
    vy: 220 + Math.random() * 180,
    size: 4 + Math.random() * 4,
    tilt: Math.random() * Math.PI * 2,
    spin: (Math.random() - 0.5) * 9,
    color: colors[(Math.random() * colors.length) | 0],
  }));

  const DURATION = 2000;
  let last = performance.now();
  const started = last;

  function frame(now) {
    const dt = Math.min((now - last) / 1000, 0.05);
    last = now;
    const elapsed = now - started;
    if (elapsed > DURATION || !canvas.isConnected) return canvas.remove();

    ctx.clearRect(0, 0, w, h);
    // The last stretch fades the whole sheet out rather than ending mid-fall.
    ctx.globalAlpha = Math.min(1, (DURATION - elapsed) / 400);
    for (const p of pieces) {
      p.x += p.vx * dt;
      p.y += p.vy * dt;
      p.tilt += p.spin * dt;
      ctx.save();
      ctx.translate(p.x, p.y);
      ctx.rotate(p.tilt);
      ctx.fillStyle = p.color;
      // A rectangle that tumbles reads as paper; a square just reads as a dot.
      ctx.fillRect(-p.size / 2, -p.size / 4, p.size, p.size / 2);
      ctx.restore();
    }
    requestAnimationFrame(frame);
  }
  requestAnimationFrame(frame);
}

/**
 * Just the day, for a Done row: "Aug 30". The full describeWhen would repeat
 * the time the card showed a moment ago; here the date is what places each
 * title on the calendar at a glance.
 */
function shortWhen(r) {
  if (!r.start) return "";
  const d = new Date(r.all_day ? `${datePart(r.start)}T00:00:00` : r.start);
  if (Number.isNaN(d.getTime())) return "";
  return d.toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

function renderDone(msg) {
  doneCache = msg;
  doneMessage("");
  const ok = msg.results.filter((r) => r.ok);

  // The header's title carries the outcome; there's no heading in the screen
  // itself to say it twice. The one place in the popup that's allowed to
  // celebrate — the work is done and it went well.
  doneTitle = ok.length
    ? `${ok.length} event${ok.length === 1 ? "" : "s"} successfully added 🎉`
    : "Nothing added";

  const list = $("done-list");
  list.replaceChildren();

  for (const r of msg.results) {
    const row = document.createElement("div");
    row.className = "result";

    const mark = document.createElement("span");
    mark.className = r.ok ? "ok" : "bad";
    mark.textContent = r.ok ? "✓" : "✕";
    row.append(mark);

    // Title stacked over when-it-happens, same shape as a History row.
    const main = document.createElement("span");
    main.className = "done-main";

    if (r.ok && r.id && !r.viaTemplate) {
      // Same as History: the title is the way into the card, not the way out
      // to Google. Template results have no id — nothing was written — so they
      // keep the plain link they've always had.
      main.append(buildTitleButton(r.title, r.id, "done"));
    } else if (r.ok && r.htmlLink && !r.viaTemplate) {
      const a = document.createElement("a");
      a.href = r.htmlLink;
      a.target = "_blank";
      a.rel = "noreferrer";
      a.textContent = r.title;
      main.append(a);
    } else {
      const span = document.createElement("span");
      span.textContent = r.ok ? r.title : `${r.title}: ${r.error}`;
      main.append(span);
    }

    // The event went on the calendar; the video call didn't. Said here rather
    // than swallowed, because the tickbox promised something and the only
    // other way to find out is to open the event and notice an absence.
    if (r.conferenceFailed) {
      const warn = document.createElement("span");
      warn.className = "flag flag-warn";
      warn.textContent = "No Meet link";
      warn.title =
        "The event was added, but Google didn't create the video call. Add one from the event in Google Calendar.";
      main.append(document.createTextNode(" "), warn);
    }

    // The date after the title, the way History does it — which day each
    // event landed on, without repeating the time the card just showed.
    const when = r.ok ? shortWhen(r) : "";
    if (when) {
      const sub = document.createElement("span");
      sub.className = "muted";
      sub.textContent = when;
      main.append(document.createTextNode(" "), sub);
    }

    row.append(main);

    // The way out to Google, now that the title is the way into the card.
    if (r.ok && r.id && !r.viaTemplate && r.htmlLink) {
      const view = document.createElement("a");
      view.href = r.htmlLink;
      view.target = "_blank";
      view.rel = "noreferrer";
      view.className = "done-view";
      view.innerHTML = EXIT_SVG;
      view.title = `Open “${r.title || "(untitled)"}” in Google Calendar`;
      view.setAttribute("aria-label", `Open “${r.title || "(untitled)"}” in Google Calendar`);
      row.append(view);
    }
    list.append(row);
  }

  if (msg.viaTemplate) {
    const note = document.createElement("p");
    note.className = "muted small";
    note.textContent = "Press Save in the tab that opened. Connect Google in Settings to skip that step.";
    list.append(note);
  }

  show("done");
  // Any successful add earns the ask, the template fallback included — the
  // tip shows once ever, and skipping the template path could spend a user's
  // one first-add moment without it ever appearing.
  offerPin(ok.length > 0);
}

/**
 * Ask to be pinned — the only honest version of "pin automatically". Chrome
 * has no API for it: `isOnToolbar` is documented read-only, and the one
 * force-pin that exists is an enterprise policy an IT admin sets. What Chrome
 * will do is say whether the user has already pinned, so the ask never reaches
 * the people it would only annoy: it shows on every confirm screen until the
 * extension is on the toolbar, and never again after.
 */
async function offerPin(earned) {
  // Hidden until Chrome confirms unpinned — a re-render mustn't leave a stale
  // tip up while the check below is still in flight.
  $("pin-tip").hidden = true;
  if (!earned) return;
  try {
    // getUserSettings is Chrome 91+, well under the manifest's 120 floor, and
    // the harness stubs it (?pinned=1 for the other case). Still optional-
    // chained: a tip is the most skippable thing in the popup, so an absent API
    // means no tip rather than a broken screen.
    const userSettings = await chrome.action?.getUserSettings?.();
    if (!userSettings || userSettings.isOnToolbar) return;
    // A storage round trip and a browser call stand between the add and here,
    // and the popup can be gone by now — closed, or moved on to another screen.
    if (screen !== "done") return;
    $("pin-tip").hidden = false;
  } catch {
    // Never let the aside break the screen that says the events landed.
  }
}

function reset() {
  discardStash();
  // The keystroke-draft goes with the box it mirrors — "start over" that
  // brings last time's text back on the next open didn't start anything over.
  clearTimeout(draftSaveTimer);
  chrome.storage.session.remove("pendingDraft");
  state.files = [];
  state.events = [];
  state.budget = null;
  state.quote = null;
  $("text").value = "";
  setMessage($("input-error"), "");
  renderChips();
  show("input");
}

/* -------------------------------------------------------------- settings -- */

// The screen the settings panel was opened over, so Done can put it back.
let returnTo = "input";

async function updateSpend() {
  const { today, allTime } = await spendTotals();
  $("stat-today").textContent = formatUSD(today);
  $("stat-total").textContent = formatUSD(allTime);
}

/** Never render the whole key back at the user; the last 4 is enough to identify it. */
function maskKey(key) {
  return key.length > 8 ? `sk-ant-…${key.slice(-4)}` : "•".repeat(8);
}

function showStoredKey(key) {
  $("key-mask").textContent = maskKey(key);
  $("key-set").hidden = false;
  $("key-entry").hidden = true;
  $("key-hint").hidden = true;
}

function showKeyEntry(focus = false) {
  $("key-set").hidden = true;
  $("key-entry").hidden = false;
  $("key-hint").hidden = false;
  $("apiKey").value = "";
  if (focus) $("apiKey").focus();
}

/* ---- notices ----------------------------------------------------------- */
// One renderer behind every message the app puts on screen, so there is one
// answer to what a failure looks like and one place to change it. Callers pass
// a tier and a sentence; everything else — the box, the dismiss, whether it
// lingers — is decided here.
//
// Tiers: "error" for something that didn't happen, "warn" for something that
// happened to you, "ok" for something that worked, and anything else (the
// codebase says "hint") for the quiet tier.

/** How long a notice that nobody needs to act on stays up. */
const NOTICE_LINGER_MS = 5000;

const NOTICE_CLASS = { error: "notice-error", warn: "notice-warn", ok: "notice-ok" };

// Errors and warnings sit there until they're dismissed; the other two clear
// themselves. The split is what the message is for: a failure explains why the
// thing you asked for didn't happen, and one that evaporates before it's read
// leaves a screen that looks fine and isn't. "Saved" and "opened in a tab"
// have no such job — they're over the moment they're seen.
// "busy" is the odd one: it renders as the quiet tier but stays, because it
// describes work still going on. A "Deleting…" that clears itself after five
// seconds while the delete is still in flight is a message that lies.
const NOTICE_LINGERS = new Set(["error", "warn", "busy"]);

// Keyed on the element so a message replacing another cancels its timer:
// without this the first message's countdown would clear the second one early.
const noticeTimers = new WeakMap();

function setMessage(el, text, kind) {
  clearTimeout(noticeTimers.get(el));
  noticeTimers.delete(el);
  el.replaceChildren();
  el.className = "notice";
  el.hidden = !text;
  if (!text) return;

  el.classList.add(NOTICE_CLASS[kind] ?? "notice-info");

  const body = document.createElement("span");
  body.className = "notice-text";
  body.textContent = text;

  // A way out of every notice, including the ones that would go on their own —
  // five seconds is a long time to look at something you've already read.
  const close = document.createElement("button");
  close.type = "button";
  close.className = "notice-x";
  close.textContent = "×";
  close.title = "Dismiss";
  close.setAttribute("aria-label", "Dismiss this message");
  close.addEventListener("click", () => setMessage(el, ""));

  el.append(body, close);

  if (!NOTICE_LINGERS.has(kind)) {
    noticeTimers.set(el, setTimeout(() => setMessage(el, ""), NOTICE_LINGER_MS));
  }
}

const keyMessage = (text, kind) => setMessage($("key-msg"), text, kind);

/**
 * Validate a typed key and store it. Shared by the first-run screen and
 * Settings so there is one definition of what a good key is — the check runs in
 * the service worker, which owns the SDK, so a bad key fails at the field
 * instead of halfway through someone's first extraction.
 */
async function submitKey({ input, button, message, onSaved }) {
  const typed = input.value.trim();
  if (!typed) {
    input.focus();
    return;
  }
  button.disabled = true;
  setMessage(message, "Checking the key…", "busy");
  const result = await chrome.runtime.sendMessage({ type: "validateKey", apiKey: typed });
  button.disabled = false;

  if (!result?.ok) {
    setMessage(message, result?.error ?? "Couldn't verify that key.", "error");
    return;
  }
  await saveSettings({ apiKey: typed });
  await onSaved(typed);
}

async function openSettings() {
  if (screen === "settings" || screen === "busy") return;
  returnTo = screen;
  await renderSettings();
}

/**
 * Paint Settings from storage and show it, without touching `returnTo`.
 * Coming back from a sub-screen re-reads rather than restores — a balance may
 * have been spent, an account disconnected — but the back arrow still has to
 * point at wherever Settings was opened from, not at the sub-screen.
 */
async function renderSettings() {
  const settings = await loadSettings();
  $("cap").value = (settings.capUSD ?? DEFAULT_CAP_USD).toFixed(2);
  setSegment("textSize", settings.textSize);
  setSegment("theme", settings.theme);
  setSegment("mode", settings.mode);
  renderModeGroups(settings);
  keyMessage("");
  if (settings.apiKey) showStoredKey(settings.apiKey);
  else showKeyEntry();
  updateSpend();
  updateHistorySummary();
  markFirstGroup();
  renderGoogle();
  show("settings");
}

/**
 * Show the group the current mode uses and hide the other's. Credits is
 * further gated on being signed in — a balance belongs to an account, and
 * there's nothing to show before one exists; the Google button under Google
 * Calendar is the way to fix that.
 *
 * "Signed in" isn't only the cached token, though: a Google account can be
 * connected with no credits session yet — the inline sign-in after consent
 * failed partway (a backend hiccup), leaving a calendar connected but no
 * token. That shouldn't require going through consent again, since nothing
 * about the grant itself was the problem — getBalance's own session retry can
 * silently mint one from the account that's already there. So the fetch is
 * attempted whenever a session is plausible (a token, or an account to build
 * one from), and the row reveals itself once the answer actually says who's
 * signed in, rather than only when it already knew.
 */
async function renderModeGroups(settings) {
  const hosted = settings.mode === "hosted";
  const hasToken = hosted && Boolean(settings.hostedToken);

  // Every visibility change this function makes synchronously happens before
  // its first await. openSettings calls markFirstGroup() straight after this
  // returns — which, for an async function, is at the first await — so a
  // group hidden after that point would leave the divider rule marking a
  // group that is on its way out, and a hairline hanging above whichever one
  // actually renders first.
  $("hosted-group").hidden = !hasToken;
  paintShareRow(settings.hasShared);
  // A share link belongs to an account, so the invitation appears on exactly
  // the same condition the balance does — and disappears with it, rather than
  // sitting at the foot of a signed-out Settings offering credits to somebody
  // who has nowhere to put them.
  $("share-group").hidden = !hasToken;
  $("byok-stats").hidden = hosted;
  $("byok-key-group").hidden = hosted;
  markFirstGroup();
  if (!hosted) return;

  // A Google account with no session yet still gets a balance fetch: it can
  // mint one from the account's own refresh token, no fresh consent needed.
  if (!hasToken && (await accounts()).length === 0) return;

  setMessage($("hosted-msg"), "", "hint");
  if (hasToken) renderCredits(settings.hostedBalance);
  chrome.runtime.sendMessage({ type: "getBalance" }).then((res) => {
    if (screen !== "settings" || !res) return;
    if (res.balance != null) {
      $("hosted-group").hidden = false;
      $("share-group").hidden = false;
      renderCredits(res.balance);
      markFirstGroup(); // revealing a group changes which one leads the list
    }
  });
}

// What a full bar means. The track rescales with the balance by powers of ten
// — out of 10, then 100, then 1,000, then 10,000 — so the ten credits an
// account signs up with read as a full bar rather than a tenth of one, and a
// bought pack reads against the pack rather than against a track sized for
// somebody else's balance.
//
// The step up to the next track waits until the balance is past double the
// current one, so a pack dropped on top of leftovers (105 credits, say) stays a
// full bar out of 100 instead of collapsing to a tenth of a 1,000 track — a bar
// that shrinks when you buy is worse than a bar that sits full for a while. In
// that overhang the fill clamps; the figure above it is what carries the exact
// number anyway.
const CREDIT_BAR_BASE = 10;
const CREDIT_BAR_STEP_AT = 2;

function creditBarFull(credits) {
  let full = CREDIT_BAR_BASE;
  while (credits > full * CREDIT_BAR_STEP_AT && full < 1e12) full *= 10;
  return full;
}

/**
 * The balance, as the figure beside the label and as the width of the bar under
 * it. Credits are held in tenths server-side and arrive already formatted
 * ("9.8"), so this parses rather than assuming a number — and prints the string
 * it was given, which is the one place the exact rendering is decided.
 *
 * Spent out, the figure's slot becomes the way to fix that: a zero balance is
 * only worth stating if you're also told what to do about it. Unknown — offline
 * before the first balance read — stays a dash, because a dash is honest and
 * "Add credits" over an unread balance is not.
 */
// Where Back goes: Settings when the balance row sent us, the input screen
// when an extraction ran out mid-flight.
let creditsReturnTo = "input";


/**
 * The pack picker. Out of credits mid-extraction it explains itself as a
 * blocked run; opened from Settings it's simply the shop.
 */
function openCredits(returnTo, { blocked = false } = {}) {
  creditsReturnTo = returnTo;
  $("credits-detail").textContent = blocked
    ? "That's the credits used up. Top up and the extraction is one press away again."
    : "Credits turn your emails, screenshots, and PDFs into calendar events.";
  setMessage($("credits-msg"), "", "hint");
  show("credits");
  // Whether a friend's code can still be entered is a question only the
  // backend can answer, so the disclosure arrives after the screen does
  // rather than holding it up — it's the quiet second way to get credits,
  // not the reason anyone opened this.
  refreshRedeem();
  // After show(), which writes the generic title from SUB_TITLES. Being out of
  // credits mid-extraction is worth saying in the title bar rather than only in
  // the body — it's why the screen appeared uninvited.
  if (blocked) $("brand-title").textContent = "Out of credits";
}

// Comma-groups the integer part of an already-formatted credits string
// ("9.8", "1500", "1500.5") without touching the decimal — these strings
// arrive pre-formatted from the server, so this is presentation only.
function withThousands(value) {
  const [whole, frac] = String(value).split(".");
  const grouped = whole.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return frac !== undefined ? `${grouped}.${frac}` : grouped;
}

function renderCredits(balance) {
  const credits = Number(balance);
  const known = balance !== null && balance !== "" && Number.isFinite(credits);
  const spent = known && credits <= 0;
  const label = $("stat-credits");
  label.textContent = spent ? "Add credits" : known ? withThousands(balance) : "—";
  label.classList.toggle("is-action", spent);
  const filled = known ? Math.min(1, Math.max(0, credits / creditBarFull(credits))) : 0;
  $("credit-fill").style.width = `${(filled * 100).toFixed(1)}%`;
}

/**
 * The way into the Account screen. Shown whenever there's an account to manage
 * — including in "My key" mode, where credits are idle but signing out and
 * deleting still have to be reachable. The whole group goes with it, so an
 * account-less Settings doesn't open on a stray divider.
 */
/** First letter of the address, upper-cased. "?" until an address is known. */
function accountInitial(email) {
  return (email ?? "").trim().charAt(0).toUpperCase() || "?";
}

// The generic-person glyph for "nobody signed in" — an unfilled circle and
// silhouette, stroke-only like every other icon in this file. Sized by CSS
// (.avatar-icon) as a share of whichever avatar it's dropped into, so the
// same markup serves the 20px row and the 32px Account-screen header.
const SIGNED_OUT_ICON = `<svg class="avatar-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="8.5" r="3.4" /><path d="M5 20a7 7 0 0 1 14 0" /></svg>`;

/**
 * Paint one avatar element: the address's initial on a coloured field when
 * there is one, the outline person glyph when there isn't. The one place that
 * decides what "an avatar" looks like, so the Settings row and the Account
 * screen's own header can't drift into showing it two different ways.
 */
function renderAvatar(el, email) {
  const signedIn = Boolean(email);
  el.classList.toggle("avatar-empty", !signedIn);
  el.innerHTML = "";
  if (signedIn) el.textContent = accountInitial(email);
  else el.insertAdjacentHTML("beforeend", SIGNED_OUT_ICON);
}

/**
/**
 * Which group the divider rule has to stand down for. Re-run whenever a
 * group's visibility changes — signing in reveals the account row after the
 * screen is already up, and it must not arrive under a hairline.
 */
function markFirstGroup() {
  const groups = [...document.querySelectorAll("#screen-settings .settings-group")];
  const first = groups.find((group) => !group.hidden);
  for (const group of groups) group.classList.toggle("group-first", group === first);
}

/** Reflect a value in a segmented control (Small | Large, Light | Dark). */
function setSegment(pref, value) {
  const group = document.querySelector(`.segmented[data-pref="${pref}"]`);
  // A control that isn't in the markup — "Runs on", while credits are the only
  // engine — is nothing to reflect, not a bug worth throwing over.
  if (!group) return;
  for (const b of group.querySelectorAll("button")) {
    b.setAttribute("aria-checked", String(b.dataset.value === value));
  }
}

// Segmented preferences apply and save on click.
for (const group of document.querySelectorAll(".segmented[data-pref]")) {
  group.addEventListener("click", async (e) => {
    const button = e.target.closest("button[data-value]");
    if (!button) return;
    const pref = group.dataset.pref;
    const value = button.dataset.value;
    setSegment(pref, value);
    if (pref === "mode") {
      // Not a display pref: swap which settings group is showing. Whatever
      // the new mode still needs — a sign-in, a key — is asked for on the
      // next extraction rather than blocking the switch here.
      await saveSettings({ mode: value });
      renderModeGroups(await loadSettings());
      return;
    }
    const { size, theme } = document.documentElement.dataset;
    applyPrefs({ textSize: size, theme, [pref]: value });
    await saveSettings({ [pref]: value });
  });
}

async function closeSettings() {
  // Leaving the first-run screens re-runs the gate: a key added here should
  // land on the input screen, not back on "One thing to set up". "credits"
  // re-runs it too — a mode switch in Settings changes where back should go.
  if (["setup", "consent", "mode", "credits"].includes(returnTo)) return boot();
  show(returnTo);
}

// The gear closes Settings from any level; the back arrow steps out one level
// at a time — History or Account → Settings → wherever Settings was opened from.
$("settings-btn").addEventListener("click", () =>
  SETTINGS_SCREENS.has(screen) ? closeSettings() : openSettings()
);
$("settings-back").addEventListener("click", async () => {
  if (screen === "edit") {
    if (editBusy) return; // the save is already gone; let it land
    // Unsaved changes are worth a question — they're typed, not generated, and
    // there's no stash to recover them from.
    if (hasEditChanges()) openReviewConfirm();
    else closeEditor();
    return;
  }
  if (screen === "review") {
    // Ask before throwing the batch away — it cost credits to produce, and any
    // edits go with it. The overlay is fixed to the viewport, so it needs no
    // scrolling to be seen however far down the list we are. While an add is
    // in flight there's nothing to discard — the events are on their way.
    if (pending === "add") return;
    openReviewConfirm();
    return;
  }
  if (screen === "history") {
    updateHistorySummary();
    show("settings");
    return;
  }
  if (screen === "purchases") {
    // Two levels under Settings, so back is Account — the screen that sent us,
    // and which is still painted from the same reply this list came from.
    show("account");
    return;
  }
  if (screen === "account") {
    // The balance may have been spent or an account disconnected while the
    // sub-screen was up, so Settings is re-read rather than restored.
    await renderSettings();
    return;
  }
  if (screen === "credits") {
    // Credits is a sub-screen of Settings when opened from the balance row,
    // but it also appears uninvited when an extraction runs out mid-flight —
    // and then back belongs to the input screen it interrupted, not Settings.
    if (creditsReturnTo === "settings") {
      await renderSettings();
    } else {
      show(creditsReturnTo);
    }
    return;
  }
  if (screen === "share") {
    // Sharing can't change a balance or an account, so unlike the sub-screens
    // above this one has nothing to re-read — except that redeeming a code on
    // the way through Credits can, and renderSettings is cheap. Consistency
    // with its siblings is worth more here than saving a storage read.
    await renderSettings();
    return;
  }
  closeSettings();
});

// Preference saves as it changes — no Save button for one number.
$("cap").addEventListener("change", () => {
  const cap = Number($("cap").value);
  if (!Number.isFinite(cap) || cap <= 0) {
    $("cap").value = DEFAULT_CAP_USD.toFixed(2);
    return;
  }
  $("cap").value = cap.toFixed(2);
  saveSettings({ capUSD: cap });
});

$("key-change").addEventListener("click", () => showKeyEntry(true));

// Removing the key is the only in-product way to revoke access short of
// uninstalling, so it belongs here rather than being implied by "Change".
$("key-remove").addEventListener("click", async () => {
  await saveSettings({ apiKey: "" });
  showKeyEntry();
  keyMessage("Removed from this device. Revoke it in the Anthropic console too.", "hint");
});

$("key-save").addEventListener("click", () =>
  submitKey({
    input: $("apiKey"),
    button: $("key-save"),
    message: $("key-msg"),
    onSaved: (key) => {
      showStoredKey(key);
      keyMessage("Key verified and saved.", "ok");
    },
  })
);

$("apiKey").addEventListener("keydown", (e) => {
  if (e.key === "Enter") $("key-save").click();
});

/* ---------------------------------------------------------------- google -- */

// Connected Calendars gets a headed run in Settings: Add in its head row opens
// the provider list, and each account row leads to that account's screen.
// Google's consent window takes focus, which destroys the popup — so Connect
// only *starts* the flow; the worker owns the rest, and its outcome (the new
// account, or a stashed error) is picked up next time Settings opens.

function googleError(text) {
  setMessage($("google-error"), text ?? "", "error");
}

function startConnect() {
  closeAddCalendar();
  googleError("");
  send({ type: "connectGoogle" });
}

/* The provider list under Add. Open state lives on the button's aria-expanded
   so there is one source of truth for it, styling included — the caret flips
   off the same attribute. */

function addCalendarOpen() {
  return $("add-calendar").getAttribute("aria-expanded") === "true";
}

function setAddCalendarOpen(open) {
  $("add-calendar").setAttribute("aria-expanded", open ? "true" : "false");
  $("add-calendar-menu").hidden = !open;
}

function closeAddCalendar() {
  setAddCalendarOpen(false);
}

function googleAccountRow(account) {
  const wrap = document.createElement("div");
  wrap.className = "gcal-account";

  // The row is itself the way into that account's screen — no chevron on the
  // right, because a column of them down the section was more arrow than
  // information. Disconnecting still lives behind that screen, next to the
  // other things you might do about an account: a one-tap delete sitting in a
  // list is a misclick waiting to happen.
  const head = document.createElement("button");
  head.type = "button";
  head.className = "pref pref-link gcal-row";
  head.title = `Manage ${account.email}`;
  head.setAttribute("aria-label", `Manage ${account.email}`);

  const label = document.createElement("span");
  label.className = "gcal-email";
  const email = document.createElement("span");
  email.textContent = account.email;
  label.append(email);

  head.append(label);
  head.addEventListener("click", () => openAccount(account.sub));
  wrap.append(head);

  if (account.needsReconnect) {
    const row = document.createElement("div");
    row.className = "pref";
    const note = document.createElement("span");
    note.className = "muted small";
    note.textContent = account.reconnectReason || "Google needs a fresh sign-in.";
    const again = document.createElement("button");
    again.type = "button";
    again.className = "linkish";
    again.textContent = "Reconnect";
    again.addEventListener("click", startConnect);
    row.append(note, again);
    wrap.append(row);
    return wrap;
  }

  // The account's calendars land here once the worker answers. Rendered empty
  // first so the account rows are on screen immediately: a live listing is a
  // network round trip per account, and blanking the section for its duration
  // would read as Settings having lost the accounts.
  const cals = document.createElement("div");
  cals.className = "gcal-cals";
  cals.setAttribute("aria-label", `Calendars on ${account.email}`);
  const loading = document.createElement("p");
  loading.className = "muted small";
  loading.textContent = "Loading calendars…";
  cals.append(loading);
  wrap.append(cals);

  return wrap;
}

/**
 * Fill every account's calendar list from one answer. These rows are a
 * reference, not a control: events go to the primary calendar unless the
 * review screen says otherwise, so there is no default to set here — only the
 * colour each calendar already wears in Google Calendar, so it's recognisable
 * when the review screen does offer a choice.
 */
function fillCalendars(slots, info) {
  for (const [sub, cals] of slots) {
    const mine = info.targets.filter((t) => t.accountSub === sub);
    if (!mine.length) continue;
    cals.replaceChildren();

    // The whole list is the stand-in the worker synthesises when an account's
    // listing fails. Say so, rather than passing a guess off as their calendars.
    if (mine.every((t) => t.fallback)) {
      const note = document.createElement("p");
      note.className = "muted small";
      note.textContent = "Couldn't load this account's calendars.";
      cals.append(note);
      continue;
    }

    for (const t of mine) {
      const row = document.createElement("div");
      row.className = "gcal-cal";
      const swatch = document.createElement("span");
      swatch.className = "cal-swatch";
      setSwatchColor(swatch, t.color);
      const name = document.createElement("span");
      name.textContent = calendarName(t);
      row.append(swatch, name);
      cals.append(row);
    }
  }
}

async function renderGoogle({ refresh = true } = {}) {
  const [list, { googleConnectError, hostedSignInError }] = await Promise.all([
    accounts(),
    chrome.storage.session.get(["googleConnectError", "hostedSignInError"]),
  ]);

  // A connect that failed after this popup died left its reason here. Both
  // halves of the one flow report here: googleConnectError means no account at
  // all, hostedSignInError means the calendar is connected but the session
  // exchange didn't land — recoverable by signing in again, but only if it's
  // said out loud rather than left stashed.
  const failure = googleConnectError || hostedSignInError;
  if (failure) {
    googleError(failure);
    chrome.storage.session.remove(["googleConnectError", "hostedSignInError", "connectFailed"]);
  }

  // No account yet: "Add calendar" reads as "another one", which there isn't a
  // first of — the full Google button takes over as the way in, and gives way
  // to the provider list once there's an account for it to add alongside.
  const signedIn = list.length > 0;
  $("add-calendar").hidden = !signedIn;
  $("google-signin").hidden = signedIn;
  $("google-signin").disabled = !clientConfigured();

  // The header's account button opens the account credits belong to — the
  // first connected one, which is how hosted.js resolves the identity too.
  // Nothing to open before there's an account, so record that and let the one
  // place that owns the button decide whether it shows.
  hasAccount = signedIn;
  paintAccountButton(screen);

  // An unconfigured build disables the provider that would fail, not the way
  // in to the list — the Outlook row is still worth reading, and the group's
  // error below says why Google is out.
  $("add-google").disabled = !clientConfigured();

  // Settings re-renders on the worker's say-so (a connect landing, an error
  // arriving), which can happen with the list open. Collapse it rather than
  // leaving a menu standing over freshly changed rows.
  closeAddCalendar();

  const box = $("google-accounts");
  box.replaceChildren();
  const slots = new Map();
  for (const account of list) {
    const wrap = googleAccountRow(account);
    if (!account.needsReconnect) slots.set(account.sub, wrap.querySelector(".gcal-cals"));
    box.append(wrap);
  }

  if (!clientConfigured()) {
    googleError("This build has no Google OAuth client configured, so sign-in is unavailable.");
  }

  // Calendar names come from the worker — the popup never calls the Calendar
  // API itself. Opening Settings asks for a live listing so a calendar just
  // made in Google is here; the review picker keeps its free cached read.
  if (!slots.size) return;
  const info = await refreshTargets({ refresh });
  // Settings may have been closed during the round trip.
  if (box.isConnected) fillCalendars(slots, info);
}

$("google-signin").addEventListener("click", startConnect);
$("add-google").addEventListener("click", startConnect);
$("account-open").addEventListener("click", () => openAccount());

$("add-calendar").addEventListener("click", (e) => {
  // Without this the document listener below sees the same click travel up and
  // closes what this just opened.
  e.stopPropagation();
  setAddCalendarOpen(!addCalendarOpen());
});

// Click anywhere else, or Escape, dismisses it — the ordinary way out of a
// menu. Escape runs in the capture phase so an open list is what it closes,
// ahead of anything further in that would rather treat it as "go back".
document.addEventListener("click", (e) => {
  if (!addCalendarOpen()) return;
  // The button and the list it opens are siblings now, so "outside" means
  // outside both — the list spans the section, the button sits in its head row.
  const inside =
    $("add-calendar").contains(e.target) || $("add-calendar-menu").contains(e.target);
  if (!inside) closeAddCalendar();
});

document.addEventListener(
  "keydown",
  (e) => {
    if (e.key !== "Escape" || !addCalendarOpen()) return;
    e.stopPropagation();
    closeAddCalendar();
    $("add-calendar").focus();
  },
  true,
);

// The connect flow finishes in the worker, usually seconds after this popup
// has already been reopened — so a freshly connected account (or its failure)
// has to land on an already-rendered Settings screen, not wait for the next
// visit. Re-render when the account list itself changes; the signature check
// keeps this popup's own writes (starring a calendar tweaks the same key)
// from redrawing the section mid-interaction.
const accountsSig = (list) =>
  (Array.isArray(list) ? list : []).map((a) => `${a.sub}:${a.needsReconnect ? 1 : 0}`).join();

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && changes.googleAccounts) {
    const { oldValue, newValue } = changes.googleAccounts;
    if (accountsSig(oldValue) === accountsSig(newValue)) return;
    refreshTargets();
    if (screen === "settings") renderGoogle();
  } else if (
    area === "session" &&
    (changes.googleConnectError?.newValue || changes.hostedSignInError?.newValue) &&
    screen === "settings"
  ) {
    renderGoogle();
  } else if (area === "session" && changes.pendingDraft?.newValue?.prefillOnly) {
    // The context menu stashes the selection twice: a flattened copy in the
    // click's own turn, then the exact text — line breaks intact — once the
    // page answers. A popup that booted between the two is holding the
    // flattened copy; swap in the correction, but only while the box still
    // says exactly what the stale stash said — the moment the user has
    // touched it, their text wins.
    const { oldValue, newValue } = changes.pendingDraft;
    if (
      screen === "input" &&
      oldValue?.prefillOnly &&
      $("text").value === oldValue.text &&
      $("text").value !== newValue.text
    ) {
      $("text").value = newValue.text;
    }
  }
});

/* --------------------------------------------------------------- history -- */

// What the extension has put on the calendar, and the way to take it off again.
// The list is read fresh from storage every time it's shown: the worker is the
// one that writes it (on add, and after each delete), so the popup never holds
// a copy that could drift.

const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;

async function updateHistorySummary() {
  const { added, opened, lastAt } = summarize(await loadHistory());
  // Just the total count, however the events were added — the row's own
  // label already says what it is, and "opened" is an implementation detail
  // (the no-account fallback) that doesn't belong in a one-line summary.
  const total = added + opened;
  $("history-summary").textContent = total ? plural(total, "event") : "Nothing yet";
  $("history-open").title = lastAt ? `Last added ${new Date(lastAt).toLocaleString()}` : "";
}

// Events removed during this popup session. They stay in the list, struck
// through, with an Undo in place of Remove — a change of heart is a click
// away, and it survives a trip out to Settings and back. In-memory on
// purpose: the offers lapse when the popup closes, so a fresh open shows
// only what's actually on the calendar; removed events aren't listed.
const justRemoved = new Set();

// A Remove or Undo here is one small change to one row, so it happens in
// place: the row's own button says what's running and the rest of the list is
// frozen, rather than the whole popup flipping to the busy screen and back for
// a delete that's usually over in well under a second. `{ ids, verb }` while a
// change is in flight, null otherwise.
let historyBusy = null;

// The last history the list was painted from, so an in-flight change can
// repaint the buttons immediately instead of waiting on a storage read.
let historyCache = [];

// Batches shown before "Show older" is offered. Chrome caps a popup at 600px
// tall, so a long history is revealed a chunk at a time rather than as one
// scroll-hunt. The limit resets on the way in from Settings and is left alone
// across the re-renders a Remove or Undo causes, so the view doesn't collapse
// under someone mid-way down the list.
const HISTORY_PAGE = 5;
let historyLimit = HISTORY_PAGE;

async function openHistory() {
  const history = await loadHistory();
  renderHistory(history);
  show("history");
}

/** When the event happened, in the same terms the review cards use. */
function describeWhen(e) {
  if (!e.start) return "";
  const start = new Date(e.all_day ? `${datePart(e.start)}T00:00:00` : e.start);
  if (Number.isNaN(start.getTime())) return e.start;
  const day = start.toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric" });
  if (e.all_day) return day;
  return `${day}, ${start.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" })}`;
}

function renderHistory(history) {
  historyCache = history;
  const list = $("history-list");
  list.replaceChildren();

  // Removed events are only shown while their Undo is still on offer, and a
  // batch with nothing left to show is skipped entirely.
  const visible = history
    .map((batch) => ({ batch, events: batch.events.filter((e) => !e.removedAt || justRemoved.has(e.id)) }))
    .filter(({ events }) => events.length);
  const hidden = Math.max(0, visible.length - historyLimit);
  $("history-more").hidden = hidden === 0;
  $("history-more").textContent = `Show older (${hidden} more)`;

  for (const { batch, events } of visible.slice(0, historyLimit)) {

    const box = document.createElement("div");
    box.className = "history-batch";

    // Just when the batch was added; the rows below say what's in it.
    const head = document.createElement("div");
    head.className = "history-head";
    head.textContent = new Date(batch.at).toLocaleString(undefined, {
      month: "short",
      day: "numeric",
      hour: "numeric",
      minute: "2-digit",
    });
    box.append(head);

    for (const e of events) {
      const row = document.createElement("div");
      row.className = "result";
      if (e.removedAt) row.classList.add("removed");

      const main = document.createElement("span");
      main.className = "history-title";
      // The title opens the event for editing rather than leaving for Google —
      // the card it opens carries the link there, so the trip is still one
      // click. A removed event has nothing to edit until it's restored, and a
      // template batch never had anything server-side to edit at all.
      if (!batch.viaTemplate && e.id && !e.removedAt) {
        main.append(buildTitleButton(e.title, e.id, "history"));
      } else {
        main.textContent = e.title || "(untitled)";
      }
      const sub = document.createElement("span");
      sub.className = "muted";
      sub.textContent = describeWhen(e);
      // A repeating event is one calendar entry but many days; saying so here
      // matters most on Remove, which takes the whole series off at once.
      if (e.recurrence) {
        sub.textContent += " · repeats";
        sub.title = describeRule(e.recurrence);
      }
      if (sub.textContent) main.append(document.createTextNode(" "), sub);
      row.append(main);

      if (e.removedAt) {
        const undo = document.createElement("button");
        undo.type = "button";
        undo.className = "linkish undo";
        undo.textContent = "Undo";
        undo.title = `Put “${e.title || "(untitled)"}” back on your calendar`;
        undo.addEventListener("click", () => startRestore([e.id]));
        markInFlight(undo, e.id);
        row.append(undo);
      } else if (!batch.viaTemplate && e.id) {
        const remove = document.createElement("button");
        remove.type = "button";
        remove.className = "linkish";
        remove.textContent = "Remove";
        remove.title = `Remove “${e.title || "(untitled)"}” from your calendar`;
        remove.addEventListener("click", () => startUndo([e.id]));
        markInFlight(remove, e.id);
        row.append(remove);
      }
      box.append(row);
    }

    if (batch.viaTemplate) {
      const note = document.createElement("p");
      note.className = "muted small";
      note.textContent = "Saved by you in the tab that opened, so it can't be removed from here.";
      box.append(note);
    }

    list.append(box);
  }

  $("history-empty").hidden = visible.length > 0;
}

/** Only failures are worth a line; success shows in the list itself. */
function historyMessage(text, kind = "error") {
  setMessage($("history-msg"), text, kind);
}

/**
 * Dress a row's button for the change in flight. The row being changed reads
 * as a status line rather than a link; the rest are left looking as they were
 * but are inert, so a second click can't race the first — the one thing the
 * busy screen was buying us, kept without the screen.
 */
function markInFlight(button, id) {
  // Opening an event is a read, so it doesn't freeze the list the way a delete
  // does — but the row still has to say it's doing something, and the status
  // slot is where a row says things.
  if (opening) {
    button.disabled = true;
    if (opening === id) {
      button.textContent = "Opening…";
      button.classList.add("pending");
    }
    return;
  }
  if (!historyBusy) return;
  button.disabled = true;
  if (!historyBusy.ids.has(id)) return;
  button.textContent = `${historyBusy.verb}…`;
  button.classList.add("pending");
}

/** Note what's in flight and repaint the list around it, in place. */
function startChange(ids, verb, type) {
  if (!ids.length || historyBusy || opening) return;
  historyMessage("");
  historyBusy = { ids: new Set(ids), verb };
  renderHistory(historyCache);
  armWatchdog();
  send({ type, eventIds: ids });
}

function startUndo(ids) {
  startChange(ids, "Removing", "undoEvents");
}

function startRestore(ids) {
  startChange(ids, "Restoring", "restoreEvents");
}

/**
 * The change is done: drop the in-flight state and repaint from storage. If
 * the user has moved on in the meantime there's nothing to repaint — History
 * is rebuilt from storage on the way in, so the next visit tells the truth.
 */
async function finishChange(results, trouble) {
  stopWatchdog();
  historyBusy = null;
  if (screen !== "history") return;
  await openHistory();
  const bad = results.filter((r) => !r.ok);
  if (bad.length) {
    const first = bad[0];
    historyMessage(`${trouble} ${first.title || "(untitled)"}: ${first.error}`);
  }
}

async function renderUndone(msg) {
  for (const r of msg.results) if (r.ok) justRemoved.add(r.id);
  await finishChange(msg.results, "Couldn't remove");
}

async function renderRestored(msg) {
  for (const r of msg.results) if (r.ok) justRemoved.delete(r.id);
  await finishChange(msg.results, "Couldn't restore");
}

/* ------------------------------------------------------------------ edit -- */

// Editing an event that's already on the calendar, reached by clicking its
// title in History or on the Done screen.
//
// The card is the review card — same fields, same validation, same date rules.
// What's different is where it's filled from and what leaving it does. It's
// filled from Google, because the History record never stored the location or
// the notes and the event may have been changed in Google Calendar since we
// wrote it. And Save sends only the difference between what Google handed over
// and what's on screen now: a whole event body built from what we happen to
// know would clear every field we don't.

// The card's own object, mutated live by the inputs, and a frozen copy of what
// it started as. The gap between them is the edit.
let editing = null; // { id, from, event, snapshot } while the card is open
let editingBatch = null; // [{ id, event, snapshot }] while every card is open at once

// The id of an event whose card is being fetched. A read, so unlike a delete it
// doesn't freeze the list — but it does need to be visible, and to not be
// started twice.
let opening = null;

let editBusy = false; // a save or a delete is in flight
let editDeleting = false; // the in-flight thing is a delete, not a save

// The button's resting label, restored after every "Updating…". A function:
// the whole-batch editor pluralises it.
const updateLabel = () => (editingBatch ? "Update events" : "Update event");

// The Done screen's last render, so a row can be repainted without the batch
// being re-sent — the History list's `historyCache` by another name.
let doneCache = null;

const editMessage = (text, kind = "error") => setMessage($("edit-msg"), text, kind);
const doneMessage = (text, kind = "error") => setMessage($("done-msg"), text, kind);

// The way out to Google Calendar: the standard leave-the-page arrow.
const EXIT_SVG =
  '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" ' +
  'stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
  '<path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6M15 3h6v6M10 14 21 3" />' +
  "</svg>";

/** A row title that opens the editor instead of leaving for Google. */
function buildTitleButton(title, id, from) {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "linkish title-btn";
  button.textContent = title || "(untitled)";
  button.title = `Edit “${title || "(untitled)"}”`;
  button.disabled = Boolean(opening) || Boolean(historyBusy);
  if (opening === id) button.classList.add("pending");
  button.addEventListener("click", () => openEditor(id, from));
  return button;
}

/** Repaint whichever list the card was opened from, without re-reading it. */
function repaintOrigin() {
  if (screen === "history") renderHistory(historyCache);
  else if (screen === "done" && doneCache) renderDone(doneCache);
}

/** Say something on whichever list we're standing on. */
function originMessage(text, kind = "error") {
  if (screen === "history") historyMessage(text, kind);
  else if (screen === "done") doneMessage(text, kind);
}

function openEditor(id, from) {
  if (opening || editBusy || historyBusy) return;
  opening = id;
  editFrom = from;
  originMessage("");
  repaintOrigin();
  armWatchdog();
  send({ type: "editEvent", eventId: id });
}

// Where the card was opened from, held outside `editing` because it's needed
// before the event arrives — including when it never does.
let editFrom = "history";

function renderEditor(msg) {
  stopWatchdog();
  opening = null;
  if (!msg.ok) {
    repaintOrigin();
    originMessage(msg.error);
    return;
  }

  editing = { id: msg.event.id, from: editFrom, event: msg.event, snapshot: null };
  editingBatch = null;
  $("edit-save").textContent = updateLabel();

  const box = $("edit-card");
  box.replaceChildren(buildCard(editing.event, 0, "", { standalone: true, onDelete: () => openDeleteConfirm(editing) }));

  // Snapshot *after* the card is built: building it normalises the repeat rule
  // in place, and a normalisation nobody asked for isn't an edit to send.
  editing.snapshot = structuredClone(editing.event);

  const link = $("edit-open");
  link.href = editing.event.htmlLink || "#";
  link.hidden = !editing.event.htmlLink;

  editMessage("");
  refreshEditSave();
  show("edit");
}

/**
 * What the user actually touched. Times move as a set: Google rejects a start
 * and end of different kinds, and the all-day flag is what decides the kind, so
 * a change to any one of the three re-sends all three.
 */
function changesFor(entry) {
  if (!entry?.snapshot) return {};
  const was = entry.snapshot;
  const now = entry.event;
  const changes = {};
  for (const field of ["title", "location", "description", "recurrence", "transparency", "visibility"]) {
    if ((now[field] ?? "") !== (was[field] ?? "")) changes[field] = now[field] ?? "";
  }
  if (Boolean(now.conference) !== Boolean(was.conference)) changes.conference = Boolean(now.conference);
  if (now.start !== was.start || now.end !== was.end || Boolean(now.all_day) !== Boolean(was.all_day)) {
    changes.start = now.start;
    changes.end = now.end;
    changes.all_day = Boolean(now.all_day);
  }
  return changes;
}

const editChanges = () => changesFor(editing);

/** The batch entries whose cards have been touched since they were built. */
const batchDirty = () =>
  (editingBatch ?? []).filter((entry) => Object.keys(changesFor(entry)).length);

const hasEditChanges = () =>
  editingBatch ? batchDirty().length > 0 : Object.keys(editChanges()).length > 0;

function refreshEditSave() {
  $("edit-save").disabled = editBusy || !hasEditChanges();
  // The trashes live inside the cards — one per card in the batch editor —
  // and a save or delete in flight freezes them all.
  for (const trash of $("edit-card").querySelectorAll(".card-remove")) trash.disabled = editBusy;
}

function saveEdit() {
  if (editBusy || !hasEditChanges()) return;
  editBusy = true;
  editMessage("");
  refreshEditSave();
  $("edit-save").textContent = "Updating…";
  armWatchdog();
  if (editingBatch) {
    const updates = batchDirty().map((entry) => ({ eventId: entry.id, changes: changesFor(entry) }));
    send({ type: "updateBatch", updates });
  } else {
    send({ type: "updateEvent", eventId: editing.id, changes: editChanges() });
  }
}

function renderSaved(msg) {
  stopWatchdog();
  editBusy = false;
  $("edit-save").textContent = updateLabel();

  if (!msg.ok) {
    // The card keeps its edits: the failure says the calendar didn't take them,
    // not that they were wrong, and retyping them would be the real insult.
    editMessage(msg.error);
    refreshEditSave();
    return;
  }

  // The Done screen renders from a message that's long since been delivered, so
  // its copy of the title — and the date beside it — has to be corrected by
  // hand. History re-reads.
  if (doneCache) {
    for (const r of doneCache.results) {
      if (r.id !== msg.event.id) continue;
      r.title = msg.event.title;
      r.start = msg.event.start;
      r.all_day = msg.event.all_day;
    }
  }
  closeEditor();
}

/** Leave the card, saved or not, for wherever it was opened from. */
function closeEditor() {
  const from = editing?.from ?? editFrom;
  editing = null;
  editingBatch = null;
  if (from === "done" && doneCache) renderDone(doneCache);
  else if (from === "done") show("done");
  else openHistory();
}

/* ---------------------------------------------------- whole-batch editing -- */

// The whole-batch editor's entry point was Done's back arrow, which is gone —
// the Done screen keeps only the gear, and its row titles open events one at
// a time. The render/save machinery below stays: it's what a future entry
// point would call, and the worker still answers editBatch.

function renderBatchEditor(msg) {
  stopWatchdog();
  opening = null;
  if (!msg.ok) {
    repaintOrigin();
    originMessage(msg.error);
    return;
  }

  editing = null;
  editingBatch = msg.events.map((event) => ({ id: event.id, event, snapshot: null }));

  const box = $("edit-card");
  // Each entry keeps a handle on its card so a delete can drop just that one;
  // the others are mid-edit and mustn't be rebuilt out from under the typing.
  box.replaceChildren(
    ...editingBatch.map(
      (entry, i) =>
        (entry.card = buildCard(entry.event, i, "", { standalone: true, onDelete: () => openDeleteConfirm(entry) }))
    )
  );

  // Snapshot *after* the cards are built, for the same reason the single
  // editor does: building normalises the repeat rule in place.
  for (const entry of editingBatch) entry.snapshot = structuredClone(entry.event);

  // One link can't stand for many events; the titles on the Done screen carry
  // the per-event way out already.
  $("edit-open").hidden = true;

  $("edit-save").textContent = updateLabel();
  editMessage(
    msg.failed?.length
      ? `${msg.failed.length} of the events couldn't be opened — the rest are here.`
      : "",
    "hint"
  );
  refreshEditSave();
  show("edit");
}

function renderBatchSaved(msg) {
  stopWatchdog();
  editBusy = false;
  $("edit-save").textContent = updateLabel();

  const saved = msg.results.filter((r) => r.ok);
  const failed = msg.results.filter((r) => !r.ok);

  // The Done screen renders from a message that's long since been delivered,
  // so its copies of the titles and dates are corrected by hand, like the
  // single save.
  if (doneCache) {
    for (const r of saved) {
      for (const row of doneCache.results) {
        if (row.id !== r.event.id) continue;
        row.title = r.event.title;
        row.start = r.event.start;
        row.all_day = r.event.all_day;
      }
    }
  }

  if (!failed.length) return closeEditor();

  // The saved cards fall clean — their snapshots catch up — so the Update
  // button now speaks only for the events still in trouble, and their cards
  // keep the edits rather than making anyone retype them.
  for (const r of saved) {
    const entry = editingBatch?.find((e) => e.id === r.eventId);
    if (entry) entry.snapshot = structuredClone(entry.event);
  }
  editMessage(
    `${saved.length ? `Updated ${saved.length}. ` : ""}${failed.length} couldn't be updated: ${failed[0].error}`
  );
  refreshEditSave();
}

/**
 * Go to Google Calendar without leaving this screen.
 *
 * A Chrome popup closes the instant it loses focus, and no API changes that —
 * so "open the calendar and keep the popup" can only mean opening the tab
 * without going to it. The tab waits in the strip; the card, and anything typed
 * into it, is still here. Modifier clicks already behave this way natively, so
 * they're left to the browser.
 */
$("edit-open").addEventListener("click", (e) => {
  if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
  const url = $("edit-open").href;
  if (!url || url.endsWith("#")) return;
  e.preventDefault();
  chrome.tabs.create({ url, active: false });
  editMessage("Opened in a background tab — switch to it when you're ready.", "hint");
});

$("edit-save").addEventListener("click", saveEdit);

/* ----------------------------------------------------------- edit delete -- */

// Deleting from a card rides the same machinery as History's Undo — the
// worker flags the removal in storage, so History stays truthful and can offer
// Restore afterwards. Unlike Undo, though, this asks first: there's no list
// row left behind with a Restore button to catch a slip.

// Which card's trash was clicked: `editing` in the single editor, one of
// `editingBatch`'s entries in the whole-batch one. Held while the confirm is
// up, because by the time Delete is clicked the click no longer says.
let deleteTarget = null;

function openDeleteConfirm(entry) {
  if (editBusy || !entry) return;
  deleteTarget = entry;
  const title = entry.event.title || "(untitled)";
  $("edit-confirm-text").textContent = `Delete “${title}” from your calendar?`;
  $("edit-confirm").hidden = false;
  // Land on the safe answer: Enter keeps the event, deleting takes a real click.
  $("edit-keep").focus();
}

function closeDeleteConfirm() {
  deleteTarget = null;
  $("edit-confirm").hidden = true;
}

function startDelete() {
  const target = deleteTarget;
  closeDeleteConfirm();
  if (editBusy || !target) return;
  editBusy = true;
  editDeleting = true;
  editMessage("Deleting…", "busy");
  refreshEditSave();
  armWatchdog();
  send({ type: "undoEvents", eventIds: [target.id] });
}

/**
 * The delete came back. Failure keeps the card and its edits. Success drops
 * the card: the single editor leaves for wherever it was opened from, the
 * whole-batch editor stays put with one card fewer — the others are still
 * being edited — and only leaves once the last card is gone.
 */
async function renderEditDeleted(msg) {
  stopWatchdog();
  editBusy = false;
  editDeleting = false;
  const r = msg.results?.[0];
  if (!r?.ok) {
    editMessage(r?.error ?? "That event couldn't be deleted.");
    refreshEditSave();
    return;
  }
  // Same bookkeeping as History's Undo, so the removed event stays visible
  // there with a Restore offer — which is also this delete's way back.
  justRemoved.add(r.id);
  // The Done screen's copy of the batch would offer this event to the next
  // "Go back", which could only fail to open it.
  if (doneCache) {
    for (const row of doneCache.results) if (row.id === r.id) row.removed = true;
  }

  if (editingBatch) {
    const entry = editingBatch.find((e) => e.id === r.id);
    const title = entry?.event?.title || r.title || "(untitled)";
    editingBatch = editingBatch.filter((e) => e !== entry);
    entry?.card?.remove();
    if (editingBatch.length) {
      editMessage(`Deleted “${title}”. You can restore it from History.`, "hint");
      refreshEditSave();
      return;
    }
    editingBatch = null;
    if (doneCache) renderDone(doneCache);
    else show("done");
    setMessage($("done-msg"), `Deleted “${title}”. You can restore it from History.`, "hint");
    return;
  }

  const from = editing?.from ?? editFrom;
  const title = editing?.event?.title || r.title || "(untitled)";
  editing = null;
  if (from === "done") {
    // The Done screen still lists the event, so the row needs a line saying
    // where it went — History is where the Restore offer lives.
    if (doneCache) renderDone(doneCache);
    else show("done");
    setMessage($("done-msg"), `Deleted “${title}”. You can restore it from History.`, "hint");
  } else {
    // History re-reads from storage; the removed row and its Restore button
    // say everything a message would.
    await openHistory();
  }
}

// The trash itself is built into the card (see buildCard's onDelete), so its
// listener rides along there; only the overlay's controls are static markup.
$("edit-keep").addEventListener("click", closeDeleteConfirm);
$("edit-delete-go").addEventListener("click", startDelete);

// A click on the dimmed screen around the card is a "no", same as the review
// overlay reads it.
$("edit-confirm").addEventListener("click", (e) => {
  if (e.target === $("edit-confirm")) closeDeleteConfirm();
});

// The card mutates its event object directly, without announcing it, so Save
// watches the fields instead. Both event kinds are needed: text boxes report
// "input", the date fields and the two selects report "change".
for (const kind of ["input", "change"]) {
  $("edit-card").addEventListener(kind, refreshEditSave);
}

// Coming back in from Settings keeps the Undo offers: wandering off to
// another screen after a removal shouldn't cost the change of heart. The set
// is in-memory, so the offers lapse when the popup closes — every fresh open
// shows only what's actually on the calendar.
$("history-open").addEventListener("click", () => {
  historyLimit = HISTORY_PAGE;
  historyMessage("");
  openHistory();
});

$("history-more").addEventListener("click", () => {
  historyLimit += HISTORY_PAGE;
  openHistory();
});

/* --------------------------------------------------------------- account -- */

// The hosted account, minus its balance: what it has bought, the way out of it,
// and the way to end it. A screen under Settings on the same footing as
// History, and the reason Settings no longer carries a "Signed in as" row —
// the address is the Account row's teaser, and the three things you might
// actually do about it are all one level down.

const accountMessage = (text, kind = "error") => setMessage($("account-msg"), text, kind);

/**
 * The Purchases screen's one line. "Loading…" and "Nothing bought yet" are
 * content, not notices — there's nothing to dismiss and nothing went wrong —
 * so they stay plain muted text. A failure to load is a notice like any other,
 * and says so by passing a tier.
 */
function purchasesNote(text, kind = "") {
  const el = $("purchases-note");
  if (kind) {
    setMessage(el, text, kind);
    return;
  }
  setMessage(el, ""); // clears any notice still up, and its timer with it
  el.className = "muted small";
  el.textContent = text;
  el.hidden = !text;
}

/** Back to the un-asked state, so the next visit doesn't open mid-confirm. */
function resetDeleteConfirm() {
  $("account-confirm").hidden = true;
  $("account-actions").hidden = false;
  $("account-delete-yes").disabled = false;
}

function renderPurchases(list) {
  const box = $("purchases-list");
  box.replaceChildren();
  for (const purchase of list) {
    const row = document.createElement("div");
    row.className = "pref";
    const when = document.createElement("span");
    when.className = "muted small";
    when.textContent = new Date(purchase.at).toLocaleDateString(undefined, {
      month: "short",
      day: "numeric",
      year: "numeric",
    });
    const what = document.createElement("span");
    what.className = "pref-value";
    const credits = Number(purchase.credits);
    what.textContent = `${withThousands(credits)} credit${credits === 1 ? "" : "s"}`;
    row.append(when, what);
    box.append(row);
  }
}

// Which account the open Account screen is about, so its buttons act on the
// row that was tapped rather than on whatever happens to be first.
let accountScreenSub = "";

/**
 * One account's own screen, reached from its row under Google Calendar. The
 * signed-in account gets the full screen — what it has bought, and the two
 * ways to end it. A second calendar account has no credits of its own, so it
 * gets neither, and says whose the credits are instead of leaving the question
 * open.
 */
async function openAccount(sub = "") {
  const [{ hostedEmail }, list] = await Promise.all([loadSettings(), accounts()]);
  const account = list.find((a) => a.sub === sub) ?? list[0];
  accountScreenSub = account?.sub ?? "";
  // Hosted credits ride on the first connected account (hosted.js resolves the
  // identity the same way), so that is the one this screen can speak for.
  const isIdentity = Boolean(account) && list[0]?.sub === account.sub;
  const email = account?.email || hostedEmail || "";

  $("account-who").textContent = email;
  renderAvatar($("account-avatar-lg"), email);
  // Only said when it isn't the obvious case. On the account that has both,
  // the sentence is true by default; spending two lines at the top of the
  // screen to say so is how a header turns into a paragraph.
  const where = isIdentity
    ? ""
    : `Calendar only — credits belong to ${hostedEmail || list[0]?.email || "your first account"}.`;
  $("account-where").textContent = where;
  $("account-where").hidden = !where;

  $("purchases-open").hidden = !isIdentity;
  $("account-signout").hidden = !isIdentity;
  $("account-delete").hidden = !isIdentity;
  $("account-disconnect").hidden = isIdentity;
  $("account-disconnect").disabled = false;

  accountMessage("");
  resetDeleteConfirm();
  resetFeedback();
  show("account");
  if (!isIdentity) return;

  // The list is a network read, so the row paints first and fills in — and a
  // failure says so on the screen behind the row rather than leaving a total
  // that reads as "you've never bought anything".
  $("purchases-list").replaceChildren();
  $("purchases-summary").textContent = "";
  purchasesNote("Loading…");
  const res = await chrome.runtime.sendMessage({ type: "getPurchases" });
  // The row and the screen behind it are one thing, filled by one reply: a
  // list opened before the answer landed still has to receive it.
  if (screen !== "account" && screen !== "purchases") return;
  if (!res?.ok) {
    // A dash, not a blank: the row still has to look finished, and unknown is
    // what a dash means everywhere else here (see renderCredits). The reason
    // it's unknown is on the screen the row leads to.
    $("purchases-summary").textContent = "—";
    purchasesNote(res?.error ?? "Couldn't load your purchases.", "error");
    return;
  }
  renderPurchases(res.purchases);
  purchasesNote(res.purchases.length ? "" : "Nothing bought yet.");
  $("purchases-summary").textContent = purchasesSummary(res.purchases);
}

/**
 * The row's teaser. What they came to is what the purchases add up to, not how
 * many separate times it happened — a "2" beside Purchases answers a question
 * nobody has.
 */
function purchasesSummary(list) {
  const total = list.reduce((sum, p) => sum + Number(p.credits), 0);
  return total ? `${withThousands(total)} credits` : "Nothing yet";
}

$("purchases-open").addEventListener("click", () => show("purchases"));

/* ----------------------------------------------------------------- share -- */

/**
 * The Share row has two states, and the difference is whether it is still
 * asking. Before the link has ever been copied it is the one coloured thing in
 * Settings — an invitation, and it has to read as one. Afterwards it settles
 * into a plain row like History: still there, still the way back to your link,
 * no longer shouting on a screen you open several times a week.
 *
 * Demoted on copying rather than on opening the screen. Looking at it is
 * curiosity; copying the link is the answer to the question it asked, and
 * somebody who peeked and left hasn't answered yet.
 */
function paintShareRow(hasShared) {
  $("share-open").classList.toggle("is-quiet", Boolean(hasShared));
  $("share-title").textContent = hasShared
    ? "Share with a friend"
    : "Loving us? Share with a friend";
  // The second line is the offer. Once it has been taken up the row is a
  // signpost, and a signpost with a subtitle is two lines saying one thing.
  $("share-sub").hidden = Boolean(hasShared);
}

/**
 * The referral link, and the code inside it.
 *
 * Attribution is that code, typed in by the friend after they install: the
 * Chrome Web Store strips URL parameters, so nothing survives an install to be
 * read on the other side. Both sides are paid for it — nobody types eight
 * characters to earn somebody else credits — which is what the Share screen
 * and the landing page it opens both lead with.
 *
 * Cached for the life of the popup. The code never changes once minted, and
 * opening Share twice in one visit shouldn't cost two round trips; the counts
 * ride along with it, which is why redeeming or re-opening still re-reads.
 */
let referral = null;

const SHARE_ORIGIN = "quickaddcal.com/r/";

/** The link, as it is shown; the clipboard gets the full https:// form. */
function shareLink(code) {
  return `https://${SHARE_ORIGIN}${code}`;
}

async function openShare() {
  setMessage($("share-msg"), "", "hint");
  $("share-earned").hidden = true;
  // Paint what we already have before showing, so a second visit doesn't
  // flicker back through the placeholder.
  if (referral) paintShare(referral);
  show("share");

  const res = await chrome.runtime.sendMessage({ type: "getReferral" });
  if (screen !== "share") return;
  if (!res?.ok) {
    // Only complain when there is nothing on screen to use. A stale code from
    // earlier in this visit is still a working link — the counts beside it may
    // be a minute old, which is not worth a red box over.
    if (!referral) {
      setMessage($("share-msg"), res?.error ?? "Couldn't load your share link.", "error");
      $("share-copy").disabled = true;
    }
    return;
  }
  referral = res;
  paintShare(res);
}

function paintShare(info) {
  $("share-link").textContent = `${SHARE_ORIGIN}${info.code}`;
  $("share-copy").disabled = false;
  // Only once there is something to report: a standing "0 friends joined" is a
  // scoreboard of not having done it yet.
  const earned = $("share-earned");
  earned.hidden = !info.joined;
  if (!info.joined) return;
  const friends = info.joined === 1 ? "1 friend has" : `${info.joined} friends have`;
  earned.textContent = `${friends} joined — ${withThousands(info.earned)} credits earned.`;
}

$("share-open").addEventListener("click", openShare);

// Held so a second press restarts the countdown instead of letting the first
// one revert the label out from under it.
let copyTimer = 0;

$("share-copy").addEventListener("click", async () => {
  if (!referral) return;
  try {
    await navigator.clipboard.writeText(shareLink(referral.code));
  } catch {
    // The clipboard can be refused outright. The link is on screen and it is
    // short, so say what to do instead rather than failing silently.
    setMessage($("share-msg"), "Couldn't copy — select the link above instead.", "error");
    return;
  }
  // Copied — so the invitation has been answered, and the row behind this
  // screen becomes a plain signpost. Stored before the label flips so that
  // closing the popup on the confirmation still records it.
  await saveSettings({ hasShared: true });
  paintShareRow(true);

  // The button itself is the confirmation: a notice would push the layout
  // around to say something the button can say where the eye already is.
  const button = $("share-copy");
  button.textContent = "Copied";
  button.classList.add("is-copied");
  clearTimeout(copyTimer);
  copyTimer = setTimeout(() => {
    button.textContent = "Copy link";
    button.classList.remove("is-copied");
  }, 2000);
});

/* ---------------------------------------------------------------- redeem -- */

/**
 * Entering a friend's code. Lives on the Credits screen because that is where
 * credits come from, and stays behind a disclosure because a shop that opened
 * with a coupon field would be arguing against its own packs.
 *
 * Revealed only when the backend says this account can still redeem — one per
 * account, ever — since a box that is going to refuse whatever is typed into
 * it is worse than no box at all.
 */
async function refreshRedeem() {
  const redeem = $("redeem");
  redeem.hidden = true;
  setRedeemOpen(false);
  setMessage($("redeem-msg"), "", "hint");
  // getRedeemStatus, not getReferral: this only asks whether a code can still
  // be entered. getReferral is the Share screen's, and it creates a share code
  // — which nobody who merely opened Credits has asked for.
  const res = await chrome.runtime.sendMessage({ type: "getRedeemStatus" });
  if (screen !== "credits" || !res?.ok) return;
  redeem.hidden = !res.canRedeem;
}

function setRedeemOpen(open) {
  $("redeem-open").setAttribute("aria-expanded", String(open));
  $("redeem-form").hidden = !open;
}

$("redeem-open").addEventListener("click", () => {
  const open = $("redeem-open").getAttribute("aria-expanded") === "true";
  setRedeemOpen(!open);
  if (!open) $("redeem-code").focus();
});

$("redeem-code").addEventListener("keydown", (e) => {
  if (e.key === "Enter") $("redeem-apply").click();
});

$("redeem-apply").addEventListener("click", async () => {
  // Normalised the same way the server normalises it, so a code pasted with
  // the spaces someone added while reading it aloud still goes through.
  const code = $("redeem-code").value.toUpperCase().replace(/[^A-Z0-9]/g, "");
  if (!code) {
    $("redeem-code").focus();
    return;
  }
  $("redeem-apply").disabled = true;
  setMessage($("redeem-msg"), "Checking…", "busy");
  const res = await chrome.runtime.sendMessage({ type: "redeemReferral", code });
  $("redeem-apply").disabled = false;
  if (!res?.ok) {
    setMessage($("redeem-msg"), res?.error ?? "Couldn't apply that code.", "error");
    return;
  }
  // Spent: the field has done its one job and this account can never redeem
  // again, so the whole disclosure goes rather than sitting there inviting a
  // second code that would be refused.
  $("redeem-code").value = "";
  $("redeem").hidden = true;
  referral = null; // counts are stale now
  renderCredits(res.balance);
  setMessage($("credits-msg"), `${res.credited} credits added — enjoy.`, "ok");
});

/**
 * Drop one calendar account, leaving the rest alone. Only ever reached for a
 * non-identity account — the signed-in one ends through Sign out, which takes
 * the session with it.
 */
async function disconnectOne(sub) {
  await disconnectAccount(sub);
  await forgetCalendars(sub);
  // If events were going here, move them to whichever account remains — its
  // primary calendar, since the primary is the default everywhere.
  const { defaultTarget: current } = await loadSettings();
  if (current.accountSub === sub) {
    const rest = await accounts();
    await saveSettings({ defaultTarget: { accountSub: rest[0]?.sub ?? "", calendarId: "primary" } });
  }
  refreshTargets();
}

/**
 * Everything this machine holds about the signed-in identity, dropped in one
 * go: the Google connections (revoked, not merely forgotten), the calendars
 * cached against them, and the hosted session. Sign out and Delete both end
 * here — the only difference between them is whether the server keeps the
 * account.
 */
async function wipeLocalAccount() {
  for (const account of await accounts()) {
    await disconnectAccount(account.sub);
    await forgetCalendars(account.sub);
  }
  await saveSettings({
    hostedToken: "",
    hostedBalance: null,
    hostedEmail: "",
    defaultTarget: { accountSub: "", calendarId: "primary" },
  });
  refreshTargets();
}

$("credits-open").addEventListener("click", () => openCredits("settings"));

$("account-disconnect").addEventListener("click", async () => {
  $("account-disconnect").disabled = true;
  accountMessage("");
  await disconnectOne(accountScreenSub);
  // Back to Settings: the screen this was opened from is about an account that
  // no longer exists, so staying on it would describe nothing.
  await renderSettings();
});

$("account-signout").addEventListener("click", async () => {
  $("account-signout").disabled = true;
  accountMessage("");
  await wipeLocalAccount();
  // Signed out, the first-run gate is the truthful place to be — not a
  // Settings screen still describing an account that isn't connected.
  boot();
});

// Delete asks in place: the actions row is swapped for the consequence and a
// pair of buttons, so the confirming click lands somewhere that says what it
// does.
$("account-delete").addEventListener("click", () => {
  $("account-actions").hidden = true;
  $("account-confirm").hidden = false;
  $("account-delete-yes").focus();
});

$("account-delete-cancel").addEventListener("click", () => {
  resetDeleteConfirm();
  $("account-delete").focus();
});

$("account-delete-yes").addEventListener("click", async () => {
  $("account-delete-yes").disabled = true;
  accountMessage("Deleting…", "hint");
  const res = await chrome.runtime.sendMessage({ type: "deleteAccount" });
  if (!res?.ok) {
    $("account-delete-yes").disabled = false;
    accountMessage(res?.error ?? "Couldn't delete the account.");
    return;
  }
  // The server has let go, so nothing here should keep holding tokens for an
  // account that no longer exists.
  await wipeLocalAccount();
  boot();
});

/* ------------------------------------------------- about, tour, feedback -- */

// The three things at the foot of the Account screen that are about the app
// rather than the account: the tour again, a verdict on how it's going, and
// the version it's all running on.

// Read once. The manifest can't change while the popup is open, and the line
// is static markup — there is nothing for a re-render to keep up with.
const extensionVersion = chrome.runtime.getManifest().version ?? "";
$("version-note").textContent = extensionVersion ? `Version ${extensionVersion}` : "";
$("version-note").hidden = !extensionVersion;

// Where the tour ends. Empty is the first run, which carries on into the
// disclosure; "account" is a replay, which goes back where it was started
// from. The tour has no back arrow — it never had one — so the last step says
// "Done" rather than "Next" when there is nothing after it.
let tourReturnTo = "";

function startTour(returnTo = "") {
  tourReturnTo = returnTo;
  $("how3-next").textContent = returnTo ? "Done" : "Next";
  show("how");
}

$("tour-replay").addEventListener("click", () => startTour("account"));

/* --------------------------------------------------------------- feedback - */

const feedbackMessage = (text, kind = "error") => setMessage($("feedback-msg"), text, kind);

let rating = "";

// What the box asks for follows the thumb: someone who just said it's going
// well and someone who just said it isn't have different things to tell us,
// and one neutral prompt gets the weaker half of both.
const FEEDBACK_PROMPT = {
  up: "What's working? (optional)",
  down: "What went wrong? (optional)",
};

function setRating(value) {
  rating = value;
  for (const button of $("feedback-rating").querySelectorAll("button")) {
    button.setAttribute("aria-checked", String(button.dataset.rating === value));
  }
  $("feedback-entry").hidden = !value;
  $("feedback-text").placeholder = FEEDBACK_PROMPT[value] ?? "";
}

/** Back to the un-asked state — a fresh visit shouldn't open mid-thought. */
function resetFeedback() {
  setRating("");
  $("feedback-text").value = "";
  $("feedback-send").disabled = false;
  feedbackMessage("");
}

$("feedback-rating").addEventListener("click", (e) => {
  const button = e.target.closest("button[data-rating]");
  if (!button) return;
  feedbackMessage("");
  setRating(button.dataset.rating);
  $("feedback-text").focus();
});

$("feedback-send").addEventListener("click", async () => {
  $("feedback-send").disabled = true;
  feedbackMessage("Sending…", "hint");
  const res = await chrome.runtime.sendMessage({
    type: "sendFeedback",
    rating,
    message: $("feedback-text").value,
    version: extensionVersion,
  });
  if (!res?.ok) {
    $("feedback-send").disabled = false;
    feedbackMessage(res?.error ?? "Couldn't send that. Try again in a moment.");
    return;
  }
  // Collapse back to the one row it started as. Leaving the sent words in the
  // box invites a second press that would send them twice.
  resetFeedback();
  feedbackMessage("Thanks — that's been sent.", "ok");
});

/* ----------------------------------------------------------------- wiring - */

$("attach").addEventListener("click", () => $("file").click());
$("file").addEventListener("change", (e) => {
  addFiles(e.target.files);
  e.target.value = ""; // so re-picking the same file still fires
});

// Pasting a screenshot straight into the box is the natural way to add one.
document.addEventListener("paste", (e) => {
  const files = [...(e.clipboardData?.files ?? [])];
  if (files.length) {
    e.preventDefault();
    addFiles(files);
  }
});

/* ------------------------------------------------------------- drag drop -- */

// Screens where a dropped file has somewhere sensible to go. Review and budget
// are deliberately absent: landing a file there would throw away events that
// have already been paid for.
const DROPPABLE = new Set(["input", "done", "error"]);

// dragenter and dragleave fire again for every child element the pointer
// crosses, so tracking depth is what stops the overlay strobing as the cursor
// passes over the buttons and the textarea.
let dragDepth = 0;

/** True only for a drag carrying files — not for dragged text or a link. */
const carriesFiles = (e) => [...(e.dataTransfer?.types ?? [])].includes("Files");

function showDropzone(visible) {
  $("dropzone").hidden = !visible;
}

document.addEventListener("dragenter", (e) => {
  if (!carriesFiles(e)) return;
  e.preventDefault();
  dragDepth++;
  if (DROPPABLE.has(screen)) showDropzone(true);
});

document.addEventListener("dragover", (e) => {
  if (!carriesFiles(e)) return;
  // Without this the browser takes the drop itself and navigates the window to
  // the file — the page is replaced by a PDF viewer and the session is gone.
  e.preventDefault();
  e.dataTransfer.dropEffect = DROPPABLE.has(screen) ? "copy" : "none";
});

document.addEventListener("dragleave", (e) => {
  if (!carriesFiles(e)) return;
  dragDepth = Math.max(0, dragDepth - 1);
  if (dragDepth === 0) showDropzone(false);
});

document.addEventListener("drop", (e) => {
  if (!carriesFiles(e)) return;
  e.preventDefault();
  dragDepth = 0;
  showDropzone(false);

  const files = [...(e.dataTransfer?.files ?? [])];
  if (!files.length || !DROPPABLE.has(screen)) return;

  // Captured here rather than at read time: the item list is emptied the moment
  // this handler returns, and these are the only second chance at a file whose
  // snapshot goes stale between the drop and the read — see readBytes. Both are
  // taken because neither is available everywhere. The handle arrives as a
  // promise, and its rejection is answered here rather than at the read: a file
  // turned away for its size never reaches a read, and an abandoned rejection
  // would surface as an uncaught one. Filtering to file items keeps this list
  // in step with dataTransfer.files, which skips the string items a drag can
  // also carry.
  const sources = [...(e.dataTransfer?.items ?? [])]
    .filter((item) => item.kind === "file")
    .map((item) => ({
      handle: item.getAsFileSystemHandle?.().catch(() => null) ?? null,
      entry: item.webkitGetAsEntry?.() ?? null,
    }));

  // Dropping onto a finished run means "here's the next one" — same as pressing
  // Add something else, then attaching.
  if (screen !== "input") reset();
  addFiles(files, { sources, dropped: true });
});

// A Chrome popup dies the instant it loses focus, and anything typed dies with
// it. Every keystroke re-stashes the draft (debounced past a burst of typing)
// so clicking away and coming back finds the box as it was left. prefillOnly:
// the same stash the context menu uses, and the same rule — text put back in
// the box never extracts, and never charges, until the user presses the button.
// Text only, like the sign-in stash: file bytes outgrow session storage.
let draftSaveTimer = null;
$("text").addEventListener("input", () => {
  clearTimeout(draftSaveTimer);
  draftSaveTimer = setTimeout(() => {
    const text = $("text").value;
    if (!text) chrome.storage.session.remove("pendingDraft");
    else chrome.storage.session.set({ pendingDraft: { text, at: Date.now(), prefillOnly: true } });
  }, 250);
});

// Cmd/Ctrl+Enter sends without reaching for the mouse. Plain Enter still adds a
// newline — pasted event text is usually multi-line.
$("text").addEventListener("keydown", (e) => {
  if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
    e.preventDefault();
    startExtract();
  }
});

$("send").addEventListener("click", () => startExtract());

$("budget-cancel").addEventListener("click", () => show("input"));
$("budget-anyway").addEventListener("click", () => {
  // Explicit, one-shot override — the stored cap is left untouched. The range
  // rides along so "send anyway" sends the pages the estimate was for.
  startExtract({ range: sentRange, overrideCap: Math.ceil(state.budget.estimate * 100) / 100 + 0.01 });
});
$("budget-trim").addEventListener("click", () => {
  const from = Math.max(1, Number($("page-from").value) || 1);
  // A range wider than the API's page ceiling would be refused on arrival, so
  // it gets clamped here rather than sent and bounced.
  const to = Math.min(Number($("page-to").value) || from, from + MAX_PDF_PAGES - 1);
  startExtract({ range: { from, to } });
});

$("mode-back").addEventListener("click", () => show("input"));

function openReviewConfirm() {
  // Same overlay, two questions. Both are "back throws away work", which is the
  // only thing it has ever been for.
  $("review-confirm-text").textContent =
    screen === "edit"
      ? "Go back and the changes you've made to this event are lost."
      : "Go back and you'll lose these events and any edits you've made.";
  $("review-confirm").hidden = false;
  // Focus the safe answer: this is reached by pressing Back, so a stray Enter
  // straight after should keep the batch, not bin it.
  $("review-stay").focus();
}

function closeReviewConfirm() {
  $("review-confirm").hidden = true;
  $("settings-back").focus(); // back where the question was asked from
}

$("review-stay").addEventListener("click", closeReviewConfirm);

$("review-discard").addEventListener("click", () => {
  if (screen === "edit") {
    // Nothing to discard but the card itself — the calendar was never touched.
    $("review-confirm").hidden = true;
    closeEditor();
    return;
  }
  // The stash goes with the batch, or reopening the popup would offer the
  // same events again as if nothing had been discarded.
  discardStash();
  show("input");
});

// Clicking the dimmed area behind the card cancels, the way a modal is
// expected to. Only the backdrop itself — a click that started on the card
// shouldn't count as one on what's behind it.
$("review-confirm").addEventListener("click", (e) => {
  if (e.target === $("review-confirm")) closeReviewConfirm();
});

// Escape cancels. Captured on the document because focus is inside the
// overlay, and cancelling is the non-destructive answer.
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && !$("review-confirm").hidden) {
    e.preventDefault();
    closeReviewConfirm();
  }
  if (e.key === "Escape" && !$("edit-confirm").hidden) {
    e.preventDefault();
    closeDeleteConfirm();
  }
});

$("confirm").addEventListener("click", async () => {
  // Unconnected, the primary button is the sign-in. The events survive the
  // popup dying under the consent window — the worker stashed them as
  // lastResult, and the next boot() restores this screen from it, at which
  // point getTargets answers with the new account and the row turns into the
  // calendar picker beside a plain "Add to Calendar" on its own.
  if (!targetInfo?.connected) {
    const { mode } = await loadSettings();
    $("confirm").disabled = true; // the worker ignores overlapping flows; don't offer one
    send({ type: mode === "hosted" ? "hostedSignIn" : "connectGoogle" });
    return;
  }
  addEvents();
});

function addEvents() {
  const events = state.events.filter((e) => e.include);
  const key = targetInfo?.connected ? $("target-select").value : "";
  const [accountSub, calendarId] = key ? key.split("|") : [];
  // No busy screen: the add is near-instant, and a spinner that flashes for a
  // frame reads as jank. The review screen holds still — the button says
  // what's happening — and the next screen anyone sees is the confetti.
  pending = "add";
  $("confirm").disabled = true;
  $("confirm-label").textContent = `Adding ${events.length === 1 ? "event" : "events"}…`;
  send({ type: "addEvents", events, ...(accountSub ? { target: { accountSub, calendarId } } : {}) });
}

$("target-select").addEventListener("change", () => {
  chosenTargetKey = $("target-select").value;
  paintTarget();
});

$("again").addEventListener("click", reset);
// Same action as "Add something else"; show() decides when it's live.
$("brand-home").addEventListener("click", reset);

// The calendar icon is a way out to Google Calendar. `active: true` takes
// focus, which Chrome answers by tearing this popup down — deliberate: someone
// reaching for the calendar wants to be looking at it, not at a tab waiting in
// the strip behind a popup they now have to dismiss. The cost is the input
// screen's draft, which is only ever a line or two and isn't worth the session
// stash it would take to carry across. Done here rather than through the
// worker — nothing about it needs Google credentials, and a round trip would
// only add latency to a click that should feel instant.
$("brand-cal").addEventListener("click", () => {
  // Taking the tip's advice is as good a reason to drop it as dismissing it.
  hideCalTip();
  chrome.tabs.create({ url: "https://calendar.google.com/", active: true });
});

$("cal-tip").addEventListener("click", () => {
  hideCalTip();
});
$("gift-tip").addEventListener("click", hideGiftTip);
$("error-back").addEventListener("click", () => show("input"));
$("error-options").addEventListener("click", openSettings);

// The welcome burst is one DOM/CSS shot, not a loop: pieces are spawned with
// randomized inline positions, colors from the theme tokens, and per-piece
// drift/rotation via custom props the keyframe reads. The container is cleared
// on entry and after the fall so a re-entry never doubles up.
const CONFETTI_COLORS = ["var(--accent)", "var(--ok)", "var(--warn)", "var(--danger)"];
function launchConfetti() {
  if (matchMedia("(prefers-reduced-motion: reduce)").matches) return;
  const box = $("confetti");
  box.replaceChildren();
  for (let i = 0; i < 28; i++) {
    const piece = document.createElement("span");
    piece.className = "confetti-piece";
    piece.style.left = `${Math.random() * 100}%`;
    piece.style.background = CONFETTI_COLORS[i % CONFETTI_COLORS.length];
    piece.style.animationDelay = `${Math.round(Math.random() * 400)}ms`;
    piece.style.setProperty("--dx", `${Math.round((Math.random() - 0.5) * 90)}px`);
    piece.style.setProperty("--rot", `${Math.round(360 + Math.random() * 540)}deg`);
    box.append(piece);
  }
  setTimeout(() => box.replaceChildren(), 2800);
}

function showWelcome() {
  show("welcome");
  launchConfetti();
}

$("welcome-next").addEventListener("click", () => startTour());
$("how-next").addEventListener("click", () => show("how2"));
$("how2-next").addEventListener("click", () => show("how3"));
$("how3-next").addEventListener("click", () => show(tourReturnTo || "consent"));

// The tour's paste vignette names the modifier the user actually has.
if (/Mac/i.test(navigator.platform)) $("how-mod").textContent = "⌘";

$("consent-ok").addEventListener("click", async () => {
  await saveSettings({ consentedAt: new Date().toISOString(), consentVersion: CONSENT_VERSION });
  boot();
});
// First run: the key is entered here, and a good one drops straight into the
// input screen. boot() re-runs the gate rather than assuming, so this stays
// correct if the key was added in Settings in the meantime.
$("setup-save").addEventListener("click", () =>
  submitKey({
    input: $("setup-key"),
    button: $("setup-save"),
    message: $("setup-msg"),
    onSaved: async () => {
      await saveSettings({ mode: "byok" });
      boot();
    },
  })
);

$("setup-key").addEventListener("keydown", (e) => {
  if (e.key === "Enter") $("setup-save").click();
});

// Hosted sign-in: the consent window takes focus and destroys this popup, so
// the button only *starts* the flow in the worker (Google connect + session
// exchange). The next popup open finds either a live session or a stashed
// error, and boot() routes accordingly.
$("mode-hosted").addEventListener("click", async () => {
  $("mode-hosted").disabled = true; // the worker ignores overlapping flows; don't offer one
  await saveSettings({ mode: "hosted" });
  send({ type: "hostedSignIn" });
});

$("setup-hosted").addEventListener("click", async () => {
  await saveSettings({ mode: "hosted" });
  showModeScreen();
});

$("quote-cancel").addEventListener("click", () => show("input"));
$("quote-go").addEventListener("click", () => {
  const quote = state.quote;
  if (!quote) return show("input");
  // Short of credits: the only useful move from here is topping up.
  if (parseFloat(quote.balance) < parseFloat(quote.price)) return openCredits("input", { blocked: true });
  // Same trimmed range the quote priced — see sentRange.
  startExtract({ range: sentRange, acceptTenths: quote.priceTenths });
});


// Each pack starts its own checkout. The tab that opens takes focus and
// destroys this popup, so the disable is only for the instant before that —
// and for the case where it never happens, which is the message below.
for (const pack of document.querySelectorAll(".pack")) {
  pack.addEventListener("click", async () => {
    const packs = [...document.querySelectorAll(".pack")];
    for (const p of packs) p.disabled = true;
    const res = await chrome.runtime.sendMessage({ type: "buyCredits", pack: pack.dataset.pack });
    for (const p of packs) p.disabled = false;
    // Success opens a tab, which closes the popup — only failure needs saying.
    if (!res?.ok) setMessage($("credits-msg"), res?.error ?? "Couldn't start the checkout.", "error");
  });
}

/* -------------------------------------------------------- calendar tip -- */

// Whether this popup document has been counted yet, and whether the count came
// back saying it's the one that carries the tip.
let counted = false;
let calTipDue = false;
// The very first arrival at the input screen gets one ring around the box. It
// rides the same counter as the tip, and is owed the same way: the count is a
// storage round trip, and the screen can move on under it.
let firstUseDue = false;

/**
 * The input screen is up. Count the visit, once per popup document.
 *
 * Counting here rather than on load is what makes "opens" mean sessions the
 * user actually got into: a popup that bounced off the consent screen, or one
 * of boot()'s re-runs after a sign-in window closes, isn't a use of the app and
 * shouldn't spend the tip. The flip side matters more — the tip can't be
 * swallowed by an open that never reached this screen, because that open was
 * never the third one.
 */
function noteInputScreen() {
  // A count still in flight from earlier in this same open — the user was on
  // another screen when it landed. It's owed, so pay it now.
  if (calTipDue) claimCalTip();
  if (firstUseDue) claimFirstUseCue();
  if (counted) return;
  counted = true;
  countOpen();
  announceGift();
}

/** Add this visit to the lifetime total, and put the tip up if it's the one. */
async function countOpen() {
  try {
    const { opens } = await loadSettings();
    const count = (opens ?? 0) + 1;
    await saveSettings({ opens: count });
    // Counted here, so "1" means the first open that actually reached the box —
    // not one that bounced off the tour or the disclosure on the way.
    if (count === 1) {
      firstUseDue = true;
      if (screen === "input") claimFirstUseCue();
    }
    if (!isCalTipOpen(count)) return;
    calTipDue = true;
    // The screen can have moved on under the storage round trip. If it has,
    // noteInputScreen picks the tip up next time the input screen comes back.
    if (screen === "input") claimCalTip();
  } catch {
    // A tip is the most skippable thing in the popup. Never let it break a boot.
  }
}

/** One ring around the box, if this open is owed one. */
function claimFirstUseCue() {
  if (!firstUseDue) return;
  firstUseDue = false;
  $("text").classList.add("first-use");
}

/**
 * How long the tip stays up on its own. Every pixel of it sits over the input
 * box, so it can't wait to be clicked — someone who ignores it should get a
 * clear box back a moment later, not a blocked one until they think to swat it.
 */
const CAL_TIP_MS = 6000;
let calTipTimer = null;

/** The one way the tip goes down, so its timer can never outlive it. */
function hideCalTip() {
  clearTimeout(calTipTimer);
  calTipTimer = null;
  $("cal-tip").hidden = true;
}

/** Put the tip up, if this open is owed one. */
function claimCalTip() {
  if (!calTipDue) return;
  // A gift note is already in that spot; the tip waits for a later visit.
  if (!$("gift-tip").hidden) return;
  calTipDue = false;
  $("cal-tip").hidden = false;
  calTipTimer = setTimeout(hideCalTip, CAL_TIP_MS);
}

/**
 * A thank-you gift lands server-side whether or not the popup is open, so the
 * popup says so the first time it sees one — once per gift, keyed on the
 * campaign name. Read on the first arrival at the input screen of each open,
 * and only for a signed-in account: there is no balance to have topped up
 * otherwise. Longer on screen than the calendar tip, since it is news rather
 * than advice, and it takes that tip's place if both turn up together.
 */
const GIFT_TIP_MS = 9000;
let giftTipTimer = null;

function hideGiftTip() {
  clearTimeout(giftTipTimer);
  giftTipTimer = null;
  $("gift-tip").hidden = true;
}

async function announceGift() {
  try {
    const settings = await loadSettings();
    if (settings.mode !== "hosted" || !settings.hostedToken) return;
    const res = await chrome.runtime.sendMessage({ type: "getBalance" });
    const gift = res?.ok ? res.gift : null;
    if (!gift?.campaign || gift.campaign === settings.giftSeen) return;
    if (screen !== "input") return; // try again on the next open
    await saveSettings({ giftSeen: gift.campaign });
    hideCalTip();
    $("gift-tip").textContent = `🎁 +${gift.credits} credits — thanks for using Quick Add!`;
    $("gift-tip").hidden = false;
    giftTipTimer = setTimeout(hideGiftTip, GIFT_TIP_MS);
  } catch {
    // Like the tip, the most skippable thing here. Never let it break a boot.
  }
}

/**
 * Consent, then straight to work. Sign-in is no longer a gate here: hosted
 * mode asks for it when Next is pressed without a session (startExtract), so
 * a fresh install goes consent → input in one step. Only the own-key mode
 * still needs setup first — an input screen with no key can't do anything.
 */
async function boot() {
  const settings = await loadSettings();
  applyPrefs(settings);
  updateSpend();

  if (!hasConsented(settings)) {
    // A stale consentVersion means an existing user re-acknowledging new
    // text — the tour would be noise. Only a truly fresh install gets it.
    if (settings.consentedAt) return show("consent");
    return showWelcome();
  }

  if (settings.mode === "byok" && !settings.apiKey) return show("setup");

  // A popup dismissed mid-flight would otherwise lose an extraction that was
  // already paid for. The worker stashes it; pick it back up here.
  const { lastResult, pendingDraft } = await chrome.storage.session.get([
    "lastResult",
    "pendingDraft",
  ]);
  if (lastResult?.events?.length && Date.now() - lastResult.at < 10 * 60 * 1000) {
    state.events = lastResult.events;
    renderReview(lastResult);
    return;
  }

  // A draft stashed on the way into the sign-in window comes back here. Signed
  // in, it resumes where it left off; otherwise the text goes back in the box
  // so the prompt's back arrow returns a filled screen, and the flow's real
  // state decides what to show.
  //
  // Prefill drafts — the context menu's, and the input box re-stashing itself
  // as it's typed in — skip the 10-minute window: they never auto-run, so
  // going stale costs nothing, and the box coming back as it was left is the
  // point. They also stay in storage, so surviving one reopen isn't spending
  // them.
  const signedIn = settings.mode !== "hosted" || Boolean(settings.hostedToken);
  const draft =
    pendingDraft && (pendingDraft.prefillOnly || Date.now() - pendingDraft.at < 10 * 60 * 1000)
      ? pendingDraft
      : null;
  if (draft && signedIn && !draft.prefillOnly) {
    // Cleared before the run, not after: boot() fires again when the worker's
    // sign-in flow ends, and a draft still in storage on that pass would
    // extract — and charge — a second time.
    await chrome.storage.session.remove("pendingDraft");
    return resumeDraft(draft);
  }
  if (draft) $("text").value = draft.text ?? "";

  // Opening the popup never routes to the sign-in screen. There are exactly two
  // places that ask for a sign-in: pressing Next without a session, and
  // Settings. Anything else is the extension demanding an account before the
  // user has asked to do anything, which is how a cancelled consent window
  // turned into a screen that reappeared on every open.
  //
  // The single exception is an open the worker itself just caused because an
  // attempt failed. That user pressed Connect moments ago and is owed the
  // outcome, on the one screen that can act on it — and the alternative, which
  // shipped, was the reason sitting unread in session storage while the
  // extension quietly did nothing. The key is written only by that path, read
  // once, and deleted, so it steers the reopen it belongs to and never a later
  // manual open.
  const { connectFailed } = await chrome.storage.session.get("connectFailed");
  if (connectFailed) {
    await chrome.storage.session.remove("connectFailed");
    // Back to whichever surface asked. Settings asked whenever the user was
    // managing accounts — including a signed-in user adding a second calendar,
    // who must not be handed a screen telling them to sign in. renderSettings
    // paints the reason itself out of googleConnectError, so that key is left
    // in place for it; and renderSettings rather than openSettings, which would
    // pin `returnTo` to the screen a boot hasn't set yet. The sign-in screen
    // carries the sentence itself, so there the Settings copy is dropped rather
    // than told to the same person twice.
    if (connectFailed.from === "settings") return renderSettings();
    await chrome.storage.session.remove("googleConnectError");
    return showModeScreen(connectFailed.reason);
  }
  show("input");
}

boot();
