import test from 'node:test'
import assert from 'node:assert/strict'
import { register } from 'node:module'

register('./stub-loader.mjs', import.meta.url)

const { XaiSubscriptionAdapter, XAI_MODEL_IDS } = await import('../lib/cursor-sdk/xai-adapter.js')
const { RoutedGrokAdapter } = await import('../lib/cursor-sdk/routed-adapter.js')

async function events(iterable) {
  const out = []
  for await (const event of iterable) out.push(event)
  return out
}

test('the xAI adapter maps SDK Grok 4.7 ids back to the official xAI model and effort', async () => {
  const seen = []
  const adapter = new XaiSubscriptionAdapter({
    inner: {
      async *stream(options) {
        seen.push(options)
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    },
  })
  assert.equal(XAI_MODEL_IDS.has('grok-4.7'), true)
  await events(adapter.stream({
    provider: 'cursor-subscription',
    model: 'grok-4.7[context=256k,reasoning_effort=medium,fast=false]',
    messages: [],
  }))
  assert.equal(seen.length, 1)
  assert.equal(seen[0].provider, 'xai-sub')
  assert.equal(seen[0].model, 'grok-4.7')
  assert.equal(seen[0].reasoningEffort, 'medium')
})

test('an explicit DSH reasoning effort overrides the id parameter', async () => {
  const seen = []
  const adapter = new XaiSubscriptionAdapter({
    inner: { async *stream(options) { seen.push(options); yield { type: 'finish', reason: { kind: 'stop' } } } },
  })
  await events(adapter.stream({
    provider: 'cursor-subscription',
    model: 'grok-4.7[context=256k,reasoning_effort=medium,fast=false]',
    reasoningEffort: 'high',
    messages: [],
  }))
  assert.equal(seen[0].reasoningEffort, 'high')
})

test('the xAI adapter rejects models the subscription endpoint does not serve', async () => {
  const adapter = new XaiSubscriptionAdapter({ inner: { async *stream() { throw new Error('should not run') } } })
  await assert.rejects(() => events(adapter.stream({ model: 'claude-fable-5', provider: 'cursor-subscription' })), /cannot serve/)
})

function fakeStream(record, name, finish) {
  return {
    async *stream(options) {
      record.push({ backend: name, model: options.model, sessionId: options.sessionId })
      yield { type: 'finish', reason: finish }
    },
  }
}

function routed(decision, sdk, xai) {
  const resolver = {
    current: decision,
    async resolve() { return this.current },
  }
  const adapter = new RoutedGrokAdapter({
    auth: { async activeAccount() { return { id: 'a', email: 'g@example.com', apiKey: 'key' } } },
    sdk,
    xai,
    resolver,
  })
  return { adapter, resolver }
}

test('listing models filters to xAI-served models only on the SuperGrok route', async () => {
  const models = [
    { id: 'grok-4.7[context=256k,reasoning_effort=medium,fast=false]', name: 'Grok 4.7' },
    { id: 'claude-fable-5', name: 'Claude' },
  ]
  const sdk = {
    async listModels() { return models },
    async listModelsForRpc() { return models },
    async resolveModel(provider, model) { return { provider, id: model, name: model } },
  }
  const { adapter } = routed({ backend: 'supergrok' }, sdk, {})
  assert.deepEqual((await adapter.listModels('cursor-subscription')).map((m) => m.id), ['grok-4.7[context=256k,reasoning_effort=medium,fast=false]'])
  assert.deepEqual((await adapter.listModelsForRpc()).map((m) => m.id), ['grok-4.7[context=256k,reasoning_effort=medium,fast=false]'])
  assert.equal((await adapter.resolveModel('cursor-subscription', 'grok-4.7')).id, 'grok-4.7')
  await assert.rejects(() => adapter.resolveModel('cursor-subscription', 'claude-fable-5'), /cannot serve/)
})

test('the SuperGrok route keeps a Grok 4.7 fallback when the SDK catalog is empty', async () => {
  const sdk = { async listModels() { return [] }, async listModelsForRpc() { return [] }, async resolveModel(provider, model) { return { provider, id: model, name: model } } }
  const { adapter } = routed({ backend: 'supergrok' }, sdk, {})
  const models = await adapter.listModels('cursor-subscription')
  assert.equal(models.length, 1)
  assert.equal(models[0].id, 'grok-4.7[context=256k,reasoning_effort=medium,fast=false]')
  assert.equal(models[0].locked, true)
})

test('streams route to SuperGrok for matched Grok accounts and to the SDK for Cursor accounts', async () => {
  const record = []
  const sdk = fakeStream(record, 'sdk', { kind: 'stop' })
  const xai = fakeStream(record, 'xai', { kind: 'stop' })
  const { adapter, resolver } = routed({ backend: 'supergrok' }, sdk, xai)
  await events(adapter.stream({ model: 'grok-4.7', sessionId: 's1' }))
  assert.deepEqual(record.at(-1), { backend: 'xai', model: 'grok-4.7', sessionId: 's1' })
  resolver.current = { backend: 'cursor-sdk' }
  await events(adapter.stream({ model: 'claude', sessionId: 's2' }))
  assert.deepEqual(record.at(-1), { backend: 'sdk', model: 'claude', sessionId: 's2' })
})

test('a tool-call handoff stays on its starting backend; a finished turn re-routes', async () => {
  const record = []
  const calls = []
  const sdk = {
    async *stream(options) {
      record.push({ backend: 'sdk', sessionId: options.sessionId })
      yield { type: 'finish', reason: calls.length === 0 ? { kind: 'tool-calls' } : { kind: 'stop' } }
    },
  }
  const xai = {
    async *stream(options) {
      record.push({ backend: 'xai', sessionId: options.sessionId })
      calls.push(1)
      yield { type: 'finish', reason: { kind: calls.length === 1 ? 'tool-calls' : 'stop' } }
    },
  }
  const { adapter, resolver } = routed({ backend: 'supergrok' }, sdk, xai)
  await events(adapter.stream({ model: 'grok-4.7', sessionId: 'same' }))
  resolver.current = { backend: 'cursor-sdk' }
  await events(adapter.stream({ model: 'grok-4.7', sessionId: 'same' }))
  assert.deepEqual(record, [{ backend: 'xai', sessionId: 'same' }, { backend: 'xai', sessionId: 'same' }])
  await events(adapter.stream({ model: 'grok-4.7', sessionId: 'same' }))
  assert.deepEqual(record.at(-1), { backend: 'sdk', sessionId: 'same' })
})

test('a routing error fails loudly instead of falling back to the SDK', async () => {
  const record = []
  const { adapter } = routed({ backend: 'error', code: 'INVALID_CREDENTIAL', error: 'SuperGrok xAI sign-in unavailable' }, fakeStream(record, 'sdk', { kind: 'stop' }), fakeStream(record, 'xai', { kind: 'stop' }))
  await assert.rejects(() => events(adapter.stream({ model: 'grok-4.7', sessionId: 's' })), /SuperGrok xAI sign-in unavailable/)
  assert.equal(record.length, 0)
})
