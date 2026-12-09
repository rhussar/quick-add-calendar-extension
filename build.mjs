import * as esbuild from "esbuild";
import { cp, mkdir, rm, readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { basename, dirname, join } from "node:path";

const root = dirname(fileURLToPath(import.meta.url));
const watch = process.argv.includes("--watch");
const dist = join(root, "dist");

const clientId = process.env.QAC_GOOGLE_CLIENT_ID?.trim() || "";
const inputOrigin = process.env.QAC_API_ORIGIN?.trim() || "";
if (Boolean(clientId) !== Boolean(inputOrigin)) {
  throw new Error("Set QAC_API_ORIGIN and QAC_GOOGLE_CLIENT_ID together.");
}
if (clientId && !/^[-\w]+\.apps\.googleusercontent\.com$/.test(clientId)) {
  throw new Error("QAC_GOOGLE_CLIENT_ID must be a Google OAuth client ID.");
}

const origin = inputOrigin ? new URL(inputOrigin) : null;
if (origin && (origin.protocol !== "https:" || origin.origin !== inputOrigin.replace(/\/$/, ""))) {
  throw new Error("QAC_API_ORIGIN must be an HTTPS origin without a path, credentials or query.");
}

async function writeManifest() {
  const manifest = JSON.parse(await readFile(join(root, "public/manifest.json"), "utf-8"));
  if (origin) {
    manifest.host_permissions = [
      "https://www.googleapis.com/*",
      "https://oauth2.googleapis.com/*",
      `${origin.origin}/*`,
    ];
  }

  const hosts = manifest.host_permissions.map((host) => host.replace(/\/\*$/, ""));
  const connect = hosts.length ? hosts.join(" ") : "'none'";
  manifest.content_security_policy = {
    extension_pages: `script-src 'self'; object-src 'self'; connect-src ${connect};`,
  };
  manifest.name += " (Dev)";
  manifest.action.default_title += " (Dev)";
  await writeFile(join(dist, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
}

const shared = {
  outdir: dist,
  bundle: true,
  format: "esm",
  target: "chrome120",
  platform: "browser",
  define: {
    "process.env.NODE_ENV": '"production"',
    global: "globalThis",
    __QAC_BACKEND_ORIGIN__: JSON.stringify(origin?.origin ?? ""),
    __QAC_GOOGLE_CLIENT_ID__: JSON.stringify(clientId),
  },
  // The review card carries the extension's own icon into a page it has
  // injected, which means the bytes have to travel with the code: a fetch for
  // chrome-extension://…/icon128.png is a connect-src the policy above does not
  // list, and linking the file instead would mean making it web-accessible —
  // which is how any site on the internet could test whether this extension is
  // installed. A kilobyte, inlined once, and always the file on disk.
  loader: { ".png": "dataurl" },
  sourcemap: watch ? "inline" : false,
  minify: !watch,
  logLevel: "info",
};

// The worker and the full-tab pages: one self-contained file each. No splitting
// here — a service worker cannot import() at all, and splitting across entries
// would move code the popup and the worker share into common chunks, which would
// quietly hollow out every build check that asserts what one bundle does or
// doesn't contain.
const pages = {
  ...shared,
  entryPoints: [
    join(root, "src/background.js"),
    join(root, "src/options.js"),
    join(root, "src/welcome.js"),
  ],
};

// The popup on its own, so it alone can be split. Its only dynamic import is
// pdf.js, which carries pdf-lib: ~420 KB that used to be parsed on every popup
// open, now a chunk fetched the first time a PDF is attached. A single entry
// means splitting can only ever produce that chunk, never a shared one.
const popup = {
  ...shared,
  entryPoints: [join(root, "src/popup.js")],
  splitting: true,
  chunkNames: "chunks/[name]-[hash]",
};

await rm(dist, { recursive: true, force: true });
await mkdir(dist, { recursive: true });
// Finder leaves .DS_Store in public/ and it rode all the way into the store
// upload — dist/ is copied wholesale into the package. Filtered here rather
// than at zip time so dist/ is clean for unpacked loading too.
await cp(join(root, "public"), dist, {
  recursive: true,
  filter: (src) => basename(src) !== ".DS_Store",
});
await writeManifest(); // must follow the copy — it overwrites the copied manifest

if (watch) {
  for (const config of [pages, popup]) await (await esbuild.context(config)).watch();
  console.log("watching… (re-run to pick up HTML/CSS/manifest edits)");
} else {
  await Promise.all([esbuild.build(pages), esbuild.build(popup)]);
  console.log("built → dist/");
}
