/**
 * Fail fast on the pi-ai provider profile we hand to PiAiAdapter.
 *
 * DSH's own config path parses a provider through the zod `Config` schema, which
 * fills defaults such as `requestImageBudgetCount: 20`. A plugin that constructs
 * `PiAiAdapter` directly never passes through that schema, so every field the
 * budget math reads has to be present already.
 *
 * A missing one does not fail here — it produces NaN, and pi-ai's own guard only
 * rejects values below 1, so NaN slips through and surfaces much later as
 * "Image request maxImageBytes must be a positive integer" (measured 2026-12-04,
 * after a screenshot had already been taken). This check recomputes pi-ai's
 * expression and throws at registration instead.
 */

/** The exact expression dsh-llm-pi-ai's resolveImageRequestBudget evaluates. */
export function resolveImageBytes(profile) {
  const allocated = Math.floor(profile.maxRequestImageBytes / profile.requestImageBudgetCount / 4) * 3
  return Math.min(allocated, profile.requestImageMaxBytes ?? profile.maxImageBytes ?? 1048576)
}

/**
 * Throw a named error when the profile cannot produce a usable image budget.
 *
 * @param profile Provider profile handed to PiAiAdapter.
 * @param label Route name used in the message.
 * @returns The resolved per-image byte cap.
 */
export function assertImageBudget(profile, label) {
  for (const field of ['maxRequestImageBytes', 'requestImageBudgetCount', 'requestImageMaxBytes']) {
    const value = profile?.[field]
    if (!Number.isSafeInteger(value) || value <= 0) {
      throw new Error(
        `${label}: profile field "${field}" must be a positive integer (got ${String(value)}); `
        + 'pi-ai fills it from its config schema, which a directly-constructed PiAiAdapter bypasses',
      )
    }
  }
  const bytes = resolveImageBytes(profile)
  if (!Number.isSafeInteger(bytes) || bytes <= 0) {
    throw new Error(`${label}: resolved image budget is ${String(bytes)}; check maxRequestImageBytes and requestImageBudgetCount`)
  }
  return bytes
}
