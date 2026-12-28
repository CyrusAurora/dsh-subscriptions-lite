/**
 * One Grok Build provider with per-account upstream routing.
 *
 * Cursor accounts keep using the official @cursor/sdk and its included usage.
 * A former Grok account matched to the saved xAI login is served by the
 * SuperGrok subscription through xai-adapter.js instead.
 */
import { LlmAdapter, LlmError } from '@deepseek-ai/dsh-llm'
import { parseSdkModelId } from './models.js'
import { XAI_MODEL_IDS, xaiFallbackModels } from './xai-adapter.js'

function supportsXai(models) {
  return models.filter((model) => XAI_MODEL_IDS.has(parseSdkModelId(model.id).id))
}

function supergrokModels(models) {
  const supported = supportsXai(models)
  return supported.length > 0 ? supported : xaiFallbackModels()
}

export class RoutedGrokAdapter extends LlmAdapter {
  #routes = new Map()

  constructor(options = {}) {
    super()
    this.auth = options.auth
    this.sdk = options.sdk
    this.xai = options.xai
    this.resolver = options.resolver
    this.logger = options.logger
  }

  providerInfo(provider) {
    return this.sdk?.providerInfo?.(provider) ?? { id: provider, name: 'Grok Build' }
  }

  async #decision({ force = false, signal } = {}) {
    const account = await this.auth.activeAccount?.()
    if (account === undefined) return { backend: 'cursor-sdk' }
    return this.resolver.resolve(account, { force, signal })
  }

  #failure(decision) {
    return new LlmError(decision.error || 'SuperGrok sign-in is unavailable', decision.code || 'AUTH')
  }

  async listModels(provider) {
    const decision = await this.#decision()
    if (decision.backend === 'error') return []
    const models = await this.sdk.listModels(provider)
    return decision.backend === 'supergrok' ? supergrokModels(models) : models
  }

  async listModelsForRpc(options = {}) {
    const decision = await this.#decision({ force: options.force === true, signal: options.signal })
    if (decision.backend === 'error') return []
    const models = await this.sdk.listModelsForRpc(options)
    return decision.backend === 'supergrok' ? supergrokModels(models) : models
  }

  async resolveModel(provider, model, signal) {
    const decision = await this.#decision({ signal })
    if (decision.backend === 'error') throw this.#failure(decision)
    if (decision.backend === 'supergrok' && !XAI_MODEL_IDS.has(parseSdkModelId(model).id)) {
      throw new LlmError(`SuperGrok cannot serve model "${model}"`, 'UNKNOWN_MODEL')
    }
    return this.sdk.resolveModel(provider, model, signal)
  }

  async *stream(options) {
    const auxiliary = typeof options.purpose === 'string' && options.purpose.length > 0
    const key = !auxiliary && options.sessionId !== undefined ? String(options.sessionId) : undefined
    let decision = key !== undefined ? this.#routes.get(key) : undefined
    if (decision === undefined) {
      decision = await this.#decision({ signal: options.signal })
      if (key !== undefined) this.#routes.set(key, decision)
    }
    if (decision.backend === 'error') {
      if (key !== undefined) this.#routes.delete(key)
      throw this.#failure(decision)
    }
    const backend = decision.backend === 'supergrok' ? this.xai : this.sdk
    let finished = false
    try {
      for await (const event of backend.stream(options)) {
        if (event?.type === 'finish') {
          finished = true
          if (key !== undefined && event.reason?.kind !== 'tool-calls') this.#routes.delete(key)
        }
        yield event
      }
    } finally {
      if (!finished && key !== undefined) this.#routes.delete(key)
    }
  }

  invalidateModels() { this.sdk?.invalidateModels?.() }
  async dispose() { await this.sdk?.dispose?.() }
}
