/**
 * Grok route built from pi-ai's official xAI provider pieces.
 *
 * We keep the OAuth token/login in the plugin (settings-page device flow and
 * `$DSH_HOME/subscriptions-lite/xai.json`), but inference, the model catalog,
 * the Responses API, tool calling and usage accounting come from pi-ai's
 * official `xai` provider. The route is cloned to `xai-sub` so it cannot
 * collide with a profile-configured `xai` provider.
 */
import { createProvider } from '@earendil-works/pi-ai'
import { openAIResponsesApi } from '@earendil-works/pi-ai/api/openai-responses.lazy'
import { xaiProvider } from '@earendil-works/pi-ai/providers/xai'
import { mergeGrokModels } from './catalog.js'
import { assertImageBudget } from '../image-budget.js'
import { PiAiAdapter } from '@deepseek-ai/dsh-llm-pi-ai'
import { resolveRetryPolicy } from '@deepseek-ai/dsh-llm'
import { providerSettings } from '../settings.js'

const PROVIDER = 'xai-sub'
// pi-ai divides the aggregate image budget by this count to size one request
// image: floor(maxRequestImageBytes / requestImageBudgetCount / 4) * 3. The
// profile we hand to PiAiAdapter never passes through the config schema, so the
// documented default of 20 is not applied for us: leaving it out made the size
// NaN, which slipped past the "< 1" guard and surfaced much later as
// "Image request maxImageBytes must be a positive integer" on every screenshot.
export const REQUEST_IMAGE_BUDGETS = {
  maxRequestImageBytes: 20971520,
  requestImageBudgetCount: 20,
  requestImagePixelBudget: 4194304,
  requestImageMaxBytes: 1048576,
}
const INERT_AUTH = {
  credentials: {
    async read() {},
    async list() { return [] },
    async modify() { throw new Error('grok: no pi-ai credential lifecycle') },
    async delete() {},
  },
  authContext: {
    async env() {},
    async fileExists() { return false },
  },
}

export const GROK_MODELS = xaiProvider().getModels().map((model) => ({ id: model.id, name: model.name }))

export function createGrokAdapter({ getToken, getAttachments, liveIds = [] }) {
  const official = xaiProvider()
  // The static pi-ai catalogue is the fallback; ids from the CLI proxy lead,
  // because the official endpoint answers 403 once the account is out of
  // credits while the proxy keeps serving its catalogue (2026-11-23).
  const staticModels = official.getModels().map((model) => ({ ...model, provider: PROVIDER, baseUrl: official.baseUrl }))
  const models = mergeGrokModels(staticModels, liveIds)

  const provider = createProvider({
    id: PROVIDER,
    name: 'Grok (subscription)',
    baseUrl: official.baseUrl,
    auth: {
      apiKey: {
        name: 'xAI OAuth',
        async resolve() {
          const token = getToken()
          return token ? { auth: { apiKey: token }, source: 'xAI OAuth' } : undefined
        },
      },
    },
    models,
    api: openAIResponsesApi(),
  })
  const profile = {
    provider: PROVIDER,
    displayName: 'Grok (subscription)',
    streamIdleTimeoutMs: 3e5,
    retryPolicy: resolveRetryPolicy(undefined, 'grok subscription retryPolicy'),
    configuredMaxTokens: new Map(),
    modelErrors: new Map(),
    ...REQUEST_IMAGE_BUDGETS,
    piProvider: provider,
  }
  // Fail here, not after the user has taken a screenshot.
  assertImageBudget(profile, 'grok')
  const adapter = new PiAiAdapter({
    profiles: () => new Map([[PROVIDER, profile]]),
    auth: INERT_AUTH,
    resolveApiKey: async () => getToken() ?? '',
    ...(getAttachments ? { resolveAttachments: getAttachments } : {}),
  })
  const baseListModels = adapter.listModels.bind(adapter)
  adapter.listModels = async (providerId) => {
    const { enabled, hidden } = providerSettings('grok')
    if (!enabled) return []
    const list = await baseListModels(providerId)
    const hide = new Set(hidden)
    return list.filter((model) => !hide.has(model.id))
  }
  return adapter
}
