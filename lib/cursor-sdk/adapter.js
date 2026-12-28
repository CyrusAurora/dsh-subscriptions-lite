/**
 * Cursor / Grok Build local agent backed by the official @cursor/sdk.
 *
 * The SDK owns the model conversation and its local loop; DSH owns the tools,
 * approvals, sandbox and session history. DSH tool schemas become SDK
 * customTools. When the SDK invokes one, this adapter parks the callback and
 * returns a normal DSH tool-call block. The next DSH step delivers the real
 * tool result back into that same waiting SDK run.
 */
import { randomUUID } from 'node:crypto'
import { existsSync, mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import * as officialSdk from '@cursor/sdk'
import { LlmAdapter, LlmError, ToolCallId } from '@deepseek-ai/dsh-llm'
import {
  DEFAULT_MAX_TOKENS,
  contextWindowForParams,
  flattenSdkModels,
  parseSdkModelId,
  sdkModelsFromAvailableModels,
  selectionForModelId,
} from './models.js'
import { EXCHANGE_URL, postQuotaJson } from './quota.js'
import {
  buildSdkPrompt,
  collectToolOutcomes,
  readSdkImages,
  toDshTokenUsage,
  toolResultForSdk,
} from './transcript.js'

const DEFAULT_SETTLE_MS = 60
const DEFAULT_MODELS_CACHE_MS = 5 * 60 * 1000
const DEFAULT_TURN_IDLE_MS = 2 * 60 * 60 * 1000
export const AVAILABLE_MODELS_URL = 'https://api2.cursor.sh/aiserver.v1.AiService/AvailableModels'

/**
 * Read the account-local model catalog used by the SDK's own local runs.
 * Cursor.models.list is the Cloud Agents catalogue and rejects accounts that
 * do not have Cloud Agent access (including former Grok accounts).
 */
export async function listLocalSdkModels(apiKey, { signal, fetchImpl = postQuotaJson } = {}) {
  const exchange = await fetchImpl(EXCHANGE_URL, {
    method: 'POST',
    headers: { authorization: `Bearer ${apiKey}`, accept: 'application/json', 'content-type': 'application/json' },
    body: '{}',
    signal,
  })
  const accessToken = exchange?.accessToken
  if (typeof accessToken !== 'string' || accessToken === '') throw new Error('API-key exchange returned no access token')
  const response = await fetchImpl(AVAILABLE_MODELS_URL, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${accessToken}`,
      accept: 'application/json',
      'content-type': 'application/json',
      'connect-protocol-version': '1',
      'x-cursor-client-type': 'cli',
    },
    body: JSON.stringify({ useModelParameters: true, doNotUseMarkdown: true }),
    signal,
  })
  return sdkModelsFromAvailableModels(response)
}

class TurnQueue {
  #items = []
  #waiters = []
  #closed = false

  push(item) {
    if (this.#closed) return
    const waiter = this.#waiters.shift()
    if (waiter !== undefined) waiter(item)
    else this.#items.push(item)
  }

  next() {
    if (this.#items.length > 0) return Promise.resolve(this.#items.shift())
    if (this.#closed) return Promise.resolve(undefined)
    return new Promise((resolve) => { this.#waiters.push(resolve) })
  }

  close() {
    this.#closed = true
    while (this.#waiters.length > 0) this.#waiters.shift()(undefined)
  }
}

class StreamSegment {
  constructor() {
    this.nextIndex = 0
    this.open = undefined
    this.usage = undefined
  }

  append(kind, text) {
    const chunks = []
    if (typeof text !== 'string' || text.length === 0) return chunks
    if (this.open !== undefined && this.open.blockType !== kind) chunks.push(...this.close())
    if (this.open === undefined) {
      const index = this.nextIndex++
      this.open = { blockType: kind, index, parts: [] }
      chunks.push({ type: 'block-start', index, blockType: kind })
    }
    this.open.parts.push(text)
    chunks.push({
      type: kind === 'text' ? 'text-delta' : 'reasoning-delta',
      index: this.open.index,
      text,
    })
    return chunks
  }

  close() {
    if (this.open === undefined) return []
    const open = this.open
    this.open = undefined
    const text = open.parts.join('')
    return [
      {
        type: 'block-end',
        index: open.index,
        block: open.blockType === 'text'
          ? { type: 'text', text }
          : { type: 'reasoning', text },
      },
    ]
  }
}

function sumUsage(left, right) {
  if (right === undefined) return left
  if (left === undefined) return { ...right }
  return {
    ...left,
    inputTokens: (left.inputTokens ?? 0) + (right.inputTokens ?? 0),
    outputTokens: (left.outputTokens ?? 0) + (right.outputTokens ?? 0),
    ...((left.totalTokens !== undefined || right.totalTokens !== undefined)
      ? { totalTokens: (left.totalTokens ?? 0) + (right.totalTokens ?? 0) } : {}),
    ...((left.cacheReadTokens !== undefined || right.cacheReadTokens !== undefined)
      ? { cacheReadTokens: (left.cacheReadTokens ?? 0) + (right.cacheReadTokens ?? 0) } : {}),
    ...((left.cacheWriteTokens !== undefined || right.cacheWriteTokens !== undefined)
      ? { cacheWriteTokens: (left.cacheWriteTokens ?? 0) + (right.cacheWriteTokens ?? 0) } : {}),
    ...((left.reasoningTokens !== undefined || right.reasoningTokens !== undefined)
      ? { reasoningTokens: (left.reasoningTokens ?? 0) + (right.reasoningTokens ?? 0) } : {}),
  }
}

function errorText(error) {
  if (error instanceof Error) return error.message || error.name
  if (error && typeof error === 'object' && typeof error.message === 'string') return error.message
  return String(error ?? 'unknown SDK error')
}

function failureFromError(error) {
  if (error?.failure && typeof error.failure.message === 'string' && typeof error.failure.code === 'string') {
    return { ...error.failure }
  }
  if (error?.name === 'LlmError' && typeof error.code === 'string' && error.code.length > 0) {
    const failure = { code: error.code, message: errorText(error).slice(0, 1000) }
    if (Number.isInteger(error.status)) failure.status = error.status
    return failure
  }
  return { code: classifySdkError(error), message: errorText(error).slice(0, 1000) }
}

export function classifySdkError(error) {
  const message = errorText(error)
  const status = error?.status ?? error?.statusCode
  const name = error?.name ?? ''
  if (name === 'AbortError' || error?.code === 'ABORT_ERR') return 'ABORTED'
  if (status === 401 || status === 403 || name === 'AuthenticationError' || /invalid.{0,20}(api key|credential|token)|unauthori[sz]ed/i.test(message)) return 'AUTH'
  if (status === 429 || name === 'RateLimitError' || /rate.?limit|too many requests/i.test(message)) return 'RATE_LIMIT'
  if (/quota|usage limit|credit.*(?:exhaust|deplete)|out of (?:credits|usage)/i.test(message)) return 'QUOTA'
  if (/context (window|length)|too long for (?:this|the) model/i.test(message)) return 'CONTEXT_WINDOW_EXCEEDED'
  if (name === 'TimeoutError' || status === 408 || /timed? out|timeout/i.test(message)) return 'TIMEOUT'
  if (status === 400 || /invalid (?:argument|request)|validation error/i.test(message)) return 'INVALID_REQUEST'
  if (typeof status === 'number' && status >= 500) return 'SERVER'
  if (/network|socket|connection|fetch failed|ECONN/i.test(message)) return 'TRANSPORT'
  return 'UNKNOWN'
}

function workspacePath(candidate) {
  if (typeof candidate !== 'string' || !isAbsolute(candidate)) return undefined
  try {
    if (!existsSync(candidate) || !statSync(candidate).isDirectory()) return undefined
  } catch { return undefined }
  return candidate
}

export class SdkCursorAdapter extends LlmAdapter {
  #modelsCache = { at: 0, models: undefined }
  #modelsGeneration = 0
  #turns = new Map()

  constructor(options = {}) {
    super()
    this.sdk = options.sdk ?? officialSdk
    this.auth = options.auth
    this.resolveAttachments = options.resolveAttachments
    this.resolveWorkspace = options.resolveWorkspace
    this.logger = options.logger
    this.now = options.now ?? Date.now
    this.settleMs = options.settleMs ?? DEFAULT_SETTLE_MS
    this.modelsCacheTtlMs = options.modelsCacheTtlMs ?? DEFAULT_MODELS_CACHE_MS
    this.fetchModelList = options.fetchModelList ?? listLocalSdkModels
    this.turnIdleMs = options.turnIdleMs ?? DEFAULT_TURN_IDLE_MS
    this.createTempDir = options.createTempDir ?? (() => mkdtempSync(join(tmpdir(), 'dsh-cursor-sdk-')))
    this.removeTempDir = options.removeTempDir ?? ((dir) => rmSync(dir, { recursive: true, force: true }))
  }

  providerInfo(provider) {
    return { id: provider, name: 'Grok Build (Cursor)' }
  }

  async #apiKey(signal) {
    return this.auth.apiKey({ signal })
  }

  async #discover(force = false, signal) {
    const now = this.now()
    if (!force && this.#modelsCache.models !== undefined && now - this.#modelsCache.at < this.modelsCacheTtlMs) {
      return this.#modelsCache.models
    }
    const generation = this.#modelsGeneration
    const apiKey = await this.#apiKey(signal)
    const raw = await this.fetchModelList(apiKey, { signal })
    const models = flattenSdkModels(raw)
    if (generation === this.#modelsGeneration) this.#modelsCache = { at: now, models }
    return models
  }

  /** Forget the account-specific catalog (call on sign-in identity changes). */
  invalidateModels() {
    this.#modelsGeneration += 1
    this.#modelsCache = { at: 0, models: undefined }
  }

  async listModels(provider) {
    try {
      const models = await this.#discover(false)
      return models.map((model) => ({
        provider,
        id: model.id,
        name: model.name,
        inputModalities: ['text', 'image'],
        ...(model.locked === true ? { locked: true } : {}),
      }))
    } catch (error) {
      this.logger?.debug?.(`cursor-sdk: model discovery skipped: ${errorText(error)}`)
      return []
    }
  }

  async listModelsForRpc({ force = false, signal } = {}) {
    signal?.throwIfAborted?.()
    const models = await this.#discover(force, signal)
    signal?.throwIfAborted?.()
    return models.map((model) => ({ id: model.id, name: model.name, ...(model.locked === true ? { locked: true } : {}) }))
  }

  async resolveModel(provider, model) {
    let known
    try { known = (await this.#discover(false)).find((entry) => entry.id === model) } catch {}
    const parsed = parseSdkModelId(model)
    return {
      provider,
      id: model,
      name: known?.name ?? model,
      inputModalities: ['text', 'image'],
      context: { contextWindow: known?.contextWindow ?? contextWindowForParams(parsed.params) },
      defaultMaxTokens: DEFAULT_MAX_TOKENS,
    }
  }

  #workspaceFor(key) {
    let workspace
    try { workspace = this.resolveWorkspace?.(key) } catch {}
    return workspacePath(workspace) ?? workspacePath(process.cwd()) ?? tmpdir()
  }

  #clearSettleTimer(turn) {
    if (turn.settleTimer !== undefined) {
      clearTimeout(turn.settleTimer)
      turn.settleTimer = undefined
    }
  }

  #clearIdleTimer(turn) {
    if (turn.idleTimer !== undefined) {
      clearTimeout(turn.idleTimer)
      turn.idleTimer = undefined
    }
  }

  #scheduleIdle(turn) {
    this.#clearIdleTimer(turn)
    if (!(this.turnIdleMs > 0)) return
    turn.idleTimer = setTimeout(() => {
      turn.idleTimer = undefined
      this.#disposeTurn(turn, { cancel: true, reason: 'DSH did not deliver tool results in time' })
    }, this.turnIdleMs)
    turn.idleTimer.unref?.()
  }

  #disposeTurn(turn, { cancel = true, reason = 'Cursor SDK turn closed' } = {}) {
    if (turn.cleaned === true) return
    turn.cleaned = true
    try { turn.abortCleanup?.() } catch {}
    turn.abortCleanup = undefined
    this.#clearSettleTimer(turn)
    this.#clearIdleTimer(turn)
    if (turn.key !== undefined && this.#turns.get(turn.key) === turn) this.#turns.delete(turn.key)
    for (const entry of turn.pending.values()) {
      try { entry.cleanup?.() } catch {}
      try { entry.reject(new Error(reason)) } catch {}
    }
    turn.pending.clear()
    turn.pendingOrder.length = 0
    if (cancel && turn.finished !== true) {
      try { turn.controller?.abort(new Error(reason)) } catch {}
      try { void Promise.resolve(turn.run?.cancel?.()).catch(() => {}) } catch {}
    }
    try { turn.agent?.close?.() } catch {}
    try { turn.queue.close() } catch {}
    if (turn.tempDir !== undefined) {
      try { this.removeTempDir(turn.tempDir) } catch {}
    }
  }

  async dispose() {
    for (const turn of [...this.#turns.values()]) {
      this.#disposeTurn(turn, { cancel: true, reason: 'Cursor SDK plugin disposed' })
    }
  }

  #park(turn, name, args, context) {
    if (turn.cleaned === true) {
      return Promise.reject(new Error('DSH turn is no longer active'))
    }
    let id = context?.toolCallId !== undefined ? String(context.toolCallId) : randomUUID()
    if (turn.pending.has(id)) id = randomUUID()
    let resolve
    let reject
    const promise = new Promise((res, rej) => { resolve = res; reject = rej })
    let argsJson
    try { argsJson = JSON.stringify(args ?? {}) } catch { argsJson = '{}' }
    const entry = { id, name, argsJson, resolve, reject, emitted: false }
    turn.pending.set(id, entry)
    turn.pendingOrder.push(id)
    turn.queue.push({ type: 'tool-call' })
    if (turn.settleTimer === undefined) {
      turn.settleTimer = setTimeout(() => {
        turn.settleTimer = undefined
        turn.queue.push({ type: 'tool-ready' })
      }, Math.max(0, this.settleMs))
      turn.settleTimer.unref?.()
    }
    const onAbort = () => {
      if (turn.pending.get(id) !== entry) return
      turn.pending.delete(id)
      try { reject(context.signal.reason ?? new Error('DSH tool call aborted')) } catch {}
    }
    if (context?.signal !== undefined) {
      if (context.signal.aborted) onAbort()
      else {
        context.signal.addEventListener('abort', onAbort, { once: true })
        entry.cleanup = () => context.signal.removeEventListener('abort', onAbort)
      }
    }
    return promise
  }

  async #createTurn(options, { key, auxiliary }) {
    const tools = auxiliary ? [] : (options.tools ?? [])
    const tempDir = this.createTempDir()
    const queue = new TurnQueue()
    const controller = new AbortController()
    const onEarlyAbort = () => { controller.abort(options.signal?.reason ?? new Error('Cursor SDK request aborted')) }
    if (options.signal !== undefined) {
      if (options.signal.aborted) onEarlyAbort()
      else options.signal.addEventListener('abort', onEarlyAbort, { once: true })
    }
    const turn = {
      key, auxiliary, queue, controller, tempDir, agent: undefined, run: undefined,
      pending: new Map(), pendingOrder: [], awaiting: false, cleaned: false, finished: false,
      settleTimer: undefined, idleTimer: undefined, abortCleanup: undefined, pendingUsage: undefined, usageYielded: false,
    }
    try {
      const apiKey = await this.#apiKey(options.signal)
      const selection = (await this.#discover(false).catch(() => undefined))?.find((entry) => entry.id === options.model)?.selection
        ?? selectionForModelId(options.model)
      const images = auxiliary ? [] : await readSdkImages(options, this.resolveAttachments?.())
      const customTools = {}
      for (const tool of tools) {
        if (typeof tool?.name !== 'string' || tool.name.length === 0) continue
        customTools[tool.name] = {
          description: typeof tool.description === 'string' ? tool.description : '',
          inputSchema: tool.parameters && typeof tool.parameters === 'object'
            ? tool.parameters : { type: 'object', properties: {} },
          execute: (args, context) => this.#park(turn, tool.name, args, context),
        }
      }
      const store = new this.sdk.JsonlLocalAgentStore(tempDir)
      const prompt = buildSdkPrompt({
        messages: options.messages ?? [],
        system: options.system,
        auxiliary,
      })
      const agent = await this.sdk.Agent.create({
        apiKey,
        model: selection,
        tools: tools.length > 0 ? ['mcp'] : [],
        local: {
          cwd: this.#workspaceFor(key),
          store,
          settingSources: [],
          // DSH owns retries and attempt accounting; one adapter call is one attempt.
          enableAgentRetries: false,
          ...(tools.length > 0 ? { customTools } : {}),
        },
        name: `DSH ${key ?? 'request'}`,
      })
      turn.agent = agent
      turn.run = await agent.send(
        images.length > 0 ? { text: prompt, images } : prompt,
        {
          signal: controller.signal,
          onDelta: ({ update }) => { queue.push({ type: 'delta', update }) },
        },
      )
      void Promise.resolve(turn.run.wait()).then(
        (result) => { queue.push({ type: 'end', result }) },
        (error) => { queue.push({ type: 'error', error }) },
      )
      return turn
    } catch (error) {
      try { turn.agent?.close?.() } catch {}
      try { controller.abort(error) } catch {}
      queue.close()
      try { this.removeTempDir(tempDir) } catch {}
      throw error
    } finally {
      options.signal?.removeEventListener('abort', onEarlyAbort)
    }
  }

  async #acceptToolResults(turn, options) {
    if (!turn.awaiting) return false
    // A model step can invoke several custom tools with slightly different
    // arrival times. Only the calls handed to DSH so far have results in this
    // request; a late callback stays pending and is handed off on the next
    // segment instead of being lost or waiting forever for an unrelated result.
    const emittedIds = turn.pendingOrder.filter((id) => turn.pending.get(id)?.emitted === true)
    if (emittedIds.length === 0) return false
    const outcomes = collectToolOutcomes(options.messages)
    const byId = new Map()
    for (const outcome of outcomes) {
      if (outcome.toolCallId !== undefined) byId.set(String(outcome.toolCallId), outcome)
    }
    for (const id of emittedIds) {
      if (!byId.has(id)) return false
    }
    this.#clearIdleTimer(turn)
    const emitted = new Set(emittedIds)
    turn.pendingOrder = turn.pendingOrder.filter((id) => !emitted.has(id))
    const entries = emittedIds.map((id) => [id, turn.pending.get(id)])
    for (const [id] of entries) turn.pending.delete(id)
    if (turn.pending.size === 0) this.#clearSettleTimer(turn)
    turn.awaiting = false
    for (const [id, entry] of entries) {
      if (entry === undefined) continue
      try { entry.cleanup?.() } catch {}
      try {
        const result = await toolResultForSdk(byId.get(id), this.resolveAttachments?.(), options.signal)
        entry.resolve(result)
      } catch (error) {
        entry.reject(error)
      }
    }
    return true
  }

  async *#pump(turn, options) {
    const segment = new StreamSegment()
    let handedOff = false
    const signal = options.signal
    if (turn.abortCleanup !== undefined) {
      try { turn.abortCleanup() } catch {}
      turn.abortCleanup = undefined
    }
    const onAbort = () => {
      try { turn.controller.abort(signal?.reason ?? new Error('aborted')) } catch {}
      try { void Promise.resolve(turn.run?.cancel?.()).catch(() => {}) } catch {}
      turn.queue.push({ type: 'aborted', reason: signal?.reason })
      // No stream is consuming events between a tool handoff and DSH's next
      // request. Cancel the waiting SDK run right away instead of leaving it
      // and its temporary store alive until the idle timer.
      if (turn.awaiting === true) {
        this.#disposeTurn(turn, { cancel: true, reason: 'Cursor SDK request aborted while waiting for DSH tool results' })
      }
    }
    if (signal !== undefined) {
      if (signal.aborted) onAbort()
      else {
        signal.addEventListener('abort', onAbort, { once: true })
        turn.abortCleanup = () => signal.removeEventListener('abort', onAbort)
      }
    }
    try {
      while (true) {
        const event = await turn.queue.next()
        if (event === undefined) {
          if (turn.cleaned !== true) {
            yield* segment.close()
            yield { type: 'finish', reason: { kind: 'aborted', failure: { code: 'ABORTED', message: 'Cursor SDK stream closed' } } }
          }
          return
        }
        if (event.type === 'delta') {
          const update = event.update
          if (update?.type === 'text-delta') yield* segment.append('text', update.text)
          else if (update?.type === 'thinking-delta') yield* segment.append('reasoning', update.text)
          else if (update?.type === 'model-call-completed') {
            const usage = toDshTokenUsage(update.usage)
            if (usage !== undefined) segment.usage = sumUsage(segment.usage, usage)
          }
          continue
        }
        if (event.type === 'tool-call') continue
        if (event.type === 'tool-ready') {
          if (turn.pending.size === 0) continue
          yield* segment.close()
          if (segment.usage !== undefined) {
            yield { type: 'usage', usage: segment.usage }
            turn.usageYielded = true
          }
          for (const id of turn.pendingOrder) {
            const entry = turn.pending.get(id)
            if (entry === undefined || entry.emitted === true) continue
            entry.emitted = true
            const index = segment.nextIndex++
            const block = {
              type: 'tool-call',
              id: ToolCallId(entry.id),
              name: entry.name,
              arguments: entry.argsJson,
            }
            yield { type: 'block-start', index, blockType: 'tool-call' }
            yield { type: 'block-end', index, block }
          }
          turn.awaiting = true
          handedOff = true
          this.#scheduleIdle(turn)
          yield { type: 'finish', reason: { kind: 'tool-calls' } }
          return
        }
        if (event.type === 'aborted') {
          yield* segment.close()
          yield { type: 'finish', reason: { kind: 'aborted', failure: { code: 'ABORTED', message: 'Cursor SDK request aborted' } } }
          this.#disposeTurn(turn, { cancel: true })
          return
        }
        if (event.type === 'error') {
          yield* segment.close()
          if (segment.usage !== undefined) {
            yield { type: 'usage', usage: segment.usage }
            turn.usageYielded = true
          }
          const failure = failureFromError(event.error)
          yield { type: 'finish', reason: { kind: failure.code === 'ABORTED' ? 'aborted' : 'error', failure } }
          this.#disposeTurn(turn, { cancel: false })
          return
        }
        if (event.type === 'end') {
          turn.finished = true
          if (segment.nextIndex === 0 && typeof event.result?.result === 'string' && event.result.result.length > 0) {
            yield* segment.append('text', event.result.result)
          }
          yield* segment.close()
          if (segment.usage !== undefined) {
            yield { type: 'usage', usage: segment.usage }
            turn.usageYielded = true
          } else if (turn.usageYielded !== true && event.result?.usage !== undefined) {
            const usage = toDshTokenUsage(event.result.usage)
            if (usage !== undefined) {
              yield { type: 'usage', usage }
              turn.usageYielded = true
            }
          }
          if (event.result?.status === 'cancelled') {
            yield { type: 'finish', reason: { kind: 'aborted', failure: { code: 'ABORTED', message: 'Cursor SDK run cancelled' } } }
          } else if (event.result?.status === 'error') {
            const failure = failureFromError(event.result.error)
            yield { type: 'finish', reason: { kind: failure.code === 'ABORTED' ? 'aborted' : 'error', failure } }
          } else if (segment.nextIndex === 0) {
            yield { type: 'finish', reason: { kind: 'error', failure: {
              code: 'EMPTY_RESPONSE',
              message: 'Cursor SDK returned an empty response',
            } } }
          } else {
            yield { type: 'finish', reason: { kind: 'stop' } }
          }
          this.#disposeTurn(turn, { cancel: false })
          return
        }
      }
    } finally {
      if (!handedOff) {
        try { turn.abortCleanup?.() } catch {}
        turn.abortCleanup = undefined
      }
      if (!handedOff && turn.cleaned !== true) {
        this.#disposeTurn(turn, { cancel: true, reason: 'Cursor SDK stream consumer closed' })
      }
    }
  }

  async *stream(options) {
    const auxiliary = typeof options.purpose === 'string' && options.purpose.length > 0
    const key = !auxiliary && options.sessionId !== undefined ? String(options.sessionId) : undefined
    let turn
    try {
      if (key !== undefined) {
        const prior = this.#turns.get(key)
        if (prior !== undefined) {
          if (prior.awaiting) {
            const resumed = await this.#acceptToolResults(prior, options)
            if (resumed) turn = prior
          }
          if (turn === undefined) this.#disposeTurn(prior, { cancel: true, reason: 'DSH started a different turn' })
        }
      }
      if (options.signal?.aborted) {
        yield { type: 'finish', reason: { kind: 'aborted', failure: { code: 'ABORTED', message: 'Cursor SDK request aborted before start' } } }
        return
      }
      if (turn === undefined) turn = await this.#createTurn(options, { key, auxiliary })
      if (key !== undefined) this.#turns.set(key, turn)
      if (options.signal?.aborted) {
        this.#disposeTurn(turn, { cancel: true, reason: 'Cursor SDK request aborted' })
        yield { type: 'finish', reason: { kind: 'aborted', failure: { code: 'ABORTED', message: 'Cursor SDK request aborted' } } }
        return
      }
      yield* this.#pump(turn, options)
    } catch (error) {
      if (turn !== undefined) this.#disposeTurn(turn, { cancel: true, reason: errorText(error) })
      if (options.signal?.aborted) {
        yield { type: 'finish', reason: { kind: 'aborted', failure: { code: 'ABORTED', message: 'Cursor SDK request aborted' } } }
      } else {
        const failure = failureFromError(error)
        yield { type: 'finish', reason: { kind: failure.code === 'ABORTED' ? 'aborted' : 'error', failure } }
      }
    }
  }
}

export { TurnQueue, StreamSegment }
