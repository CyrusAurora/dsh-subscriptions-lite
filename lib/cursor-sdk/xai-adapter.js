/**
 * SuperGrok inference through pi-ai's official xAI provider.
 *
 * The plugin still selects a model by its SDK catalog id (for example
 * `grok-4.7[context=256k,reasoning_effort=medium,fast=false]`); this adapter
 * converts that id back to the xAI model name and sends the request through
 * the official OpenAI Responses provider using the xAI OAuth subscription.
 */
import { LlmAdapter, LlmError, resolveRetryPolicy } from '@deepseek-ai/dsh-llm'
import { PiAiAdapter } from '@deepseek-ai/dsh-llm-pi-ai'
import { createProvider } from '@earendil-works/pi-ai'
import { openAIResponsesApi } from '@earendil-works/pi-ai/api/openai-responses.lazy'
import { xaiProvider } from '@earendil-works/pi-ai/providers/xai'
import { assertImageBudget } from '../image-budget.js'
import { parseSdkModelId } from './models.js'

export const XAI_PROVIDER = 'xai-sub'
const XAI_MODELS = xaiProvider().getModels()
export const XAI_MODEL_IDS = new Set(XAI_MODELS.map((model) => model.id))

/** Catalog fallback when the Cursor SDK catalog cannot be read. */
export function xaiFallbackModels() {
  return [{
    id: 'grok-4.7[context=256k,reasoning_effort=medium,fast=false]',
    name: 'Grok 4.7 · 256k context · medium · standard',
    contextWindow: 256000,
    locked: true,
  }]
}

// Same direct-construction image budget defaults as the retired xAI provider.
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

function createXaiInner({ getAccessToken, resolveAttachments }) {
  const official = xaiProvider()
  const models = XAI_MODELS.map((model) => ({ ...model, provider: XAI_PROVIDER, baseUrl: official.baseUrl }))
  const provider = createProvider({
    id: XAI_PROVIDER,
    name: 'SuperGrok',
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
    provider: XAI_PROVIDER,
    displayName: 'SuperGrok',
    streamIdleTimeoutMs: 3e5,
    retryPolicy: resolveRetryPolicy(undefined, 'supergrok retryPolicy'),
    configuredMaxTokens: new Map(),
    modelErrors: new Map(),
    ...REQUEST_IMAGE_BUDGETS,
    piProvider: provider,
  }
  assertImageBudget(profile, 'supergrok')
  return new PiAiAdapter({
    profiles: () => new Map([[XAI_PROVIDER, profile]]),
    auth: INERT_AUTH,
    resolveApiKey: async () => {
      const token = await getAccessToken()
      if (!token) throw new LlmError('SuperGrok is not signed in with xAI', 'MISSING_CREDENTIAL')
      return token
    },
    ...(resolveAttachments === undefined ? {} : { resolveAttachments }),
  })
}

export class XaiSubscriptionAdapter extends LlmAdapter {
  constructor(options = {}) {
    super()
    this.logger = options.logger
    this.inner = options.inner ?? createXaiInner(options)
  }

  /** Convert the SDK-facing model id into the xAI request model and effort. */
  requestForModel(model, reasoningEffort) {
    const parsed = parseSdkModelId(model)
    if (!XAI_MODEL_IDS.has(parsed.id)) {
      throw new LlmError(`SuperGrok cannot serve model "${model}"`, 'UNKNOWN_MODEL')
    }
    const param = parsed.params.find((entry) => entry.id === 'reasoning_effort' || entry.id === 'thought_level')
    const effective = reasoningEffort ?? param?.value
    return {
      model: parsed.id,
      ...(effective === undefined ? {} : { reasoningEffort: effective }),
    }
  }

  async *stream(options) {
    const mapped = this.requestForModel(options.model, options.reasoningEffort)
    const next = { ...options, provider: XAI_PROVIDER, model: mapped.model }
    if (mapped.reasoningEffort !== undefined) next.reasoningEffort = mapped.reasoningEffort
    yield* this.inner.stream(next)
  }
}
