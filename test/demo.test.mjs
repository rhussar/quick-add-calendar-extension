import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";

test("the default build has no external host permissions or pinned app identity", async () => {
  const manifest = JSON.parse(await readFile("dist/manifest.json", "utf8"));
  assert.deepEqual(manifest.host_permissions, []);
  assert.equal(manifest.key, undefined);
  assert.match(manifest.content_security_policy.extension_pages, /connect-src 'none'/);
});

test("both preview pages load the local fixture under a no-network policy", async () => {
  for (const file of ["preview.html", "options-preview.html"]) {
    const page = await readFile(`dist/${file}`, "utf8");
    assert.match(page, /Content-Security-Policy[^>]+connect-src 'none'/);
    assert.match(page, /stub-session/);
  }
  const worker = await readFile("dist/background.js", "utf8");
  assert.doesNotMatch(worker, /https:\/\/quickaddcal\.com\/api|apps\.googleusercontent\.com/);
});
