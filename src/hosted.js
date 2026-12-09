// Hosted mode's client: everything that talks to quickaddcal.com's credit
// backend. Runs in the service worker, like every other network call.
//
// Identity rides on the first connected Google account. Its id_token (fetched
// fresh through the existing OAuth relay) is traded for a 30-day session JWT;
// a 401 on any call means the session lapsed and is silently re-exchanged
// once before the error is allowed to surface.

import { accounts, freshIdToken } from "./google-auth.js";
import { loadSettings, saveSettings } from "./settings.js";
import { normalizeEvent } from "./extract.js";

const API_BASE = __QAC_BACKEND_ORIGIN__ ? `${__QAC_BACKEND_ORIGIN__}/api` : null;

/** The user needs to sign in with Google before hosted mode can run. */
export class HostedAuthRequiredError extends Error {
  constructor() {
    super("Sign in with Google to use the included credits.");
    this.needsSignIn = true;
  }
}

/** Out of credits — the popup routes this to the buy flow, not the error screen. */
export class InsufficientCreditsError extends Error {
  constructor({ price = "", balance = "" } = {}) {
    super("You're out of credits.");
    this.insufficientCredits = true;
    this.price = price;
    this.balance = balance;
  }
}

/**
 * This one costs more than a credit, so the server quoted instead of charging.
 * Carries what the popup needs to ask: the price, the balance it comes out of,
 * and the exact figure to echo back on approval.
 */
export class CreditQuoteError extends Error {
  constructor({ price, priceTenths, balance, inputTokens }) {
    super(`This one costs ${price} credits.`);
    this.quote = true;
    this.price = price;
    this.priceTenths = priceTenths;
    this.balance = balance;
    this.inputTokens = inputTokens;
  }
}

async function identitySub() {
  const list = await accounts();
  if (!list.length) throw new HostedAuthRequiredError();
  return list[0].sub;
}

/**
 * Exchange a fresh Google id_token for a new session, storing it and the
 * balance that came back. The signup grant (first ever sign-in) happens
 * server-side inside this call. Sign-in passes the id_token it just received
 * from the consent flow, saving a whole token round trip; every other caller
 * (the 401-retry path) omits it and one is fetched.
 */
export async function renewSession(idToken = null) {
  if (!API_BASE) throw new Error("This build has no backend. Use the local demo or configure your own backend.");
  if (!idToken) idToken = await freshIdToken(await identitySub());
  const res = await fetch(`${API_BASE}/auth/session`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ id_token: idToken }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    if (data.error === "account_disabled") throw new Error("This account has been disabled.");
    throw new Error("Couldn't sign in to the extraction service. Try again in a moment.");
  }
  await saveSettings({ hostedToken: data.token, hostedBalance: data.balance, hostedEmail: data.email });
  return data.token;
}

async function ensureSession() {
  const { hostedToken } = await loadSettings();
  return hostedToken || renewSession();
}

/** Fetch with the session token, renewing it once on a 401. */
async function authedFetch(path, init = {}) {
  if (!API_BASE) throw new Error("This build has no backend. Use the local demo or configure your own backend.");
  let token = await ensureSession();
  const attempt = (t) =>
    fetch(`${API_BASE}${path}`, {
      ...init,
      headers: { ...(init.headers ?? {}), Authorization: `Bearer ${t}` },
    });
  let res = await attempt(token);
  if (res.status === 401) {
    token = await renewSession();
    res = await attempt(token);
  }
  return res;
}

/**
 * A line the user can act on for every error code the backend can return.
 *
 * The contract is completeness: a code with no entry here falls through to the
 * generic message below, which names no cause and suggests no fix — the same
 * screen for a paused service, a bad request, and a database that lost an
 * index. test/checks.mjs reads api/extract.js and asserts this map covers
 * everything it can emit, so adding a code server-side fails the build until a
 * line is added here.
 */
export const SERVICE_ERRORS = {
  insufficient_credits: null, // thrown as InsufficientCreditsError below
  quote_required: null, // thrown as CreditQuoteError below
  unauthorized: null, // thrown as HostedAuthRequiredError below
  rate_limited: "That's a lot of requests at once — wait a minute and try again.",
  daily_cap: "You've hit today's extraction limit. It resets at midnight UTC.",
  too_many_failures:
    "Too many extractions came back unusable today — your credits are safe. It resets at midnight UTC.",
  service_disabled: "The extraction service is paused right now — your credits are safe. Try again in a little while.",
  upstream_busy: "The AI service is busy right now. Try again shortly.",
  upstream_error:
    "The AI service didn't return a usable answer — your credits are safe. Try again in a moment.",
  server_error:
    "Something went wrong on our end — your credits are safe. Try again in a moment.",
  invalid_request:
    "The service couldn't read that request. If it keeps happening, reload the extension.",
  input_too_large:
    "That's more than one extraction can take — trim the PDF to fewer pages and send it in parts.",
  too_many_pages: "Only 100 pages of a PDF can be read at a time — pick a page range.",
  account_disabled: "This account has been disabled.",
};

/**
 * The message for a failed response. The fallback is deliberately not the
 * catch-all it used to be: everything the service itself says has an entry
 * above, so reaching this means the reply wasn't ours at all — a proxy's error
 * page, a captive portal — and the status code is the only fact worth passing
 * on to whoever gets asked about it.
 */
function serviceMessage(code, status) {
  return (
    SERVICE_ERRORS[code] ??
    `The extraction service didn't respond properly (HTTP ${status}). ` +
      `Your credits are safe — try again shortly.`
  );
}

/**
 * Run one extraction through the backend. Mirrors extractEvents' outputs:
 * resolves to { events, charged, balance }, throws readable errors otherwise.
 *
 * `acceptTenths` is the price the user has already agreed to, echoed back from
 * a CreditQuoteError. Absent, the server charges silently up to its own
 * threshold and quotes for anything dearer.
 */
export async function extractHosted({ inputs, pageCount, acceptTenths = null, onProgress = () => {} }) {
  onProgress({ id: "reading", message: "Reading it over…" });
  const res = await authedFetch("/extract", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      ...inputs,
      pageCount: pageCount ?? null,
      ...(acceptTenths ? { acceptTenths } : {}),
    }),
  });
  const data = await res.json().catch(() => ({}));

  if (!res.ok) {
    if (res.status === 401) throw new HostedAuthRequiredError();
    if (data.error === "quote_required") throw new CreditQuoteError(data);
    if (data.error === "insufficient_credits") throw new InsufficientCreditsError(data);
    throw new Error(serviceMessage(data.error, res.status));
  }

  // Same post-processing as the BYOK path: refusal and truncation checks
  // before touching content, then parse and normalise recurrence rules.
  if (data.stop_reason === "refusal") {
    throw new Error(
      "The model declined to process this content. Try rephrasing, or extract the event details by hand."
    );
  }
  if (data.stop_reason === "max_tokens") {
    throw new Error(
      "The response was cut off before it finished. This usually means too many events at once — try a smaller page range or fewer files."
    );
  }

  let parsed;
  try {
    parsed = JSON.parse(data.events_raw);
  } catch {
    throw new Error(`The response wasn't valid JSON: ${String(data.events_raw).slice(0, 200)}`);
  }
  // The shared normaliser, not a second copy of it: hosted is the path every
  // real extraction takes, so anything it skipped would be a field the product
  // simply doesn't have. It had its own inline recurrence fix-up until
  // busy/free and the video call joined it, at which point one of the two
  // copies was always going to be the one somebody forgot.
  const events = (Array.isArray(parsed.events) ? parsed.events : []).map(normalizeEvent);

  await saveSettings({ hostedBalance: data.balance });
  return { events, charged: data.charged, balance: data.balance };
}

/** Live balance from the backend; falls back to the cached one offline. */
export async function getBalance() {
  try {
    const res = await authedFetch("/me");
    if (!res.ok) throw new Error();
    const data = await res.json();
    await saveSettings({ hostedBalance: data.balance, hostedEmail: data.email });
    return { ok: true, ...data };
  } catch {
    const { hostedBalance, hostedEmail } = await loadSettings();
    return { ok: false, balance: hostedBalance, email: hostedEmail };
  }
}

/** A Stripe Checkout URL for a credit pack; the caller opens it in a tab. */
export async function checkoutUrl(pack) {
  const res = await authedFetch("/stripe/checkout", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ pack }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.url) throw new Error("Couldn't start the checkout. Try again in a moment.");
  return data.url;
}

/** Credit purchases, newest first — what the Account screen lists. */
export async function purchases() {
  const res = await authedFetch("/purchases");
  if (!res.ok) throw new Error("Couldn't load your purchases. Try again in a moment.");
  const data = await res.json().catch(() => ({}));
  return data.purchases ?? [];
}

/**
 * End the account server-side: the balance, the email, and the history of what
 * was extracted all go. The session is dropped here too, since the token now
 * names nobody — the caller still clears the Google connection it rode in on.
 */
export async function deleteAccount() {
  const res = await authedFetch("/me", { method: "DELETE" });
  if (!res.ok) throw new Error("Couldn't delete the account. Try again in a moment.");
  await clearSession();
}

/**
 * A note from the Account screen, posted to the same anonymous endpoint the
 * landing page's form uses — no session and no Authorization header, so it
 * works whether or not anyone is signed in, and nothing about it can be traced
 * back to an account.
 *
 * The rating and the version are folded into the message rather than sent as
 * fields of their own. They are two short lines that the person reading the
 * mail needs in front of them anyway, and the endpoint already stores and
 * forwards exactly one message — adding columns for them would mean a schema
 * change and a deploy to say something the first line can say for free.
 */
export async function sendFeedback({ rating = "", message = "", version = "" } = {}) {
  const mood = rating === "up" ? "👍 Thumbs up" : rating === "down" ? "👎 Thumbs down" : "";
  const head = [mood, version && `extension ${version}`].filter(Boolean).join(" — ");
  const body = [head, message.trim()].filter(Boolean).join("\n\n");
  // The endpoint rejects an empty message, and a rating with no words is a
  // perfectly good thing to send — the head line is what keeps it non-empty.
  if (!body) throw new Error("There's nothing to send yet.");

  let res;
  try {
    res = await fetch(`${API_BASE}/feedback`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ message: body }),
    });
  } catch {
    throw new Error("Couldn't reach the network. Try again in a moment.");
  }
  if (!res.ok) throw new Error("Couldn't send that. Try again in a moment.");
}

/** Forget the session locally (mode switch, or sign-out). */
export async function clearSession() {
  await saveSettings({ hostedToken: "", hostedBalance: null, hostedEmail: "" });
}

/* ------------------------------------------------------------- referrals -- */

/**
 * A line for every refusal /api/referral can return. Same contract as
 * SERVICE_ERRORS above — test/checks.mjs reads the endpoint and fails the
 * build if a code here is missing — and for a sharper reason: this message is
 * shown under a code somebody has just typed off a friend's screen, and
 * "that didn't work" over eight characters is a support email.
 */
export const REFERRAL_ERRORS = {
  unknown_code: "That code doesn't match any account. Check it against the link.",
  own_code: "That's your own code — it needs to go to a friend.",
  already_redeemed: "This account has already used a referral code.",
  account_disabled: "This account has been disabled.",
  invalid_request: "That doesn't look like a referral code.",
  unauthorized: null, // handled by authedFetch's renew, then surfaced as sign-in
  server_error: "The service hit a problem. Try again in a moment.",
};

/**
 * This account's share code and how it has done, for the Share screen. Asks
 * for the link explicitly (?link=1), which is what creates the code the first
 * time: opening Share is choosing to share, and nothing else should mint one.
 */
export async function referralInfo() {
  const res = await authedFetch("/referral?link=1");
  if (!res.ok) throw new Error("Couldn't load your share link. Try again in a moment.");
  return res.json();
}

/**
 * Whether this account can still enter a friend's code — all the Credits
 * screen needs. The same endpoint without ?link=1, so it reads and never
 * creates: opening Credits must not leave a share code on an account that
 * never went near sharing.
 */
export async function redeemStatus() {
  const res = await authedFetch("/referral");
  if (!res.ok) throw new Error("Couldn't check for a referral code.");
  const data = await res.json();
  return { canRedeem: Boolean(data.canRedeem) };
}

/**
 * Redeem a friend's code. The balance comes back already updated, so the
 * caller can repaint without a second round trip — and it's cached the same
 * way every other balance-changing call caches it, so Settings is right even
 * if the next read is offline.
 */
export async function redeemReferral(code) {
  const res = await authedFetch("/referral", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ code }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(
      REFERRAL_ERRORS[data.error] ?? "Couldn't apply that code. Try again in a moment."
    );
  }
  await saveSettings({ hostedBalance: data.balance });
  return data;
}
