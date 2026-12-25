// Exercise the official-SDK Cursor adapter without talking to Cursor: the
// fake sdk plays the SDK Agent, its run event callbacks and its custom tools.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { register } from 'node:module'
import { existsSync } from 'node:fs'

register('./stub-loader.mjs', import.meta.url)

const { SdkCursorAdapter, classifySdkError, listLocalSdkModels, AVAILABLE_MODELS_URL } = await import('../lib/cursor-sdk/adapter.js')
const { flattenSdkModels, parseSdkModelId, sdkModelsFromAvailableModels, selectionForModelId, sdkModelId, tokenCount } = await import('../lib/cursor-sdk/models.js')
const { buildSdkPrompt, toDshTokenUsage } = await import('../lib/cursor-sdk/transcript.js')

const TOOL = {
  name: 'read',
  description: 'Read a workspace file',
  parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
}

const SDK_MODELS = [{
  id: 'grok-4.7',
  displayName: 'Grok 4.7',
  variants: [
    { params: [{ id: 'context', value: '256k' }, { id: 'reasoning_effort', value: 'xhigh' }, { id: 'fast', value: 'true' }], displayName: 'Grok 4.7' },
    { params: [{ id: 'context', value: '500k' }, { id: 'reasoning_effort', value: 'high' }, { id: 'fast', value: 'false' }], displayName: 'Grok 4.7' },
  ],
}]

const MODEL = 'grok-4.7[context=256k,reasoning_effort=xhigh,fast=true]'
const USER = { role: 'user', content: [{ type: 'text', text: 'hello' }] }
const SYSTEM = { role: 'system', content: [{ type: 'text', text: 'You are inside DSH.' }] }

function deferred() {
  let resolve, reject
  const promise = new Promise((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

function collect(source) {
  return (async () => { const events = []; for await (const event of source) events.push(event); return events })()
}

function fakeSdk(scripts) {
  let createdCount = 0
  let scriptIndex = 0
  const created = []
  class JsonlLocalAgentStore { constructor(root) { this.root = root } }
  const Agent = {
    async create(options) {
      const state = { options, closed: false, sent: [] }
      const agent = {
        agentId: 'agent-' + (++createdCount),
        async send(message, sendOptions) {
          state.sent.push({ message, sendOptions })
          const script = scripts[scriptIndex++]
          assert.equal(typeof script, 'function', 'test supplied a script for this agent')
          const controller = new AbortController()
          if (sendOptions?.signal) {
            if (sendOptions.signal.aborted) controller.abort(sendOptions.signal.reason)
            else sendOptions.signal.addEventListener('abort', () => controller.abort(sendOptions.signal.reason), { once: true })
          }
          const wait = deferred()
          let settled = false
          const run = {
            id: 'run-' + createdCount,
            agentId: agent.agentId,
            status: 'running',
            wait: () => wait.promise,
            cancel: async () => {
              if (settled) return
              settled = true
              controller.abort(new Error('run cancelled'))
              wait.resolve({ status: 'cancelled' })
            },
          }
          const emit = (update) => { if (!settled) sendOptions.onDelta?.({ update }) }
          const settle = (result) => {
            if (settled) return
            settled = true
            run.status = result.status
            wait.resolve(result)
          }
          void Promise.resolve().then(() => script({
            options, message, sendOptions, emit, settle, signal: controller.signal,
            call: (name, args, id) => options.local.customTools[name].execute(args, { toolCallId: id, signal: controller.signal }),
          })).catch((error) => { if (!settled) { settled = true; wait.reject(error) } })
          return run
        },
        close() { state.closed = true },
        async [Symbol.asyncDispose]() { state.closed = true },
      }
      const holder = { agent, state }
      created.push(holder)
      return agent
    },
  }
  const sdk = {
    Agent,
    JsonlLocalAgentStore,
    Cursor: { models: { list: async () => SDK_MODELS }, auth: {} },
  }
  return { sdk, created }
}

function adapterWith(sdk) {
  return new SdkCursorAdapter({
    sdk,
    auth: { async apiKey() { return 'test-api-key' } },
    resolveWorkspace: () => process.cwd(),
    fetchModelList: async () => SDK_MODELS,
    settleMs: 5,
    modelsCacheTtlMs: 1,
  })
}

function baseOptions(overrides = {}) {
  return {
    provider: 'cursor-subscription',
    model: MODEL,
    sessionId: 'cursor-sdk-session',
    messages: [SYSTEM, USER],
    tools: [TOOL],
    ...overrides,
  }
}

test('SDK local AvailableModels maps to the same selectable model shape', () => {
  const raw = { models: [
    { name: 'grok-4.7', clientDisplayName: 'Grok 4.7', variants: [
      { parameterValues: [{ id: 'context', value: '256k' }, { id: 'reasoning_effort', value: 'high' }], displayName: 'Grok 4.7 High' },
      { parameterValues: [{ id: 'context', value: '500k' }, { id: 'reasoning_effort', value: 'low' }], isMaxMode: true, displayName: 'Grok 4.7 Low' },
    ] },
    { name: 'composer-2.5', clientDisplayName: 'Composer 2.5', variants: [{ parameterValues: [{ id: 'fast', value: 'true' }] }] },
  ] }
  const sdkModels = sdkModelsFromAvailableModels(raw)
  assert.equal(sdkModels[0].id, 'grok-4.7')
  assert.deepEqual(sdkModels[0].variants[0].params, [{ id: 'context', value: '256k' }, { id: 'reasoning_effort', value: 'high' }])
  assert.equal(sdkModels[0].variants[1].isMaxMode, true)
  const flat = flattenSdkModels(sdkModels)
  assert.equal(flat.length, 3)
  assert.ok(flat.some((entry) => entry.id === 'grok-4.7[context=256k,reasoning_effort=high]'))
  assert.ok(flat.some((entry) => entry.selection.maxMode === true && entry.selection.id === 'grok-4.7'))
})

test('a locked SuperGrok selection becomes the only model the account can pick', () => {
  const raw = { models: [
    { name: 'grok-4.7', clientDisplayName: 'Grok 4.7', variants: [
      { parameterValues: [{ id: 'context', value: '256k' }, { id: 'reasoning_effort', value: 'high' }, { id: 'fast', value: 'true' }] },
      { parameterValues: [{ id: 'context', value: '256k' }, { id: 'reasoning_effort', value: 'medium' }, { id: 'fast', value: 'false' }] },
    ] },
    { name: 'claude-opus-5-6', clientDisplayName: 'Claude Opus 5.6', variants: [{ parameterValues: [] }] },
  ], displayConfiguration: { lockedSelection: {
    modelId: 'grok-4.7', displayName: 'Grok 4.7',
    parameters: [{ id: 'context', value: '256k' }, { id: 'reasoning_effort', value: 'medium' }, { id: 'fast', value: 'false' }],
  } } }
  const flat = flattenSdkModels(sdkModelsFromAvailableModels(raw))
  assert.equal(flat.length, 1)
  assert.equal(flat[0].id, 'grok-4.7[context=256k,reasoning_effort=medium,fast=false]')
  assert.equal(flat[0].locked, true)
})

test('legacy hidden model ids cannot hide the SuperGrok account’s forced selection', async () => {
  const { visibleSdkModels } = await import('../lib/cursor-sdk/index.js')
  const models = [{ id: 'forced', locked: true }, { id: 'optional' }]
  assert.deepEqual(visibleSdkModels(models, ['forced', 'optional']).map((model) => model.id), ['forced'])
  assert.deepEqual(visibleSdkModels(models, ['optional']).map((model) => model.id), ['forced'])
  assert.deepEqual(visibleSdkModels(models, []).map((model) => model.id), ['forced', 'optional'])
})


test('a model list from the previous account cannot overwrite the new account cache', async () => {
  const { sdk } = fakeSdk([])
  let resolveOld
  let markStarted
  const old = new Promise((resolve) => { resolveOld = resolve })
  const started = new Promise((resolve) => { markStarted = resolve })
  let calls = 0
  const adapter = new SdkCursorAdapter({
    sdk,
    auth: { async apiKey() { return 'test-api-key' } },
    fetchModelList: async () => {
      calls += 1
      if (calls === 1) { markStarted(); return await old }
      return [{ id: 'new-model', displayName: 'New', variants: [{ params: [] }] }]
    },
    modelsCacheTtlMs: 60000,
  })
  const stale = adapter.listModelsForRpc({ force: true })
  await started
  adapter.invalidateModels()
  const fresh = await adapter.listModelsForRpc({ force: true })
  assert.equal(fresh.length, 1)
  assert.equal(fresh[0].id, 'new-model')
  resolveOld(SDK_MODELS)
  await stale
  const cached = await adapter.listModelsForRpc()
  assert.equal(cached.length, 1)
  assert.equal(cached[0].id, 'new-model')
})

test('model discovery exchanges the SDK key and reads the local AvailableModels catalog', async () => {
  const calls = []
  const fetchImpl = async (url, init) => {
    calls.push({ url, init })
    if (url.includes('exchange_user_api_key')) return { accessToken: 'session-token' }
    return { models: [{ name: 'grok-4.7', clientDisplayName: 'Grok 4.7', variants: [{ parameterValues: [{ id: 'reasoning_effort', value: 'high' }] }] }] }
  }
  const models = await listLocalSdkModels('key-abc', { fetchImpl })
  assert.equal(models[0].id, 'grok-4.7')
  assert.equal(calls.length, 2)
  assert.match(calls[0].url, /exchange_user_api_key/)
  assert.equal(calls[0].init.headers.authorization, 'Bearer key-abc')
  assert.equal(calls[1].url, AVAILABLE_MODELS_URL)
  assert.equal(calls[1].init.headers.authorization, 'Bearer session-token')
  assert.equal(calls[1].init.headers['x-cursor-client-type'], 'cli')
  assert.match(calls[1].init.body, /"useModelParameters":true/)
})

test('SDK model variants become stable selectable DSH model ids', () => {
  const models = flattenSdkModels(SDK_MODELS)
  assert.equal(models.length, 2)
  assert.equal(models[0].selection.id, 'grok-4.7')
  assert.deepEqual(models[0].selection.params, [
    { id: 'context', value: '256k' }, { id: 'reasoning_effort', value: 'xhigh' }, { id: 'fast', value: 'true' },
  ])
  assert.equal(models[0].contextWindow, 256000)
  assert.match(models[0].name, /256k context.*xhigh.*fast/)
  assert.deepEqual(parseSdkModelId(models[0].id), { id: 'grok-4.7', params: models[0].selection.params })
  assert.equal(parseSdkModelId('grok-4.7').id, 'grok-4.7')
  assert.equal(sdkModelId('x', []), 'x')
  assert.equal(tokenCount('1m'), 1000000)
  assert.equal(tokenCount('not-a-size'), undefined)
})

test('SDK usage totals are converted to DSH disjoint token fields', () => {
  assert.deepEqual(toDshTokenUsage({ inputTokens: 100, outputTokens: 20, cacheReadTokens: 30, cacheWriteTokens: 5 }), {
    inputTokens: 65, outputTokens: 20, totalTokens: 120, cacheReadTokens: 30, cacheWriteTokens: 5,
  })
})

test('SDK prompt preserves DSH system, messages, tool calls and tool results', () => {
  const prompt = buildSdkPrompt({ messages: [
    SYSTEM,
    { role: 'assistant', content: [{ type: 'text', text: 'Checking' }, { type: 'tool-call', id: 't1', name: 'read', arguments: '{"path":"a"}' }] },
    { role: 'tool', toolCallId: 't1', content: [{ type: 'text', text: 'file body' }] },
  ] })
  assert.match(prompt, /DeepSeek Harness \(DSH\)/)
  assert.match(prompt, /<dsh-message role="system">/)
  assert.match(prompt, /<dsh-tool-call id="t1" name="read">/)
  assert.match(prompt, /<dsh-message role="tool" toolCallId="t1">/)
  assert.match(prompt, /file body/)
})

test('text and reasoning deltas stream with usage and a terminal stop', async () => {
  const { sdk, created } = fakeSdk([async ({ emit, settle }) => {
    emit({ type: 'thinking-delta', text: 'think' })
    emit({ type: 'text-delta', text: '你好' })
    emit({ type: 'model-call-completed', usage: { inputTokens: 100, outputTokens: 4, cacheReadTokens: 20 } })
    settle({ status: 'finished', result: '你好', usage: { inputTokens: 100, outputTokens: 4 } })
  }])
  const adapter = adapterWith(sdk)
  const events = await collect(adapter.stream(baseOptions()))
  assert.deepEqual(events.filter((e) => e.type === 'text-delta').map((e) => e.text), ['你好'])
  assert.deepEqual(events.filter((e) => e.type === 'reasoning-delta').map((e) => e.text), ['think'])
  assert.equal(events.filter((e) => e.type === 'block-start').length, 2)
  assert.equal(events.filter((e) => e.type === 'block-end').length, 2)
  const usage = events.find((e) => e.type === 'usage')
  assert.equal(usage.usage.inputTokens, 80)
  assert.equal(usage.usage.cacheReadTokens, 20)
  assert.deepEqual(events.at(-1), { type: 'finish', reason: { kind: 'stop' } })
  assert.equal(created.length, 1)
  assert.equal(created[0].state.closed, true)
  assert.deepEqual(created[0].state.options.model, {
    id: 'grok-4.7', params: [{ id: 'context', value: '256k' }, { id: 'reasoning_effort', value: 'xhigh' }, { id: 'fast', value: 'true' }],
  })
  assert.equal(created[0].state.options.apiKey, 'test-api-key')
  assert.deepEqual(created[0].state.options.tools, ['mcp'])
  assert.equal(created[0].state.options.local.customTools.read.description, 'Read a workspace file')
  assert.equal(created[0].state.options.local.settingSources.length, 0)
  assert.equal(created[0].state.options.local.enableAgentRetries, false)
  assert.equal(created[0].state.sent[0].sendOptions.onDelta instanceof Function, true)
  assert.equal(created[0].state.options.local.store instanceof sdk.JsonlLocalAgentStore, true)
  assert.equal(existsSync(created[0].state.options.local.store.root), false)
})

test('a custom tool call is handed to DSH and resumed in the same SDK run', async () => {
  const { sdk, created } = fakeSdk([async ({ emit, settle, call, signal }) => {
    emit({ type: 'text-delta', text: 'Looking.' })
    const answer = await call('read', { path: 'README.md' }, 'call_sdk_1')
    emit({ type: 'model-call-completed', usage: { inputTokens: 50, outputTokens: 10 } })
    const text = answer?.content?.[0]?.text ?? ''
    emit({ type: 'text-delta', text: ' got ' + text })
    settle({ status: 'finished', result: 'done' })
  }])
  const adapter = adapterWith(sdk)
  const first = await collect(adapter.stream(baseOptions()))
  assert.equal(first.at(-1).reason.kind, 'tool-calls')
  const call = first.find((e) => e.type === 'block-end' && e.block.type === 'tool-call').block
  assert.equal(call.name, 'read')
  assert.equal(call.id, 'call_sdk_1')
  assert.deepEqual(JSON.parse(call.arguments), { path: 'README.md' })
  assert.equal(created.length, 1)
  assert.equal(created[0].state.closed, false)

  const followup = baseOptions({
    messages: [SYSTEM, USER,
      { role: 'assistant', content: [{ type: 'tool-call', id: 'call_sdk_1', name: 'read', arguments: '{"path":"README.md"}' }] },
      { role: 'tool', toolCallId: 'call_sdk_1', content: [{ type: 'text', text: 'file body' }] },
    ],
  })
  const second = await collect(adapter.stream(followup))
  assert.equal(second.at(-1).reason.kind, 'stop')
  assert.deepEqual(second.filter((e) => e.type === 'text-delta').map((e) => e.text).join(''), ' got file body')
  assert.equal(created.length, 1, 'the waiting SDK run must be resumed, not recreated')
  assert.equal(created[0].state.closed, true)
})

test('a new DSH user turn starts a fresh SDK agent with the full transcript', async () => {
  const { sdk, created } = fakeSdk([
    async ({ emit, settle }) => { emit({ type: 'text-delta', text: 'one' }); settle({ status: 'finished', result: 'one' }) },
    async ({ emit, settle }) => { emit({ type: 'text-delta', text: 'two' }); settle({ status: 'finished', result: 'two' }) },
  ])
  const adapter = adapterWith(sdk)
  await collect(adapter.stream(baseOptions()))
  const messages = [SYSTEM, USER, { role: 'assistant', content: [{ type: 'text', text: 'one' }] }, { role: 'user', content: [{ type: 'text', text: 'second question' }] }]
  const events = await collect(adapter.stream(baseOptions({ messages })))
  assert.equal(events.at(-1).reason.kind, 'stop')
  assert.equal(created.length, 2)
  assert.match(created[1].state.sent[0].message, /second question/)
  assert.match(created[1].state.sent[0].message, /<dsh-message role="assistant">/)
  assert.equal(created[0].state.closed, true)
  assert.equal(created[1].state.closed, true)
})

test('an auxiliary request never consumes the main turn or its pending tool', async () => {
  const { sdk, created } = fakeSdk([
    async ({ emit, settle, call }) => {
      emit({ type: 'text-delta', text: 'main' })
      const result = await call('read', { path: 'x' }, 'main_call')
      emit({ type: 'text-delta', text: ' ' + result.content[0].text })
      settle({ status: 'finished' })
    },
    async ({ emit, settle }) => { emit({ type: 'text-delta', text: 'summary' }); settle({ status: 'finished', result: 'summary' }) },
  ])
  const adapter = adapterWith(sdk)
  const first = await collect(adapter.stream(baseOptions()))
  assert.equal(first.at(-1).reason.kind, 'tool-calls')
  const aux = await collect(adapter.stream(baseOptions({ purpose: 'compaction', model: MODEL, messages: [{ role: 'user', content: [{ type: 'text', text: 'COMPACT' }] }], tools: [] })))
  assert.equal(aux.at(-1).reason.kind, 'stop')
  assert.deepEqual(aux.filter((e) => e.type === 'text-delta').map((e) => e.text), ['summary'])
  assert.equal(created.length, 2)
  assert.deepEqual(created[1].state.options.tools, [])
  const resumed = await collect(adapter.stream(baseOptions({ messages: [SYSTEM, USER,
    { role: 'assistant', content: [{ type: 'tool-call', id: 'main_call', name: 'read', arguments: '{"path":"x"}' }] },
    { role: 'tool', toolCallId: 'main_call', content: [{ type: 'text', text: 'body' }] },
  ] })))
  assert.equal(resumed.at(-1).reason.kind, 'stop')
  assert.deepEqual(resumed.filter((e) => e.type === 'text-delta').map((e) => e.text).join(''), ' body')
  assert.equal(created.length, 2)
  assert.equal(created[0].state.closed, true)
})

test('a pre-aborted request ends with an aborted finish and creates no SDK agent', async () => {
  const { sdk, created } = fakeSdk([])
  const adapter = adapterWith(sdk)
  const controller = new AbortController()
  controller.abort()
  const events = await collect(adapter.stream(baseOptions({ signal: controller.signal })))
  assert.deepEqual(events.at(-1), { type: 'finish', reason: { kind: 'aborted', failure: { code: 'ABORTED', message: 'Cursor SDK request aborted before start' } } })
  assert.equal(created.length, 0)
})

test('SDK failures are classified into DSH failure codes', () => {
  assert.equal(classifySdkError(new Error('unauthorized')), 'AUTH')
  assert.equal(classifySdkError(Object.assign(new Error('slow down'), { status: 429 })), 'RATE_LIMIT')
  assert.equal(classifySdkError(new Error('context window exceeded')), 'CONTEXT_WINDOW_EXCEEDED')
  assert.equal(classifySdkError(new Error('something odd')), 'UNKNOWN')
})

test('SDK login mints a key through Cursor.auth.login and never exposes it in status', async () => {
  const index = await import('../lib/cursor-sdk/index.js')
  let stored
  const store = {
    async read() { return stored },
    async write(value) { stored = value; return stored },
    async clear() { stored = undefined },
  }
  let loginCalls = 0
  let changed = 0
  const sdk = { Cursor: {
    auth: { login: async (options) => {
      loginCalls += 1
      assert.equal(options.store, null, 'the plugin owns persistence in DSH credentials')
      assert.equal(options.openBrowser, false)
      options.onLoginUrl('https://cursor.com/login?challenge=abc')
      return { apiKey: 'grok_test_secret', email: 'dev@example.com', apiKeyExpiresAtMs: Date.now() + 60000 }
    } },
    me: async () => ({ userId: 42, userEmail: 'dev@example.com' }),
  } }
  const auth = new index.CursorSdkAuthService(store, { sdk, onChanged: () => { changed += 1 } })
  assert.equal((await auth.status()).authenticated, false)
  assert.deepEqual((await auth.status()).accounts, [])
  let seenUrl
  const credential = await auth.login({ openBrowser: false, onLoginUrl: (url) => { seenUrl = url } })
  assert.equal(loginCalls, 1)
  assert.equal(seenUrl, 'https://cursor.com/login?challenge=abc')
  assert.equal(stored.type, 'sdk')
  assert.equal(stored.accounts.length, 1)
  assert.equal(stored.accounts[0].apiKey, 'grok_test_secret')
  assert.equal(stored.accounts[0].email, 'dev@example.com')
  assert.equal(credential.authenticated, true)
  assert.equal(changed, 1)
  const status = await auth.status()
  assert.equal(status.authenticated, true)
  assert.equal(status.activeAccountId, stored.accounts[0].id)
  assert.equal(status.accounts.length, 1)
  assert.equal(status.accounts[0].active, true)
  assert.equal(status.email, 'dev@example.com')
  assert.equal(status.accounts[0].expiresAt, stored.accounts[0].expiresAt)
  assert.equal(JSON.stringify(status).includes('grok_test_secret'), false, 'status must never expose the key')
  assert.equal(await auth.apiKey(), 'grok_test_secret')
  await auth.logout()
  assert.equal(await auth.apiKey().then(() => 'bad', (error) => error.code), 'MISSING_CREDENTIAL')
})

test('two Grok Build accounts can be added, selected, refreshed and removed', async () => {
  const index = await import('../lib/cursor-sdk/index.js')
  let raw
  const credentials = {
    async resolve() { return raw === undefined ? undefined : { value: raw } },
    async set(_ref, value) { raw = value },
    async unset() { raw = undefined },
  }
  const store = new index.CursorSdkCredentialStore(credentials, 'CURSOR_SUB_TEST')
  const logins = [
    { apiKey: 'key_a', email: 'a@example.com', userId: 1, apiKeyExpiresAtMs: Date.now() + 60000 },
    { apiKey: 'key_b', email: 'b@example.com', userId: 2, apiKeyExpiresAtMs: Date.now() + 60000 },
    { apiKey: 'key_a2', email: 'a@example.com', userId: 1, apiKeyExpiresAtMs: Date.now() + 120000 },
  ]
  let cursor = 0
  const sdk = { Cursor: {
    auth: { login: async () => { const item = logins[cursor++]; return { apiKey: item.apiKey, email: item.email, apiKeyExpiresAtMs: item.apiKeyExpiresAtMs } } },
    me: async ({ apiKey }) => { const item = logins.find((entry) => entry.apiKey === apiKey); return { userId: item.userId, userEmail: item.email } },
  } }
  let changed = 0
  const auth = new index.CursorSdkAuthService(store, { sdk, onChanged: () => { changed += 1 } })
  await auth.login()
  await auth.login()
  let status = await auth.status()
  assert.equal(status.accounts.length, 2)
  assert.deepEqual(status.accounts.map((account) => account.email), ['a@example.com', 'b@example.com'])
  assert.equal(status.accounts[1].active, true)
  assert.equal(await auth.apiKey(), 'key_b')
  const [first, second] = status.accounts
  await auth.selectAccount(first.id)
  assert.equal(await auth.apiKey(), 'key_a')
  assert.equal((await auth.status()).activeAccountId, first.id)
  assert.equal(changed, 3)
  await auth.login()
  status = await auth.status()
  assert.equal(status.accounts.length, 2, 'the same account is updated, not duplicated')
  assert.equal(status.accounts[0].active, true)
  assert.equal(await auth.apiKey(), 'key_a2')
  await auth.removeAccount(first.id)
  status = await auth.status()
  assert.equal(status.accounts.length, 1)
  assert.equal(status.accounts[0].id, second.id)
  assert.equal(status.accounts[0].active, true)
  assert.equal(await auth.apiKey(), 'key_b')
  await auth.removeAccount(second.id)
  status = await auth.status()
  assert.equal(status.authenticated, false)
  assert.deepEqual(status.accounts, [])
  assert.equal(raw, undefined)
})

test('the 0.6.0 single-account credential and old OAuth credential are handled explicitly', async () => {
  const index = await import('../lib/cursor-sdk/index.js')
  let raw = JSON.stringify({ type: 'sdk', apiKey: 'legacy_key', email: 'legacy@example.com', expiresAt: Date.now() + 60000 })
  const credentials = { async resolve() { return { value: raw } }, async set(_ref, value) { raw = value }, async unset() { raw = undefined } }
  const store = new index.CursorSdkCredentialStore(credentials, 'CURSOR_SUB_TEST')
  const auth = new index.CursorSdkAuthService(store, { sdk: { Cursor: { me: async () => ({}) } } })
  const status = await auth.status()
  assert.equal(status.accounts.length, 1)
  assert.equal(status.accounts[0].id, 'primary')
  assert.equal(status.email, 'legacy@example.com')
  assert.equal(await auth.apiKey(), 'legacy_key')
  raw = JSON.stringify({ type: 'oauth', access: 'jwt', refresh: 'refresh', expires: Date.now() + 100000 })
  assert.equal((await auth.status()).authenticated, false)
  assert.equal((await auth.status()).accounts.length, 0)
})

test('the browser sign-in coordinator exposes a URL and transitions to authenticated without exposing the key', async () => {
  const index = await import('../lib/cursor-sdk/index.js')
  const { CursorSdkLoginCoordinator } = index
  let finish
  let current = { authenticated: false, provider: 'cursor-subscription', type: 'sdk' }
  const auth = {
    async status() { return current },
    async logout() { current = { authenticated: false, provider: 'cursor-subscription', type: 'sdk' } },
    login({ openBrowser, onLoginUrl, signal }) {
      assert.equal(openBrowser, true)
      onLoginUrl('https://cursor.com/login?challenge=xyz')
      return new Promise((resolve, reject) => {
        finish = (ok) => {
          if (ok) { current = { authenticated: true, provider: 'cursor-subscription', type: 'sdk', email: 'dev@example.com' }; resolve() }
          else reject(new Error('denied'))
        }
        signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
      })
    },
  }
  const coordinator = new CursorSdkLoginCoordinator(auth, { createId: () => 'flow-1' })
  const started = await coordinator.start({ openBrowser: true })
  assert.equal(started.id, 'flow-1')
  assert.equal(started.phase, 'waiting_browser')
  assert.equal(started.authUrl, 'https://cursor.com/login?challenge=xyz')
  finish(true)
  await new Promise((resolve) => setImmediate(resolve))
  const after = coordinator.read('flow-1')
  assert.equal(after.phase, 'authenticated')
  assert.equal(after.email, 'dev@example.com')
  assert.equal(JSON.stringify(after).includes('apiKey'), false)
})

test('the Cursor RPC routes status, models and login without leaking secrets', async () => {
  const index = await import('../lib/cursor-sdk/index.js')
  let status = { authenticated: false, provider: 'cursor-subscription', type: 'sdk' }
  let loginStarted = 0
  const coordinator = {
    accountStatus: async () => status,
    start: async () => { loginStarted += 1; return { id: 'f1', phase: 'starting', provider: 'cursor-subscription' } },
    read: (id) => ({ id, phase: 'waiting_browser' }),
    cancel: async (id) => ({ id, phase: 'cancelled' }),
    logout: async () => { status = { authenticated: false, provider: 'cursor-subscription', type: 'sdk' }; return status },
  }
  const modelsProvider = { listModelsForRpc: async ({ force }) => [{ id: 'grok-4.7', name: 'Grok 4.7', force }] }
  let selected, removed
  const accountsProvider = {
    selectAccount: async (id) => { selected = id; return { activeAccountId: id } },
    removeAccount: async (id) => { removed = id; return { accounts: [] } },
  }
  let usageForce
  const usageReader = { read: async ({ force }) => { usageForce = force; return { fetchedAt: 123, accounts: [{ id: 'account-1', available: true, totalPercentUsed: 50 }] } } }
  const handler = index.createCursorSdkRpcHandler({ coordinator, modelsProvider, accountsProvider, usageReader })
  assert.deepEqual((await handler('status', {})).value.provider, 'cursor-subscription')
  const listed = await handler('models', { force: true })
  assert.equal(listed.value.models[0].force, true)
  const started = await handler('login/start', { openExternal: true })
  assert.equal(loginStarted, 1)
  assert.equal(started.value.id, 'f1')
  assert.equal((await handler('login/status', { id: 'f1' })).value.phase, 'waiting_browser')
  assert.equal((await handler('login/cancel', { id: 'f1' })).value.phase, 'cancelled')
  assert.equal((await handler('account/select', { id: 'account-2' })).value.activeAccountId, 'account-2')
  assert.equal(selected, 'account-2')
  assert.deepEqual((await handler('account/remove', { id: 'account-2' })).value.accounts, [])
  assert.equal(removed, 'account-2')
  const usage = await handler('usage', { force: true })
  assert.equal(usageForce, true)
  assert.equal(usage.value.accounts[0].totalPercentUsed, 50)
  const bad = await handler('nope', {})
  assert.equal(bad.ok, false)
})

test('maxMode survives the model-id fallback encoding', () => {
  const [max] = flattenSdkModels([{ id: 'max-model', displayName: 'Max Model', variants: [{ params: [], isMaxMode: true }] }])
  assert.equal(max.id, 'max-model[__maxMode=true]')
  assert.equal(max.selection.maxMode, true)
  assert.deepEqual(parseSdkModelId(max.id), { id: 'max-model', params: [], maxMode: true })
  assert.deepEqual(selectionForModelId(max.id), { id: 'max-model', maxMode: true })
  assert.deepEqual(selectionForModelId('plain'), { id: 'plain' })
})

test('late parallel custom-tool callbacks are handed off after DSH returns the first result', async () => {
  const { sdk, created } = fakeSdk([async ({ emit, settle, call }) => {
    emit({ type: 'text-delta', text: 'start' })
    const first = call('read', { path: 'a' }, 'late_1')
    const second = new Promise((resolve) => setTimeout(resolve, 60)).then(() => call('read', { path: 'b' }, 'late_2'))
    const [a, b] = await Promise.all([first, second])
    emit({ type: 'text-delta', text: ' ' + a.content[0].text + '+' + b.content[0].text })
    settle({ status: 'finished', result: 'done' })
  }])
  const adapter = adapterWith(sdk)
  const first = await collect(adapter.stream(baseOptions()))
  assert.equal(first.at(-1).reason.kind, 'tool-calls')
  assert.deepEqual(first.filter((e) => e.type === 'block-end' && e.block.type === 'tool-call').map((e) => e.block.id), ['late_1'])
  await new Promise((resolve) => setTimeout(resolve, 100))
  assert.equal(created[0].state.closed, false)
  const call = (id, path) => ({ role: 'assistant', content: [{ type: 'tool-call', id, name: 'read', arguments: JSON.stringify({ path }) }] })
  const result = (id, text) => ({ role: 'tool', toolCallId: id, content: [{ type: 'text', text }] })
  const second = await collect(adapter.stream(baseOptions({ messages: [SYSTEM, USER, call('late_1', 'a'), result('late_1', 'A')] })))
  assert.equal(second.at(-1).reason.kind, 'tool-calls')
  assert.deepEqual(second.filter((e) => e.type === 'block-end' && e.block.type === 'tool-call').map((e) => e.block.id), ['late_2'])
  const third = await collect(adapter.stream(baseOptions({ messages: [SYSTEM, USER, call('late_1', 'a'), result('late_1', 'A'), call('late_2', 'b'), result('late_2', 'B')] })))
  assert.equal(third.at(-1).reason.kind, 'stop')
  assert.match(third.filter((e) => e.type === 'text-delta').map((e) => e.text).join(''), /A\+B/)
  assert.equal(created.length, 1)
  assert.equal(created[0].state.closed, true)
})

test('aborting after a tool handoff closes the waiting SDK run immediately', async () => {
  const { sdk, created } = fakeSdk([async ({ call }) => { await call('read', { path: 'a' }, 'abort_call') }])
  const adapter = adapterWith(sdk)
  const controller = new AbortController()
  const first = await collect(adapter.stream(baseOptions({ signal: controller.signal })))
  assert.equal(first.at(-1).reason.kind, 'tool-calls')
  assert.equal(created[0].state.closed, false)
  controller.abort(new Error('user stopped'))
  await new Promise((resolve) => setTimeout(resolve, 10))
  assert.equal(created[0].state.closed, true)
})

test('a finished SDK run with no content maps to retryable EMPTY_RESPONSE', async () => {
  const { sdk } = fakeSdk([async ({ settle }) => settle({ status: 'finished' })])
  const events = await collect(adapterWith(sdk).stream(baseOptions()))
  assert.equal(events.at(-1).reason.kind, 'error')
  assert.equal(events.at(-1).reason.failure.code, 'EMPTY_RESPONSE')
})

test('LlmError codes from auth reach the DSH terminal failure unchanged', async () => {
  const { LlmError } = await import('@deepseek-ai/dsh-llm')
  const { sdk } = fakeSdk([])
  const adapter = new SdkCursorAdapter({ sdk, auth: { async apiKey() { throw new LlmError('not signed in', 'MISSING_CREDENTIAL') } } })
  const events = await collect(adapter.stream(baseOptions()))
  assert.equal(events.at(-1).reason.kind, 'error')
  assert.equal(events.at(-1).reason.failure.code, 'MISSING_CREDENTIAL')
})

test('same-email accounts with different SDK user ids are kept separate', async () => {
  const index = await import('../lib/cursor-sdk/index.js')
  let stored
  const store = {
    async read() { return stored },
    async write(value) { stored = value; return stored },
    async clear() { stored = undefined },
  }
  const logins = [
    { apiKey: 'key_cursor', email: 'same@example.com', userId: 101 },
    { apiKey: 'key_grok', email: 'same@example.com', userId: 202 },
    { apiKey: 'key_grok_2', email: 'same@example.com', userId: 202 },
  ]
  let cursor = 0
  const sdk = { Cursor: {
    auth: { login: async () => { const item = logins[cursor++]; return { apiKey: item.apiKey, email: item.email } } },
    me: async ({ apiKey }) => { const item = logins.find((entry) => entry.apiKey === apiKey); return { userId: item.userId, userEmail: item.email } },
  } }
  const auth = new index.CursorSdkAuthService(store, { sdk })
  await auth.login()
  await auth.login()
  assert.equal(stored.accounts.length, 2)
  assert.deepEqual(stored.accounts.map((account) => account.userId).sort(), [101, 202])
  assert.equal(await auth.apiKey(), 'key_grok')
  await auth.login()
  assert.equal(stored.accounts.length, 2, 'the matching user id still updates in place')
  assert.equal(await auth.apiKey(), 'key_grok_2')
})
