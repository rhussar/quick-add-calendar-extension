import { PDFDocument } from "pdf-lib";

// PDF handling runs in the popup, where the File objects live. Trimming happens
// before anything is base64'd or uploaded, so an over-budget document costs
// nothing but a local re-count.
//
// The popup imports this module dynamically, the first time a PDF is attached.
// pdf-lib is about 420 KB of what would otherwise be a ~490 KB popup bundle, and
// most opens never involve a PDF — so nothing that every send needs belongs in
// here (see base64.js).

export async function readPageCount(bytes) {
  const doc = await PDFDocument.load(bytes, { ignoreEncryption: true });
  return doc.getPageCount();
}

/**
 * Extract an inclusive 1-indexed page range into a new PDF.
 * Out-of-range values are clamped rather than thrown — the range comes from a
 * number input the user can type anything into.
 */
export async function slicePages(bytes, fromPage, toPage) {
  const source = await PDFDocument.load(bytes, { ignoreEncryption: true });
  const total = source.getPageCount();

  const from = Math.max(1, Math.min(total, Math.floor(fromPage) || 1));
  const to = Math.max(from, Math.min(total, Math.floor(toPage) || total));

  if (from === 1 && to === total) return { bytes, pageCount: total };

  const out = await PDFDocument.create();
  const indices = Array.from({ length: to - from + 1 }, (_, i) => from - 1 + i);
  const pages = await out.copyPages(source, indices);
  for (const page of pages) out.addPage(page);

  return { bytes: await out.save(), pageCount: indices.length };
}
