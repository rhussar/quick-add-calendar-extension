import { loadSettings, saveSettings, todaysSpend, applyPrefs } from "./settings.js";
import { formatUSD, DEFAULT_CAP_USD } from "./cost.js";

const $ = (id) => document.getElementById(id);

const settings = await loadSettings();
applyPrefs(settings);
$("cap").value = settings.capUSD ?? DEFAULT_CAP_USD;

/* ------------------------------------------------------------------- key --- */

/** Never render the whole key back at the user; the last 4 is enough to identify it. */
function maskKey(key) {
  return key.length > 8 ? `sk-ant-…${key.slice(-4)}` : "•".repeat(8);
}

function showStoredKey(key) {
  $("key-mask").textContent = maskKey(key);
  $("key-set").hidden = false;
  $("key-entry").hidden = true;
}

function showKeyEntry() {
  $("key-set").hidden = true;
  $("key-entry").hidden = false;
  $("apiKey").value = "";
  $("apiKey").focus();
}

if (settings.apiKey) showStoredKey(settings.apiKey);
$("key-change").addEventListener("click", showKeyEntry);

// Removing the key is the only in-product way to revoke access short of
// uninstalling, so it belongs here rather than being implied by "Change".
$("key-remove").addEventListener("click", async () => {
  await saveSettings({ apiKey: "" });
  settings.apiKey = "";
  showKeyEntry();
  keyMessage("Key removed from this device. Revoke it in the Anthropic console too.", "hint");
});

function keyMessage(text, kind) {
  const el = $("key-msg");
  el.textContent = text;
  el.className = kind === "error" ? "error" : kind === "ok" ? "saved" : "hint";
  el.hidden = false;
}

/** Validation runs in the service worker — it owns the SDK and every network call. */
function validateKey(apiKey) {
  return chrome.runtime.sendMessage({ type: "validateKey", apiKey });
}

/* ------------------------------------------------------------------ save --- */

$("save").addEventListener("click", async () => {
  const cap = Number($("cap").value);
  if (!Number.isFinite(cap) || cap <= 0) {
    $("cap").focus();
    return;
  }

  const typed = $("apiKey").value.trim();
  const patch = { capUSD: cap };

  if (typed) {
    $("save").disabled = true;
    keyMessage("Checking the key…", "hint");
    const result = await validateKey(typed);
    $("save").disabled = false;

    if (!result?.ok) {
      keyMessage(result?.error ?? "Couldn't verify that key.", "error");
      return;
    }
    patch.apiKey = typed;
    // Saving a key here is choosing to run on it.
    patch.mode = "byok";
    keyMessage("Key verified.", "ok");
    showStoredKey(typed);
  } else if (!settings.apiKey) {
    keyMessage("Add an API key to use your own key, or use the included credits from the popup.", "error");
    return;
  }

  await saveSettings(patch);
  settings.capUSD = cap;
  if (patch.apiKey) settings.apiKey = patch.apiKey;

  $("saved").hidden = false;
  setTimeout(() => ($("saved").hidden = true), 1800);
});

/* ----------------------------------------------------------------- spend --- */

const spend = await todaysSpend();
$("spend").textContent = spend > 0 ? `${formatUSD(spend)} spent today` : "";

// Google Calendar setup lives in the popup's Settings screen now.
