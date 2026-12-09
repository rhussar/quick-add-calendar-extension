/**
 * Strips anything key-shaped out of text on its way to the UI.
 *
 * SDK errors aren't known to echo the API key back, but every error message this
 * extension surfaces passes through one funnel, so putting the guard there means
 * a key can't escape into the UI even if that changes upstream. Cheap insurance
 * on the one secret the extension holds.
 */
export function redact(text) {
  return String(text)
    .replace(/sk-ant-[A-Za-z0-9_-]{8,}/g, "sk-ant-<redacted>")
    // JWTs: the hosted-mode session token and Google id_tokens both look like
    // three base64url runs joined by dots.
    .replace(/\beyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\b/g, "<token>");
}
