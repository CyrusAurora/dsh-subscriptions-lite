/**
 * SuperGrok provider backed by pi-ai's official xAI Responses implementation.
 *
 * Login and quota share the same xAI OAuth token in xai.json; this adapter
 * exposes pi-ai's official xAI model catalogue directly to DSH.
 */
import { LlmAdapter, LlmError, resolveRetryPolicy } from '@deepseek-ai/dsh-llm'
import { PiAiAdapter } from '@deepseek-ai/dsh-llm-pi-ai'
import { createProvider } from '@earendil-works/pi-ai'
import { openAIResponsesApi } from '@earendil-works/pi-ai/api/openai-responses.lazy'
import { xaiProvider } from '@earendil-works/pi-ai/providers/xai'
import { assertImageBudget } from '../image-budget.js'
import { providerSettings } from '../settings.js'

export const PROVIDER = 'xai-sub'
export const PROVIDER_NAME = 'SuperGrok (xAI)'
export const XAI_MODELS = xaiProvider().getModels()
export const XAI_MODEL_IDS = new Set(XAI_MODELS.map((model) => model.id))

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
    async modify() { throw new Error('supergrok: no pi-ai credential lifecycle') },
    async delete() {},
  },
  authContext: {
    async env() {},
    async fileExists() { return false },
  },
}

export function createOfficialXaiAdapter({ getAccessToken, resolveAttachments }) {
  const official = xaiProvider()
  const models = XAI_MODELS.map((model) => ({ ...model, provider: PROVIDER, baseUrl: official.baseUrl }))
  const provider = createProvider({
    id: PROVIDER,
    name: PROVIDER_NAME,
    baseUrl: official.baseUrl,
    auth: {
      apiKey: {
        name: 'xAI OAuth',
        async resolve() {
          const token = await getAccessToken()
          return token ? { auth: { apiKey: token }, source: 'xAI OAuth' } : undefined
        },
      },
    },
    models,
    api: openAIResponsesApi(),
  })
  const profile = {
    provider: PROVIDER,
    displayName: PROVIDER_NAME,
    streamIdleTimeoutMs: 3e5,
    retryPolicy: resolveRetryPolicy(undefined, 'supergrok retryPolicy'),
    configuredMaxTokens: new Map(),
    modelErrors: new Map(),
    ...REQUEST_IMAGE_BUDGETS,
    piProvider: provider,
  }
  assertImageBudget(profile, 'supergrok')
  return new PiAiAdapter({
    profiles: () => new Map([[PROVIDER, profile]]),
    auth: INERT_AUTH,
    resolveApiKey: async () => {
      let token
      try { token = await getAccessToken() } catch (error) {
        throw new LlmError('SuperGrok is not signed in with xAI', 'MISSING_CREDENTIAL', { cause: error })
      }
      if (!token) throw new LlmError('SuperGrok is not signed in with xAI', 'MISSING_CREDENTIAL')
      return token
    },
    ...(resolveAttachments === undefined ? {} : { resolveAttachments }),
  })
}

export class SuperGrokAdapter extends LlmAdapter {
  constructor(options = {}) {
    super()
    this.logger = options.logger
    this.inner = options.inner ?? createOfficialXaiAdapter(options)
  }

  providerInfo(provider) {
    return { id: provider, name: PROVIDER_NAME }
  }

  providerRetryPolicy() {
    return this.inner.providerRetryPolicy?.(PROVIDER)
  }

  imageRequestPricing(provider, model) {
    return this.inner.imageRequestPricing?.(PROVIDER, model)
  }

  imageRequestTarget(provider, model, image) {
    return this.inner.imageRequestTarget?.(PROVIDER, model, image)
  }

  async listAllModels() {
    const models = await this.inner.listModels(PROVIDER)
    return models.map((model) => ({ ...model, provider: PROVIDER }))
  }

  async listModels(provider) {
    const { enabled, hidden } = providerSettings('xai')
    if (!enabled) return []
    const hide = new Set(hidden)
    const models = await this.listAllModels()
    return models.filter((model) => !hide.has(model.id))
  }

  async resolveModel(provider, model, signal) {
    const info = await this.inner.resolveModel(PROVIDER, model, signal)
    return { ...info, provider: PROVIDER }
  }

  async *stream(options) {
    if (!providerSettings('xai').enabled) {
      throw new LlmError('SuperGrok is disabled in Subscriptions settings', 'AUTH')
    }
    yield* this.inner.stream({ ...options, provider: PROVIDER })
  }

  async dispose() {
    await this.inner.dispose?.()
  }
}
