// Image token cost is set by pixel dimensions, not file size: roughly
// (width × height) / 750. A native retina screenshot lands in the model's
// high-resolution tier and bills up to ~4,784 tokens — by far the largest line
// item in a request, several times the instructions and the reply combined.
//
// 1568px on the long edge was Anthropic's document-reading ceiling for years
// before the high-res tier existed, so it is a well-proven size for reading text
// off a flyer, an email screenshot, or a ticket. It costs ~1,850 tokens: about a
// third of native, with no measurable loss on this task.

/** Long-edge ceiling, in pixels. Raise it if small print starts getting missed. */
export const MAX_IMAGE_EDGE = 1568;

/** JPEG quality for photographic sources. Text sources stay lossless — see below. */
const JPEG_QUALITY = 0.92;

/**
 * Shrink an image to MAX_IMAGE_EDGE on its long side, preserving aspect ratio.
 * Returns the input untouched when it already fits, or when anything in the
 * decode path fails — a request that costs more is better than one that breaks.
 *
 * PNG sources re-encode as PNG. They are overwhelmingly screenshots, where the
 * text is the entire point and JPEG ringing around glyph edges is exactly the
 * artifact that would cost us a character. Everything else goes to JPEG, which
 * is dramatically smaller for photographs and leaves more room under the upload
 * limit. Format has no bearing on token cost either way; only pixels do.
 */
export async function downscaleImage(bytes, mediaType) {
  try {
    const bitmap = await createImageBitmap(new Blob([bytes], { type: mediaType }));
    const { width, height } = bitmap;
    const longEdge = Math.max(width, height);

    if (longEdge <= MAX_IMAGE_EDGE) {
      bitmap.close();
      return { bytes, mediaType };
    }

    const scale = MAX_IMAGE_EDGE / longEdge;
    const w = Math.round(width * scale);
    const h = Math.round(height * scale);

    const canvas = new OffscreenCanvas(w, h);
    const ctx = canvas.getContext("2d");
    // Text survives a 2-3x reduction far better with smoothing on than with the
    // nearest-neighbour default some paths fall back to.
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(bitmap, 0, 0, w, h);
    bitmap.close();

    const outType = mediaType === "image/png" ? "image/png" : "image/jpeg";
    const blob = await canvas.convertToBlob(
      outType === "image/jpeg" ? { type: outType, quality: JPEG_QUALITY } : { type: outType }
    );

    return { bytes: new Uint8Array(await blob.arrayBuffer()), mediaType: outType };
  } catch {
    return { bytes, mediaType };
  }
}
