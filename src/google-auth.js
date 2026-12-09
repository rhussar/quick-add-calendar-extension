// Google sign-in for any number of accounts, via chrome.identity.launchWebAuthFlow.
//
// Why not chrome.identity.getAuthToken: it binds to the browser profile's one
// signed-in Google account — no account chooser, no second account, and a hard
// failure when the user isn't signed into Chrome at all. launchWebAuthFlow runs
// the ordinary OAuth code flow in its own window instead, so any Google account
// can be connected, and several at once.
//
// The code flow needs a client secret to mint refresh tokens, and a secret
// can't ship inside an extension anyone can unzip. So the exchange goes through
// a tiny stateless relay on the extension's own site (site/api/google/token.js)
// which holds the secret and stores nothing. Refresh tokens live only here, in
// chrome.storage.local on the user's machine.
//
// Everything that touches chrome.identity, tokens, or the relay is in this
// file; calendar.js knows only the Calendar API.

const CLIENT_ID = __QAC_GOOGLE_CLIENT_ID__;
const TOKEN_ENDPOINT = __QAC_BACKEND_ORIGIN__ ? `${__QAC_BACKEND_ORIGIN__}/api/google/token` : null;
const REVOKE_ENDPOINT = "https://oauth2.googleapis.com/revoke";
const AUTH_ENDPOINT = "https://accounts.google.com/o/oauth2/v2/auth";

const SCOPE_EVENTS = "https://www.googleapis.com/auth/calendar.events";
const SCOPE_CALENDARS = "https://www.googleapis.com/auth/calendar.calendarlist.readonly";
// openid + email are non-sensitive and exist so the UI can label each
// connected account by address.
const SCOPES = ["openid", "email", SCOPE_EVENTS, SCOPE_CALENDARS];

/**
 * What a stored account says for itself once its grant no longer covers the
 * job. Three paths discover that — a re-consent that came back short, a live
 * call refused, a refresh reporting a narrowed grant — and all three mean the
 * same thing to the user, so they say it in the same words.
 */
export const SCOPE_MISSING_NOTE =
  "Calendar permission is missing — sign in again and leave every permission ticked.";

/** False until a real Web-application client ID replaces the placeholder. */
export function clientConfigured() {
  return Boolean(CLIENT_ID && TOKEN_ENDPOINT);
}

/**
 * Thrown when an account's refresh token has died (revoked, or expired weekly
 * while the OAuth consent screen is still in Testing). The only fix is the
 * user signing in again, so the error carries enough to say that plainly.
 */
export class ReconnectRequiredError extends Error {
  constructor(email) {
    super(`Google needs ${email || "this account"} to sign in again.`);
    this.reconnect = true;
  }
}

class ExchangeError extends Error {
  constructor(message, code, status) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

/* ---- pure ------------------------------------------------------------ */

function base64url(bytes) {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** 32 random bytes → 43 base64url chars, PKCE's recommended verifier size. */
export function randomVerifier() {
  return base64url(crypto.getRandomValues(new Uint8Array(32)));
}

/** S256: the challenge is the base64url SHA-256 of the verifier. */
export async function challengeFor(verifier) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  return base64url(new Uint8Array(digest));
}

export function buildAuthUrl({ clientId, redirectUri, challenge, state, scopes }) {
  const params = new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirectUri,
    response_type: "code",
    scope: scopes.join(" "),
    code_challenge: challenge,
    code_challenge_method: "S256",
    // offline is what earns a refresh token; consent forces one even on a
    // re-grant, and select_account is what makes attaching a second account
    // possible at all — without it Google silently reuses the live session.
    access_type: "offline",
    prompt: "consent select_account",
    state,
  });
  return `${AUTH_ENDPOINT}?${params}`;
}

/**
 * Which of the calendar permissions the consent screen came back without.
 * Google returns the granted scopes as one space-separated string, and the
 * consent screen lets each be unticked on its own, so what was asked for and
 * what was given are not the same list.
 */
export function missingScopes(granted) {
  const has = new Set(String(granted ?? "").split(" ").filter(Boolean));
  return [SCOPE_EVENTS, SCOPE_CALENDARS].filter((s) => !has.has(s));
}

/**
 * The ID token's payload names the account: `sub` is Google's stable account
 * id — the key used everywhere here, since an email can be renamed — and
 * `email` is the label the UI shows. No signature check: the token arrived
 * over TLS directly from Google's token endpoint, not from a third party.
 */
export function parseIdToken(idToken) {
  const payload = (idToken ?? "").split(".")[1] ?? "";
  const b64 = payload.replace(/-/g, "+").replace(/_/g, "/");
  try {
    const json = JSON.parse(atob(b64.padEnd(b64.length + ((4 - (b64.length % 4)) % 4), "=")));
    return { sub: String(json.sub ?? ""), email: json.email ?? "" };
  } catch {
    // A missing or malformed token is a thing the caller already checks for and
    // has a sentence about; throwing a raw SyntaxError out of here would beat
    // that check to it and surface as a stack trace instead.
    return { sub: "", email: "" };
  }
}

/** Fresh enough to use, with a margin so a token never expires mid-request. */
const SKEW_MS = 60_000;
export function isFresh(account, now = Date.now()) {
  return Boolean(account.accessToken) && account.expiresAt - SKEW_MS > now;
}

export function upsertAccount(list, account) {
  const i = list.findIndex((a) => a.sub === account.sub);
  return i === -1 ? [...list, account] : list.map((a, j) => (j === i ? account : a));
}

export function withoutAccount(list, sub) {
  return list.filter((a) => a.sub !== sub);
}

/**
 * Where a batch of events should land. Order: an explicit per-batch override,
 * then the saved default, then the first connected account. A default whose
 * accountSub is "" is the migrated pre-multi-account setting — its calendarId
 * follows the first account connected, which is almost certainly the same
 * account that calendar belonged to. A default whose account has since been
 * disconnected falls back to the first account's primary calendar instead:
 * the saved calendar belonged to the missing account.
 */
export function resolveTarget(accounts, defaultTarget, requested = null) {
  const has = (sub) => accounts.some((a) => a.sub === sub);
  if (requested?.accountSub && has(requested.accountSub)) {
    return { accountSub: requested.accountSub, calendarId: requested.calendarId || "primary" };
  }
  if (defaultTarget?.accountSub && has(defaultTarget.accountSub)) {
    return { accountSub: defaultTarget.accountSub, calendarId: defaultTarget.calendarId || "primary" };
  }
  if (accounts.length) {
    const calendarId = defaultTarget?.accountSub ? "primary" : defaultTarget?.calendarId || "primary";
    return { accountSub: accounts[0].sub, calendarId };
  }
  return null;
}

/** How one (account, calendar) pair is keyed in the review screen's picker. */
export function targetKey(target) {
  return `${target.accountSub}|${target.calendarId}`;
}

/**
 * The key the picker should start on. resolveTarget speaks Google's "primary"
 * alias, but a listing gives every calendar its real id — and for a primary
 * calendar that id is the account's own address. Left as the alias the default
 * matches no listed target, and the picker adds a synthetic entry for it: the
 * same calendar twice, once under its name and once as the bare word
 * "primary".
 *
 * Only when the alias doesn't already match something: an account whose
 * listing failed gets a stand-in calendar whose id really is "primary", and
 * that one is meant to be selected as it stands.
 */
export function defaultTargetKey(targets, resolved) {
  if (!resolved) return "";
  const key = targetKey(resolved);
  if (resolved.calendarId !== "primary" || targets.some((t) => targetKey(t) === key)) return key;
  const real = targets.find((t) => t.accountSub === resolved.accountSub && t.primary);
  return real ? targetKey(real) : key;
}

/**
 * What one calendar is called. Google names the primary calendar after the
 * account itself — sometimes the display name, sometimes the bare address —
 * which reads as a duplicate of the account line right above it, and doesn't
 * even match what Google Calendar's own sidebar shows. "Primary" says the one
 * thing that row needs to say; whose it is has already been established, and
 * it's the word Google itself uses for that calendar.
 */
export function calendarName(target) {
  return target.primary ? "Primary" : target.summary;
}

/**
 * How one destination reads in the review screen's picker. With a single
 * account connected its address is the same on every line, so the calendar
 * name alone says everything; with several, the account is the part that
 * distinguishes two calendars that may well share a name.
 */
export function describeTarget(target, multiAccount) {
  const name = calendarName(target);
  return multiAccount ? `${target.email} · ${name}` : name;
}


/* ---- account store ---------------------------------------------------- */
// chrome.storage.local key "googleAccounts": an array, oldest connection
// first, of { sub, email, refreshToken, accessToken, expiresAt, scopes,
// needsReconnect, preferredCalendarId }.

const STORE_KEY = "googleAccounts";

export async function accounts() {
  const { [STORE_KEY]: list } = await chrome.storage.local.get(STORE_KEY);
  return Array.isArray(list) ? list : [];
}

async function saveAccounts(list) {
  await chrome.storage.local.set({ [STORE_KEY]: list });
}

export async function hasConnectedAccount() {
  return (await accounts()).length > 0;
}

/** Patch one stored account in place; a no-op if it's gone. */
export async function updateAccount(sub, patch) {
  const list = await accounts();
  const account = list.find((a) => a.sub === sub);
  if (account) await saveAccounts(upsertAccount(list, { ...account, ...patch }));
}

/* ---- token exchange ---------------------------------------------------- */

async function exchange(body) {
  const res = await fetch(TOKEN_ENDPOINT, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new ExchangeError(
      data.error_description || data.error || `Google token exchange failed (${res.status})`,
      data.error ?? "",
      res.status
    );
  }
  return data;
}

// One refresh per account at a time: a batch of ten inserts arriving with a
// stale token must share a single round trip, not race ten identical ones.
const refreshing = new Map();

/**
 * A live access token for the account, refreshing through the relay when the
 * cached one is stale. `force` skips the cache — the recovery path after the
 * Calendar API answers 401 despite a token that looked fresh.
 */
export async function getAccessToken(sub, { force = false } = {}) {
  const account = (await accounts()).find((a) => a.sub === sub);
  if (!account) throw new Error("That Google account is no longer connected. Reconnect it in Settings.");
  if (account.needsReconnect) throw new ReconnectRequiredError(account.email);
  if (!force && isFresh(account)) return account.accessToken;

  if (!refreshing.has(sub)) {
    refreshing.set(sub, refreshAccount(account).finally(() => refreshing.delete(sub)));
  }
  return refreshing.get(sub);
}

async function refreshAccount(account) {
  let data;
  try {
    data = await exchange({ grant_type: "refresh_token", refresh_token: account.refreshToken });
  } catch (err) {
    if (err.code === "invalid_grant") {
      // The refresh token is dead. Remember that, so every caller from now on
      // gets the reconnect message instead of a doomed network round trip.
      await updateAccount(account.sub, { needsReconnect: true });
      throw new ReconnectRequiredError(account.email);
    }
    throw err;
  }

  // Permissions can be withdrawn at myaccount.google.com long after connecting,
  // and the refresh grant is the only place that shows up before a call fails.
  // Judged only when Google actually said: an absent scope field is not
  // evidence of a narrowed grant, and treating it as one would strand every
  // working account.
  if (data.scope && missingScopes(data.scope).length) {
    await updateAccount(account.sub, { needsReconnect: true, reconnectReason: SCOPE_MISSING_NOTE });
    // Same class, so every existing `instanceof` check keeps working; the flag
    // is what lets describeError say the token is disallowed rather than dead.
    const err = new ReconnectRequiredError(account.email);
    err.scopeDenied = true;
    throw err;
  }

  const updated = {
    ...account,
    accessToken: data.access_token,
    expiresAt: Date.now() + (data.expires_in ?? 3600) * 1000,
    needsReconnect: false,
    reconnectReason: "",
  };
  if (data.refresh_token) updated.refreshToken = data.refresh_token; // Google rotates these occasionally
  await saveAccounts(upsertAccount(await accounts(), updated));
  return updated.accessToken;
}

/**
 * A fresh Google id_token for the account — hosted mode's proof of identity,
 * verified server-side. The refresh grant returns one because the original
 * consent included the openid scope. The access token that rides along is
 * stored too, so this doubles as a refresh rather than wasting it.
 */
export async function freshIdToken(sub) {
  const account = (await accounts()).find((a) => a.sub === sub);
  if (!account) throw new Error("That Google account is no longer connected. Reconnect it in Settings.");
  if (account.needsReconnect) throw new ReconnectRequiredError(account.email);

  let data;
  try {
    data = await exchange({ grant_type: "refresh_token", refresh_token: account.refreshToken });
  } catch (err) {
    if (err.code === "invalid_grant") {
      await updateAccount(account.sub, { needsReconnect: true });
      throw new ReconnectRequiredError(account.email);
    }
    throw err;
  }

  await updateAccount(sub, {
    accessToken: data.access_token,
    expiresAt: Date.now() + (data.expires_in ?? 3600) * 1000,
    needsReconnect: false,
    reconnectReason: "",
    ...(data.refresh_token ? { refreshToken: data.refresh_token } : {}),
  });

  if (!data.id_token) throw new Error("Google didn't return an identity token — try reconnecting the account.");
  return data.id_token;
}

/* ---- connect / disconnect ---------------------------------------------- */

// Chrome sizes the launchWebAuthFlow window off the display, so on a large
// monitor the account chooser — a card a few hundred pixels wide — arrives in a
// near-fullscreen window. The API takes no size option, so the window is
// reshaped the moment Chrome creates it: windows.onCreated fires with the auth
// popup, and windows.update resizes and re-centres it over the window the user
// was in. Entirely best-effort — if the event doesn't arrive or the update
// fails, sign-in still runs, just in Chrome's oversized window.
//
// The size below is the one Ronan settled on by resizing the window by hand and
// reading the numbers off. It is deliberately generous — Google's consent card
// is a fixed centred column, so the extra is breathing room rather than more
// card. Still clamped to the window it centres over, so a smaller display gets
// the largest window that fits instead of one hanging off the screen.
const AUTH_WINDOW = { width: 1295, height: 1017 };

// The shrinker below claims the first popup window it sees, but the sign-in
// flow itself opens one: on every outcome, good or bad, background.js reopens
// popup.html in a popup window so the user isn't left staring at nothing (see
// openPopupSurface). That window is created within milliseconds of the auth
// flow ending, which is close enough to the shrinker's own window to be caught
// by mistake — and a popup.html sized for a consent screen is unmistakable.
// So the extension declares its own popups, and the shrinker skips them.
let ownPopups = 0;

/** Create a popup window of our own without the auth shrinker reshaping it. */
export async function asOwnPopup(create) {
  ownPopups += 1;
  try {
    return await create();
  } finally {
    // onCreated has already fired by the time create() resolves, but releasing
    // a task later costs nothing and covers a late event.
    setTimeout(() => {
      ownPopups -= 1;
    }, 0);
  }
}

/** Bounds of the window the user is in, read before the auth window exists. */
async function anchorBounds() {
  try {
    const win = await chrome.windows.getLastFocused();
    if (win?.width && win?.height) return win;
  } catch {}
  return null;
}

/**
 * Watch for the auth popup and shrink it. Returns a stop function; call it once
 * the flow is over so a stray listener can't reshape some later popup.
 */
function shrinkAuthWindow(anchor) {
  if (!chrome.windows?.onCreated) return () => {};

  const onCreated = (win) => {
    // Anything that isn't a popup belongs to the user, not the auth flow —
    // leave it alone and keep waiting. So does a popup the extension opened
    // itself; that one is ours and is already the size it wants to be.
    if (win?.type !== "popup" || win.id == null || ownPopups > 0) return;
    chrome.windows.onCreated.removeListener(onCreated);

    const width = anchor ? Math.min(AUTH_WINDOW.width, anchor.width) : AUTH_WINDOW.width;
    const height = anchor ? Math.min(AUTH_WINDOW.height, anchor.height) : AUTH_WINDOW.height;
    const box = anchor
      ? {
          width,
          height,
          left: Math.round(anchor.left + (anchor.width - width) / 2),
          top: Math.round(anchor.top + (anchor.height - height) / 2),
        }
      : { width, height };

    // Remembered so a second attempt can find this window instead of opening a
    // rival one next to it — see openAuthWindow below.
    chrome.storage.session.set({ [AUTH_WINDOW_KEY]: win.id }).catch(() => {});
    chrome.windows.update(win.id, box).catch(() => {});
  };

  chrome.windows.onCreated.addListener(onCreated);
  return () => chrome.windows.onCreated.removeListener(onCreated);
}

/**
 * One message for every way the consent window can end without a code —
 * cancelled, closed, denied, or failed outright. Chrome's own string for the
 * common case is "The user did not approve access.", which is developer-facing,
 * reads as an accusation, and says nothing about what to do next. None of these
 * outcomes are distinguishable to the user or actionable differently, so they
 * all get the same plain sentence.
 */
const SIGN_IN_FAILED = "Connection failed. Please try again.";

/**
 * Asking Google for consent twice at once opens two consent windows, and the
 * second one lands on top of the first — which is what it looks like when a
 * sign-in "duplicates itself".
 *
 * background.js already refuses a second attempt while one is in flight
 * (signInFlight), but that guard is a variable in the service worker, and an
 * idle worker is torn down after about thirty seconds while the consent window
 * sits there untouched. The worker comes back with no memory of the flow and
 * the next click starts a fresh one. So the marker outlives the worker: session
 * storage, holding the id of the window itself.
 *
 * Keyed to the window rather than a timestamp deliberately. A window id that no
 * longer resolves is proof nothing is open, so a flow that ended without ever
 * reaching its callback — the worker died, the window was closed from the dock —
 * heals on the next attempt instead of locking sign-in out for a fixed wait.
 */
const AUTH_WINDOW_KEY = "authWindowId";
const SIGN_IN_ALREADY_OPEN =
  "A Google sign-in window is already open. Finish it or close it, then try again.";

/** The consent window still on screen from an earlier attempt, if there is one. */
async function openAuthWindow() {
  try {
    const { [AUTH_WINDOW_KEY]: id } = await chrome.storage.session.get(AUTH_WINDOW_KEY);
    if (id == null) return null;
    try {
      await chrome.windows.get(id);
      return id;
    } catch {
      await chrome.storage.session.remove(AUTH_WINDOW_KEY);
      return null;
    }
  } catch {
    // Never let the guard itself be the reason sign-in can't start.
    return null;
  }
}

async function launchWebAuthFlow(url) {
  const open = await openAuthWindow();
  if (open != null) {
    // Raise it rather than only naming it. The window is nearly always behind
    // the browser, which is the whole reason it was forgotten, so the message
    // and the window arrive together.
    chrome.windows.update(open, { focused: true, drawAttention: true }).catch(() => {});
    throw new Error(SIGN_IN_ALREADY_OPEN);
  }

  const stop = shrinkAuthWindow(await anchorBounds());
  try {
    return await new Promise((resolve, reject) => {
      chrome.identity.launchWebAuthFlow({ url, interactive: true }, (redirect) => {
        const err = chrome.runtime.lastError;
        // Deliberately not err.message in the thrown error — see SIGN_IN_FAILED.
        // Reading lastError at all is still required, or Chrome logs it as
        // unchecked. It does go to the console, though: the friendly sentence
        // covers cancelled, closed, denied and rate-limited alike, so without
        // this line there is no way to tell afterwards which one happened.
        if (err || !redirect) {
          console.error("[quick-add-calendar] sign-in failed —", err?.message ?? "no redirect");
          reject(new Error(SIGN_IN_FAILED));
        } else resolve(redirect);
      });
    });
  } finally {
    stop();
    await chrome.storage.session.remove(AUTH_WINDOW_KEY).catch(() => {});
  }
}

/**
 * Run the whole sign-in: consent window, code exchange, store the account.
 * Reconnecting an existing account goes through here too — same flow, and the
 * upsert replaces the dead tokens. Returns { sub, email, idToken } — the
 * idToken so hosted sign-in can open its session without a second exchange.
 */
export async function connectAccount() {
  if (!clientConfigured()) {
    throw new Error("Google sign-in isn't configured in this build yet.");
  }

  const verifier = randomVerifier();
  const state = randomVerifier();
  const redirectUri = chrome.identity.getRedirectURL();
  const url = buildAuthUrl({
    clientId: CLIENT_ID,
    redirectUri,
    challenge: await challengeFor(verifier),
    state,
    scopes: SCOPES,
  });

  const params = new URL(await launchWebAuthFlow(url)).searchParams;
  const error = params.get("error");
  if (error) {
    console.error("[quick-add-calendar] sign-in refused —", error, params.get("error_description") ?? "");
    // Google's own throttle, and the one refusal with a different answer:
    // everything else here is "try again", this one is "try again later". It
    // arrives after several sign-ins in quick succession — which is exactly
    // what a user who has just been failing at this does — so being told to
    // keep retrying is the worst possible advice at that moment.
    if (error === "rate_limit_exceeded" || error === "temporarily_unavailable") {
      throw new Error(
        "Google is temporarily limiting sign-in attempts from this browser. Wait a minute, then try again.",
      );
    }
    throw new Error(SIGN_IN_FAILED);
  }
  // A mismatched state is the one failure here that isn't ordinary — it means
  // the reply didn't belong to the request we made. Nothing the user can do
  // differs, so it reads the same; the distinction lives in this comment.
  if (params.get("state") !== state) throw new Error(SIGN_IN_FAILED);
  const code = params.get("code");
  if (!code) throw new Error(SIGN_IN_FAILED);

  const data = await exchange({
    grant_type: "authorization_code",
    code,
    code_verifier: verifier,
    redirect_uri: redirectUri,
  });

  // The consent screen lets each permission be unticked on its own, and both
  // calendar ones are load-bearing: without events nothing can be written, and
  // without the calendar list there is no picker and no way to show which
  // calendar an event is going to. Half a grant is a worse answer than none, so
  // refuse it here with a plain reason rather than storing it and failing
  // obscurely on the first insert.
  const granted = (data.scope ?? "").split(" ").filter(Boolean);
  if (missingScopes(data.scope).length) {
    // This consent *replaced* whatever grant the account already had rather
    // than adding to it, so an account already in storage is narrowed now too.
    // Flagging it is what stops Settings showing it as healthy while every call
    // it makes comes back 403. Revoking is the right answer only when there is
    // nothing stored to damage: it kills the whole grant, which would turn a
    // missing permission into a dead account as well.
    const { sub: shortSub } = parseIdToken(data.id_token);
    if (shortSub && (await accounts()).some((a) => a.sub === shortSub)) {
      await updateAccount(shortSub, { needsReconnect: true, reconnectReason: SCOPE_MISSING_NOTE });
    } else {
      revokeToken(data.refresh_token ?? data.access_token);
    }
    throw new Error("Calendar access wasn't granted. Connect again and leave every permission ticked.");
  }
  if (!data.refresh_token) {
    throw new Error("Google didn't grant lasting access — try connecting again.");
  }

  const { sub, email } = parseIdToken(data.id_token);
  if (!sub) throw new Error("Google's reply didn't identify the account — try again.");

  const existing = (await accounts()).find((a) => a.sub === sub);
  await saveAccounts(
    upsertAccount(await accounts(), {
      sub,
      email,
      refreshToken: data.refresh_token,
      accessToken: data.access_token,
      expiresAt: Date.now() + (data.expires_in ?? 3600) * 1000,
      scopes: granted,
      needsReconnect: false,
      reconnectReason: "",
      preferredCalendarId: existing?.preferredCalendarId ?? "primary",
    })
  );
  return { sub, email, idToken: data.id_token };
}

/** Fire-and-forget: revoking is a courtesy to the user's grants list. */
function revokeToken(token) {
  if (!token) return;
  fetch(`${REVOKE_ENDPOINT}?token=${encodeURIComponent(token)}`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
  }).catch(() => {});
}

/**
 * Revoke the grant at Google (best effort — revoking the refresh token kills
 * the whole grant) and forget the account locally. Local removal is the part
 * that must not fail: the user asked for the account to be gone.
 */
export async function disconnectAccount(sub) {
  const list = await accounts();
  const account = list.find((a) => a.sub === sub);
  if (account) revokeToken(account.refreshToken || account.accessToken);
  await saveAccounts(withoutAccount(list, sub));
}
