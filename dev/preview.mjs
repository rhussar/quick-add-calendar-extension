// Dev-only: renders the popup and options page outside Chrome with a stubbed
// extension API, so layout and first-run states can be eyeballed without
// installing anything. Writes preview files into the build directory, which the
// next build wipes.
//
//   node dev/preview.mjs            → dist/
//
// Then serve that directory and open preview.html. Query params pick the state:
//   ?state=fresh     no consent, no key   (what a brand-new install sees:
//                    the welcome tour, then the disclosure)
//   ?state=reconsent consented on an older notice version — the disclosure, no tour
//   ?state=nokey     consented, no key
//   ?state=ready     consented + key, two accounts, four calendars (default)
//   ?state=solo      consented + key, one account, one calendar
//   ?state=template  consented + key, no account — the prefilled-tab fallback
//   ?state=credits   hosted mode: a balance, an Account row, and the Account screen
//
// Add &pinned=1 to drop the Done screen's pin tip.
//
// Add &draft=<text> to any state to seed what the omnibox hands over, which is
// how "q dinner friday 7pm" arrives from the address bar.
//
// ⚠️ This drops preview.html, options-preview.html, and sample.pdf into the build
// directory. Rebuild before zipping for the store — see STORE_LISTING.md. For
// store screenshots use `npm run shots`, which writes to its own directory and
// leaves the build alone.
import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { makeStub, makeSamplePdf } from "./stub.mjs";

const root = dirname(fileURLToPath(import.meta.url));
const dist = join(root, "..", "dist");

const stub = makeStub();
const policy = `<meta http-equiv="Content-Security-Policy" content="default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'">`;

for (const [src, out] of [["popup.html", "preview.html"], ["options.html", "options-preview.html"]]) {
  const html = await readFile(join(dist, src), "utf-8");
  await writeFile(join(dist, out), html.replace('<head>', `<head>\n  ${policy}`).replace('<script type="module"', `${stub}<script type="module"`));
}

await writeFile(join(dist, "sample.pdf"), await makeSamplePdf());

console.log("preview written → dist/ (?state=fresh|reconsent|nokey|ready|solo|template)");
