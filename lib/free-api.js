/**
 * Free API providers: standard OpenAI-compatible endpoints authenticated with
 * an API key. Keys live in DSH credentials, never in the settings file; model
 * catalogs come from each provider's `/models` endpoint and are filtered to
 * the zero-cost entries where the provider reports pricing.
 */
import { randomUUID } from 'node:crypto'
import { credentialRef } from '@deepseek-ai/dsh-credentials'
import { assertImageBudget } from './image-budget.js'
import { resolveRetryPolicy } from '@deepseek-ai/dsh-llm'
import { PiAiAdapter } from '@deepseek-ai/dsh-llm-pi-ai'
import { createProvider } from '@earendil-works/pi-ai'
import { openAICompletionsApi } from '@earendil-works/pi-ai/api/openai-completions.lazy'
import { anthropicMessagesApi } from '@earendil-works/pi-ai/api/anthropic-messages.lazy'
import { providerSettings } from './settings.js'
import { addRefresher, controllers, runtime, setRuntime } from './state.js'

export const name = 'subscriptions-lite-free-api'
export const inject = ['credentials', 'llm', 'settings']

const NO_COST = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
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

/**
 * Profile handed to PiAiAdapter. The guard runs before the return so a missing
 * budget field fails at registration instead of after a screenshot.
 *
 * @param {{ id: string, name: string }} provider Free-API provider row.
 * @param {object} piProvider pi-ai provider already built for that row.
 * @param {object} [budgets] Budget fields. Tests pass a broken set to prove the guard runs.
 */
export function assembleFreeProfile(provider, piProvider, budgets = REQUEST_IMAGE_BUDGETS) {
  const profile = {
    provider: provider.id,
    displayName: provider.name,
    streamIdleTimeoutMs: 3e5,
    retryPolicy: resolveRetryPolicy(undefined, `${name} ${provider.id}`),
    configuredMaxTokens: new Map(),
    modelErrors: new Map(),
    ...budgets,
    piProvider,
  }
  assertImageBudget(profile, `free-api ${provider.id}`)
  return profile
}

const INERT_AUTH = {
  credentials: {
    async read() {},
    async list() { return [] },
    async modify() { throw new Error('free-api: no pi-ai credential lifecycle') },
    async delete() {},
  },
  authContext: {
    async env() {},
    async fileExists() { return false },
  },
}

// Identify this plugin. Do not send another product's site or title; models
// limited to an approved client may return 403.
const OPENROUTER_HEADERS = {
  'HTTP-Referer': 'https://github.com/CyrusAurora/dsh-subscriptions-lite',
  'X-Title': 'dsh-subscriptions-lite',
}
export const PROVIDERS = [
  {
    id: 'agnes-free',
    name: 'Agnes',
    baseUrl: 'https://api.agnes-ai.cn/v1',
    baseUrls: ['https://api.agnes-ai.cn/v1', 'https://apihub.agnes-ai.com/v1'],
    keyRef: 'AGNES_API_KEY',
    thinking: { off: 'none', minimal: 'minimal', low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh', max: 'max' },
    contextWindow: 512000,
    fallback: [{ id: 'agnes-3.0-flash', name: 'Agnes 3.0 Flash', contextWindow: 512000 }],
    free: (model) => !/image|video/i.test(String(model.id)),
  },
  {
    id: 'openrouter-free',
    name: 'OpenRouter',
    baseUrl: 'https://openrouter.ai/api/v1',
    keyRef: 'OPENROUTER_API_KEY',
    headers: OPENROUTER_HEADERS,
    free: (model) => {
      const id = String(model.id).toLowerCase()
      if (id.includes('content-safety') || id.includes('llama-guard') || id.includes('prompt-guard')) return false
      if (id.startsWith('google/lyria') || id.startsWith('openrouter/auto') || id.startsWith('openrouter/bodybuilder')) return false
      if (id.startsWith('openrouter/fusion') || id.startsWith('openrouter/pareto')) return false
      if (id === 'openrouter/free') return true
      const pricing = model?.pricing ?? {}
      const zeroPriced = Number(pricing.prompt) === 0 && Number(pricing.completion) === 0
      return id.endsWith(':free') || zeroPriced
    },
  },
]

export const KEY_STORE_TYPE = 'api-keys'

function cleanLabel(label) {
  return typeof label === 'string' ? label.trim().slice(0, 80) : undefined
}

function cleanStore(accounts, activeId) {
  const out = []
  const seen = new Set()
  for (const account of Array.isArray(accounts) ? accounts : []) {
    if (typeof account?.id !== 'string' || typeof account?.apiKey !== 'string') continue
    const apiKey = account.apiKey.trim()
    if (apiKey === '' || seen.has(account.id)) continue
    seen.add(account.id)
    const label = cleanLabel(account.label)
    out.push({ id: account.id, apiKey, ...(label ? { label } : {}) })
  }
  const active = out.some((account) => account.id === activeId) ? activeId : out[0]?.id
  return { accounts: out, ...(active ? { activeId: active } : {}) }
}

/** Read the old single-key value or the multi-key JSON stored in the same credential ref. */
export function parseKeyStore(raw) {
  if (typeof raw !== 'string') return cleanStore([], undefined)
  const text = raw.trim()
  if (text === '') return cleanStore([], undefined)
  if (text.startsWith('{')) {
    try {
      const parsed = JSON.parse(text)
      if (parsed?.type === KEY_STORE_TYPE && Array.isArray(parsed.accounts)) return cleanStore(parsed.accounts, parsed.activeId)
    } catch {}
  }
  return cleanStore([{ id: 'primary', apiKey: text }], 'primary')
}

export function serializeKeyStore(store) {
  const clean = cleanStore(store.accounts, store.activeId)
  return JSON.stringify({ type: KEY_STORE_TYPE, ...clean })
}

export function keyMask(key) {
  return typeof key === 'string' && key.length > 4 ? '••••' + key.slice(-4) : '••••'
}

function safeLimits(model) {
  const contextWindow = Number(model.contextWindow) > 0 ? Number(model.contextWindow) : 128000
  let maxTokens = Number(model.maxTokens) > 0 ? Number(model.maxTokens) : 8192
  if (maxTokens >= contextWindow) maxTokens = Math.floor(contextWindow / 2)
  return { contextWindow, maxTokens }
}

function normalizeModel(model, provider = {}) {
  const contextWindow = Number(model.context_length ?? model.context_window ?? model.contextWindow) || provider.contextWindow || 128000
  const endpoints = Array.isArray(model.supported_endpoints) ? model.supported_endpoints : []
  const apiKind = endpoints.includes('/messages') && !endpoints.includes('/chat/completions')
    ? 'anthropic-messages'
    : 'openai-completions'
  const reasoning = Boolean(model.reasoning)
    || (Array.isArray(model.supported_parameters) && model.supported_parameters.includes('reasoning'))
  const supported = Array.isArray(model.reasoning?.supported_efforts) ? model.reasoning.supported_efforts : []
  const thinking = supported.length
    ? Object.fromEntries(supported.map((effort) => [effort, effort]))
    : (provider.thinking ?? {})
  const input = Array.isArray(model.architecture?.input_modalities)
    ? model.architecture.input_modalities.filter((m) => m === 'text' || m === 'image')
    : (provider.id === 'agnes-free' ? ['text', 'image'] : ['text'])
  const completion = Number(model.top_provider?.max_completion_tokens)
  const maxTokens = completion > 0
    ? completion
    : (provider.id === 'agnes-free' ? 65536 : Math.min(8192, Math.floor(contextWindow / 2)))
  return {
    id: String(model.id),
    name: String(model.name ?? model.id),
    contextWindow,
    maxTokens: Math.min(maxTokens, Math.floor(contextWindow / 2)),
    input,
    apiKind,
    reasoning: reasoning || Object.keys(thinking).length > 0,
    thinking,
    defaultEffort: model.reasoning?.default_effort,
  }
}

function toPiModel(model, provider) {
  const limits = safeLimits(model)
  return {
    id: model.id,
    name: model.name,
    api: model.apiKind ?? provider.apiKind ?? 'openai-completions',
    provider: provider.id,
    baseUrl: provider.baseUrl,
    input: model.input ?? ['text'],
    cost: NO_COST,
    contextWindow: limits.contextWindow,
    maxTokens: limits.maxTokens,
    reasoning: Boolean(model.reasoning),
    ...(model.thinking && Object.keys(model.thinking).length
      ? { thinkingLevelMap: model.thinking }
      : {}),
    compat: { supportsReasoningEffort: Boolean(model.thinking && Object.keys(model.thinking).length) },
  }
}


export async function fetchCatalog(provider, key, baseUrl = provider.baseUrl) {
  const response = await fetch(`${baseUrl}/models`, {
    headers: {
      ...(key ? { authorization: `Bearer ${key}` } : {}),
      ...(provider.headers ?? {}),
      accept: 'application/json',
    },
    signal: AbortSignal.timeout(20000),
  })
  const body = await response.json().catch(() => ({}))
  if (!response.ok) throw new Error(body?.error?.message ?? `HTTP ${response.status}`)
  const data = Array.isArray(body?.data) ? body.data : Array.isArray(body) ? body : []
  return data.filter((model) => model?.id && provider.free(model) !== false).map((model) => normalizeModel(model, provider))
}

export function apply(ctx) {
  const catalogs = new Map(PROVIDERS.map((provider) => [provider.id, []]))
  const keys = new Map()
  const adapters = new Map()
  const activeBases = new Map()

  const readStore = async (provider) => {
    const resolved = await ctx.credentials.resolve(credentialRef(provider.keyRef)).catch(() => undefined)
    return parseKeyStore(resolved?.value)
  }

  const writeStore = async (provider, store) => {
    if (store.accounts.length === 0) {
      await ctx.credentials.unset(credentialRef(provider.keyRef)).catch(() => {})
      return
    }
    await ctx.credentials.set(credentialRef(provider.keyRef), serializeKeyStore(store))
  }

  const keyFor = async (provider) => {
    const store = await readStore(provider)
    return store.accounts.find((account) => account.id === store.activeId)?.apiKey
  }

  const visibleModels = (provider) => {
    const settings = providerSettings(provider.id)
    if (!settings.enabled) return []
    const hidden = new Set(settings.hidden)
    return (catalogs.get(provider.id) ?? []).filter((model) => !hidden.has(model.id))
  }

  const buildProfile = (provider) => {
    const getModels = () => visibleModels(provider)
    const baseUrl = activeBases.get(provider.id) ?? provider.baseUrl
    const piProvider = {
      ...createProvider({
        id: provider.id,
        name: provider.name,
        baseUrl,
        ...(provider.headers ? { headers: provider.headers } : {}),
        auth: {
          apiKey: {
            name: `${provider.name} API key`,
            async resolve() {
              const key = await keyFor(provider)
              return key ? { auth: { apiKey: key }, source: provider.name } : undefined
            },
          },
        },
        models: getModels().map((model) => toPiModel(model, { ...provider, baseUrl })),
        api: { 'openai-completions': openAICompletionsApi(), 'anthropic-messages': anthropicMessagesApi() },
      }),
      getModels: () => getModels().map((model) => toPiModel(model, { ...provider, baseUrl })),
    }
    return assembleFreeProfile(provider, piProvider)
  }

  const refresh = async (provider) => {
    const key = await keyFor(provider)
    keys.set(provider.id, key)
    let models = catalogs.get(provider.id) ?? []
    let error = null
    if (key) {
      const bases = provider.baseUrls ?? [provider.baseUrl]
      let lastError = null
      let loaded = false
      for (const baseUrl of bases) {
        try {
          models = await fetchCatalog(provider, key, baseUrl)
          activeBases.set(provider.id, baseUrl)
          error = null
          loaded = true
          break
        } catch (reason) {
          lastError = reason
        }
      }
      if (!loaded) {
        error = lastError?.message ?? String(lastError)
        if (provider.fallback) models = provider.fallback
      }
    } else if (provider.id === 'openrouter-free') {
      // OpenRouter's catalog is public: show the free list before a key is set.
      try {
        models = await fetchCatalog(provider, undefined)
      } catch (reason) {
        error = reason?.message ?? String(reason)
      }
    } else {
      models = []
    }
    catalogs.set(provider.id, models)
    adapters.get(provider.id)?.invalidate?.()
    // Refreshing only syncs the upstream catalog into this plugin's list. What
    // reaches the picker is decided by saving settings, which republishes.
    setRuntime('free', {
      [provider.id]: {
        models: models.map((model) => model.id),
        configured: Boolean(key),
        error,
      },
    })
    return { models, configured: Boolean(key), error }
  }

  // The host keeps the model list it was handed at registration. Re-fetching a
  // catalog therefore has to re-register the adapter, or a model the user just
  // enabled never reaches the picker until DSH restarts.
  const registrations = new Map()
  const register = (provider, adapter) => {
    try {
      registrations.get(provider.id)?.()
    } catch {
      // Already released; registering again is what matters.
    }
    registrations.set(provider.id, ctx.llm.registerAdapter([provider.id], adapter))
  }
  for (const provider of PROVIDERS) {
    const adapter = new PiAiAdapter({
      profiles: () => new Map([[provider.id, buildProfile(provider)]]),
      auth: INERT_AUTH,
      resolveApiKey: async () => keys.get(provider.id) ?? (await keyFor(provider)) ?? '',
      resolveAttachments: () => ctx.get('attachments'),
    })
    adapters.set(provider.id, adapter)
    register(provider, adapter)
    ctx.effect(() => () => {
      try {
        registrations.get(provider.id)?.()
      } catch {
        // Nothing left to release.
      }
      registrations.delete(provider.id)
    })
  }

  const state = async () => {
    const rows = []
    for (const provider of PROVIDERS) {
      const store = await readStore(provider)
      const active = store.accounts.find((account) => account.id === store.activeId)
      const accounts = store.accounts.map((account, index) => ({
        id: account.id,
        label: account.label ?? `Key ${index + 1}`,
        masked: keyMask(account.apiKey),
        active: account.id === store.activeId,
      }))
      rows.push({
        id: provider.id,
        name: provider.name,
        configured: accounts.length > 0,
        masked: active ? keyMask(active.apiKey) : null,
        accounts,
        models: (catalogs.get(provider.id) ?? []).map((model) => model.id),
        error: runtime.free?.[provider.id]?.error ?? null,
      })
    }
    return rows
  }

  const controller = {
    state,
    refresh: async (providerId) => {
      const provider = PROVIDERS.find((entry) => entry.id === providerId)
      if (!provider) throw new Error(`unknown free provider: ${providerId}`)
      return refresh(provider)
    },
    refreshAll: async () => {
      const rows = await Promise.all(PROVIDERS.map((provider) => refresh(provider)))
      return rows
    },
    // Re-publish the current catalog after a visibility change: hiding or
    // showing a model edits settings only, and the host keeps the list it was
    // handed at registration.
    republish: () => {
      for (const provider of PROVIDERS) {
        const adapter = adapters.get(provider.id)
        if (!adapter) continue
        adapter.invalidate?.()
        register(provider, adapter, visibleModels(provider).map((model) => model.id))
      }
    },
    addAccount: async (providerId, { key, label } = {}) => {
      const provider = PROVIDERS.find((entry) => entry.id === providerId)
      if (!provider) throw new Error(`unknown free provider: ${providerId}`)
      if (typeof key !== 'string' || key.trim() === '') throw new Error('API key must not be empty')
      const apiKey = key.trim()
      const store = await readStore(provider)
      let account = store.accounts.find((entry) => entry.apiKey === apiKey)
      if (account) {
        const nextLabel = cleanLabel(label)
        if (nextLabel) account.label = nextLabel
      } else {
        account = { id: randomUUID(), apiKey, ...(cleanLabel(label) ? { label: cleanLabel(label) } : {}) }
        store.accounts.push(account)
      }
      store.activeId = account.id
      await writeStore(provider, store)
      keys.set(provider.id, apiKey)
      return refresh(provider)
    },
    selectAccount: async (providerId, id) => {
      const provider = PROVIDERS.find((entry) => entry.id === providerId)
      if (!provider) throw new Error(`unknown free provider: ${providerId}`)
      const store = await readStore(provider)
      if (!store.accounts.some((account) => account.id === id)) throw new Error('unknown API-key account')
      store.activeId = id
      await writeStore(provider, store)
      return refresh(provider)
    },
    removeAccount: async (providerId, id) => {
      const provider = PROVIDERS.find((entry) => entry.id === providerId)
      if (!provider) throw new Error(`unknown free provider: ${providerId}`)
      const store = await readStore(provider)
      const next = store.accounts.filter((account) => account.id !== id)
      if (next.length === store.accounts.length) throw new Error('unknown API-key account')
      store.accounts = next
      if (store.activeId === id) store.activeId = next[0]?.id
      await writeStore(provider, store)
      if (next.length === 0) keys.delete(provider.id)
      return refresh(provider)
    },
  }
  controllers.freeApi = controller
  ctx.effect(() => () => { if (controllers.freeApi === controller) delete controllers.freeApi })

  for (const provider of PROVIDERS) {
    addRefresher(provider.id, async () => { await refresh(provider); return visibleModels(provider).map((model) => model.id) })
  }
  void controller.refreshAll().catch((error) => ctx.logger?.warn?.(`free-api: refresh failed: ${error?.message ?? error}`))
}
