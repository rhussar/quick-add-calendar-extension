// Base64 for every file the popup sends — images and PDFs alike. Its own module
// rather than a neighbour of the PDF helpers: pdf.js pulls in pdf-lib, and the
// popup loads that only when a PDF is actually attached. A function every send
// needs can't live somewhere that drags ~420 KB in with it.

/**
 * Base64 for an Anthropic document/image block. Chunked because spreading a
 * multi-megabyte array into String.fromCharCode blows the call stack.
 */
export function toBase64(bytes) {
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const CHUNK = 0x8000;
  let binary = "";
  for (let i = 0; i < view.length; i += CHUNK) {
    binary += String.fromCharCode.apply(null, view.subarray(i, i + CHUNK));
  }
  // btoa emits no newlines, which is what the API requires.
  return btoa(binary);
}
