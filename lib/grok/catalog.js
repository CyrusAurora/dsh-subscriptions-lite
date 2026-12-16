/**
 * Grok model catalogue.
 *
 * The official model endpoint (api.x.ai/v1/models) answers 403
 * `personal-team-blocked:spending-limit` once the account is out of credits,
 * while the Grok CLI proxy keeps serving its catalogue — measured 2026-11-23:
 * api.x.ai 403, cli-chat-proxy 200 with grok-4.7 / grok-4.7-build-fast /
 * grok-4.6 / grok-4.5. The CLI proxy also requires the CLI identity header.
 * V1ki/dsh-plugin-subscriptions splits the catalogue the same way (grok.ts:407
 * and :487).
 */
export const GROK_CLI_MODELS_URL = 'https://cli-chat-proxy.grok.com/v1/models'

/** Headers the CLI proxy requires; without them the token is not honoured. */
export const GROK_CLI_HEADERS = Object.freeze({
  'x-xai-token-auth': 'xai-grok-cli',
  accept: 'application/json',
})

/**
 * Fetch the CLI catalogue.
 * @param {{token: string, fetchImpl?: typeof fetch, signal?: AbortSignal}} options
 * @returns {Promise<string[]>} model ids, in the order the proxy lists them
 */
export async function fetchGrokCliModels({ token, fetchImpl = fetch, signal } = {}) {
  if (!token) return []
  const response = await fetchImpl(GROK_CLI_MODELS_URL, {
    headers: { ...GROK_CLI_HEADERS, authorization: 'Bearer ' + token },
    ...(signal === undefined ? {} : { signal }),
  })
  if (!response.ok) return []
  const payload = await response.json().catch(() => null)
  const rows = Array.isArray(payload?.data) ? payload.data : Array.isArray(payload) ? payload : []
  return rows.map((row) => (typeof row?.id === 'string' ? row.id.trim() : '')).filter(Boolean)
}

/**
 * Merge the live ids into the static catalogue.
 *
 * Static entries keep their metadata; live-only ids are appended with a display
 * name derived from the id so the picker never shows a blank label. The live
 * order wins so the newest models sort first.
 */
export function mergeGrokModels(staticModels, liveIds) {
  const base = Array.isArray(staticModels) ? staticModels : []
  // A live-only id must still look like a pi-ai model: the picker reads
  // model.input/output, so an id-only entry failed the whole list with
  // "model.input is not iterable" (measured 2026-11-25, first picker open after
  // a restart, when every CLI id — grok-4.7/4.6/4.5 — was newer than the static
  // catalogue). Clone the newest known model's shape and keep the live id/name.
  const shape = base[0] ?? {
    api: 'openai-responses',
    input: ['text', 'image'],
    output: ['text'],
    reasoning: true,
    contextWindow: 256000,
    maxTokens: 30000,
  }
  const byId = new Map(base.map((model) => [model.id, model]))
  const out = []
  for (const id of Array.isArray(liveIds) ? liveIds : []) {
    const known = byId.get(id)
    out.push(known ?? { ...shape, id, name: displayName(id), provider: 'xai-sub' })
    byId.delete(id)
  }
  for (const model of byId.values()) out.push(model)
  return out
}

function displayName(id) {
  return String(id)
    .replace(/^grok-/, 'Grok ')
    .replace(/-/g, ' ')
    .replace(/\b\w/g, (character) => character.toUpperCase())
}
