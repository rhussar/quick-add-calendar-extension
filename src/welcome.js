// The install welcome (welcome.html). It asks Chrome one question — is the
// icon on the toolbar yet? — and paints the answer, so the page can move from
// "here's how to pin it" to "you're set" the moment the user actually does.
// No network, no storage: this is the whole script.

const views = document.querySelectorAll("[data-when]");
let shown = null;

function paint(pinned) {
  if (pinned === shown) return;
  shown = pinned;
  document.body.classList.toggle("is-pinned", pinned);
  const state = pinned ? "pinned" : "unpinned";
  for (const el of views) el.hidden = el.dataset.when !== state;
}

async function check() {
  try {
    const settings = await chrome.action.getUserSettings();
    paint(Boolean(settings.isOnToolbar));
  } catch {
    // Without the answer, keep showing how to pin. Telling someone they are
    // done when they aren't is the one failure worth avoiding here.
    paint(false);
  }
}

check();

// Chrome 130+ says when the toolbar changes. Older ones don't, so the page also
// re-asks every second while it's the visible tab — a local call, and the
// cheapest way to catch the pin the instant it happens on every supported
// version. Hidden tabs don't ask, and coming back to the tab asks at once.
chrome.action.onUserSettingsChanged?.addListener((settings) => paint(Boolean(settings.isOnToolbar)));
setInterval(() => {
  if (!document.hidden) check();
}, 1000);
document.addEventListener("visibilitychange", () => {
  if (!document.hidden) check();
});

// The press on this button is the user gesture openPopup() requires, and with
// the icon now pinned the popup opens right under it — the page hands over to
// the extension instead of describing it. openPopup() arrived in Chrome 127 and
// the manifest supports 120, so where it's missing or refuses, say where to click.
document.getElementById("try").addEventListener("click", async () => {
  try {
    await chrome.action.openPopup();
  } catch {
    document.getElementById("try-hint").hidden = false;
  }
});
