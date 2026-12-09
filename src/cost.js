// The spend guard. Nothing reaches the paid endpoint until preflight() clears it.
//
// The whole design rests on one fact: `count_tokens` is free and accepts the
// identical request body — PDF document blocks and images included. So we can
// measure the real cost of a request instead of guessing from file size, which
// is hopeless for PDFs (a text-light 200-page scan costs far more than a dense
// 20-page one).

// Pulling events out of a page into a fixed schema is extraction, not open-ended
// reasoning: the schema pins the shape of the answer, and the only real thinking
// is resolving a relative date against a timestamp we hand it. Sonnet 5 carries
// the same 1M context, the same adaptive thinking and effort ladder, and the same
// high-resolution vision as the Opus tier — the parts this actually leans on —
// at a fraction of the price.
export const MODEL = "claude-sonnet-5";

/**
 * USD per 1M tokens, claude-sonnet-5. Deliberately the standard rate rather than
 * the lower introductory one: this drives a spend cap, and a guard that
 * underestimates is a guard that lets a charge through.
 */
export const PRICE = { input: 3.0, output: 15.0 };

/** Multipliers on the input rate for cache writes / reads. */
const CACHE_WRITE_MULTIPLIER = 1.25;
const CACHE_READ_MULTIPLIER = 0.1;

export const DEFAULT_CAP_USD = 1.5;

/** Anthropic rejects requests over 32MB. */
export const MAX_REQUEST_BYTES = 32 * 1e6;

/**
 * What can actually be attached. A file goes up base64'd inside the JSON body,
 * which inflates it by 4/3 — so the ceiling on raw bytes is well under the 32MB
 * request limit, not equal to it. The slack left over covers the JSON envelope,
 * the instructions, and any typed text.
 */
export const MAX_UPLOAD_BYTES = 23 * 1e6;

/** Anthropic reads at most 100 pages of any single PDF. */
export const MAX_PDF_PAGES = 100;

/**
 * The hosted service's payload ceiling. quickaddcal.com's function refuses
 * bodies past ~4MB (Vercel's own hard limit sits just above, at 4.5MB), so
 * in hosted mode this — not MAX_UPLOAD_BYTES — is the number that matters:
 * base64 inflates by 4/3, making it roughly 3MB of raw attachment. Mirrors
 * MAX_BODY_BYTES in site/api/extract.js and is measured the same way, text
 * characters plus base64 characters; keep the two in step.
 */
export const MAX_HOSTED_BODY_BYTES = 4 * 1e6;

/** Encoded size of a payload, which is what counts against the request limit. */
export const base64Size = (byteLength) => Math.ceil(byteLength / 3) * 4;

export class OverBudgetError extends Error {
  constructor({ estimate, inputTokens, capUSD, pageCount }) {
    super(`Estimated $${estimate.toFixed(2)} exceeds the $${capUSD.toFixed(2)} cap`);
    this.name = "OverBudgetError";
    this.estimate = estimate;
    this.inputTokens = inputTokens;
    this.capUSD = capUSD;
    this.pageCount = pageCount ?? null;
  }
}

/**
 * Worst-case price of a request: measured input, plus every output token we've
 * allowed ourselves. Real output is far smaller, so the estimate is a ceiling —
 * which is the only useful direction for a spend cap to be wrong in.
 */
export function estimateCost(inputTokens, maxTokens) {
  return (inputTokens * PRICE.input + maxTokens * PRICE.output) / 1_000_000;
}

/** What a completed call actually cost, from the response's usage block. */
export function actualCost(usage) {
  if (!usage) return 0;
  const {
    input_tokens = 0,
    output_tokens = 0,
    cache_creation_input_tokens = 0,
    cache_read_input_tokens = 0,
  } = usage;
  return (
    (input_tokens * PRICE.input +
      cache_creation_input_tokens * PRICE.input * CACHE_WRITE_MULTIPLIER +
      cache_read_input_tokens * PRICE.input * CACHE_READ_MULTIPLIER +
      output_tokens * PRICE.output) /
    1_000_000
  );
}

/**
 * Count the assembled request and refuse it if it would breach the cap.
 * Returns { inputTokens, estimate } when the request is cleared to send.
 */
export async function preflight({ client, system, messages, maxTokens, capUSD, pageCount }) {
  const { input_tokens: inputTokens } = await client.messages.countTokens({
    model: MODEL,
    system,
    messages,
  });

  const estimate = estimateCost(inputTokens, maxTokens);
  if (estimate > capUSD) {
    throw new OverBudgetError({ estimate, inputTokens, capUSD, pageCount });
  }
  return { inputTokens, estimate };
}

/**
 * How many pages of a PDF fit under the cap, given what the whole document
 * costs. Deliberately rounds down and keeps ~10% slack: page cost is uneven
 * (a dense agenda page costs more than a title page), so a suggestion that
 * lands just under the cap would often bounce on the re-count.
 */
export function pagesWithinBudget({ totalPages, totalInputTokens, maxTokens, capUSD }) {
  if (!totalPages || !totalInputTokens) return null;
  const budgetForInput = (capUSD - (maxTokens * PRICE.output) / 1_000_000) / PRICE.input;
  if (budgetForInput <= 0) return null;
  const affordableTokens = budgetForInput * 1_000_000 * 0.9;
  const pages = Math.floor((affordableTokens / totalInputTokens) * totalPages);
  // Never suggest a range the API would reject on page count alone.
  return Math.max(1, Math.min(totalPages, MAX_PDF_PAGES, pages));
}

export function formatUSD(amount) {
  return amount < 0.01 && amount > 0 ? "<$0.01" : `$${amount.toFixed(2)}`;
}
