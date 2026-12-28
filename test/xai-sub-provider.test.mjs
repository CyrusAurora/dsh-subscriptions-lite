import test from 'node:test'
import assert from 'node:assert/strict'
import { register } from 'node:module'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

register('./stub-loader.mjs', import.meta.url)
const home = mkdtempSync(join(tmpdir(), 'xai-provider-'))
process.env.DSH_HOME = home
const { SuperGrokAdapter, PROVIDER, PROVIDER_NAME } = await import('../lib/xai-sub/adapter.js')
const { createXaiRpcHandler, apply } = await import('../lib/xai-sub/index.js')
const { saveSettings } = await import('../lib/settings.js')
const { controllers } = await import('../lib/state.js')

async function events(iterable) {
  const out = []
  for await (const event of iterable) out.push(event)
  return out
}

test('SuperGrok registers its own pi-ai xAI catalogue and hides unchecked models', async () => {
  const inner = {
    async listModels(provider) {
      assert.equal(provider, PROVIDER)
      return [
        { provider: 'xai-sub', id: 'grok-4.7', name: 'Grok 4.7' },
        { provider: 'xai-sub', id: 'grok-4.6', name: 'Grok 4.6' },
      ]
    },
    async resolveModel(provider, model) { return { provider, id: model, name: model } },
    async *stream(options) { yield { type: 'finish', reason: { kind: 'stop' }, options } },
    providerRetryPolicy() { return 'retry' },
  }
  const adapter = new SuperGrokAdapter({ inner })
  assert.equal(adapter.providerInfo(PROVIDER).name, PROVIDER_NAME)
  assert.equal(PROVIDER_NAME, 'SuperGrok (xAI)')
  assert.deepEqual((await adapter.listAllModels()).map((model) => model.id), ['grok-4.7', 'grok-4.6'])
  saveSettings({ providers: { cursor: true, xai: true }, hidden: { xai: ['grok-4.6'] } })
  assert.deepEqual((await adapter.listModels(PROVIDER)).map((model) => model.id), ['grok-4.7'])
  saveSettings({ providers: { xai: false } })
  assert.deepEqual(await adapter.listModels(PROVIDER), [])
  await assert.rejects(async () => {
    await events(adapter.stream({ provider: PROVIDER, model: 'grok-4.7', messages: [] }))
  }, /disabled/)
  saveSettings({ providers: { xai: true } })
  const streamed = await events(adapter.stream({ provider: PROVIDER, model: 'grok-4.7', messages: [] }))
  assert.equal(streamed.at(-1).type, 'finish')
})

test('xai-sub apply registers the standalone provider and RPC channel', async () => {
  const adapters = []
  const channels = []
  const cleanups = []
  const ctx = {
    llm: { registerAdapter(providers, adapter) { adapters.push({ providers, adapter }); return () => {} } },
    logger: {},
    effect(fn) { const cleanup = fn(); if (typeof cleanup === 'function') cleanups.push(cleanup) },
    get() { return undefined },
    inject(names, fn) {
      if (names.includes('webServer')) {
        fn({
          effect(f) { f() },
          connection: { register(owner, channel, handler) { channels.push({ channel, handler }); return () => {} } },
        })
      }
    },
  }
  apply(ctx)
  assert.equal(adapters.length, 1)
  assert.deepEqual(adapters[0].providers, ['xai-sub'])
  assert.equal(adapters[0].adapter.providerInfo('xai-sub').name, 'SuperGrok (xAI)')
  assert.equal(channels.length, 1)
  assert.equal(channels[0].channel, '/xai-subscription')
  assert.ok(controllers.xai && typeof controllers.xai.republish === 'function')
  for (const cleanup of cleanups) cleanup()
  assert.equal(controllers.xai, undefined)
})

test('SuperGrok RPC exposes status, quota, models and login controls', async () => {
  const calls = []
  const auth = {
    async status() { return { connected: true, expiresAt: 123 } },
    async beginLogin() { calls.push('login/start'); return { status: 'pending', userCode: 'CODE', url: 'https://auth.x.ai/device' } },
    async cancelLogin() { calls.push('login/cancel'); return { connected: false, login: null } },
    async logout() { calls.push('logout'); return { connected: false, login: null } },
  }
  const quotaReader = { async read(args) { calls.push(['quota', args.force]); return { available: true, weeklyPercent: 78, periodEnd: 2000 } } }
  const adapter = { async listAllModels() { return [{ id: 'grok-4.7', name: 'Grok 4.7' }] } }
  const handler = createXaiRpcHandler({ auth, quotaReader, adapter })
  assert.deepEqual((await handler('status', {})).value, { connected: true, expiresAt: 123 })
  assert.equal((await handler('quota', { force: true })).value.weeklyPercent, 78)
  assert.equal((await handler('models', {})).value.models[0].id, 'grok-4.7')
  assert.equal((await handler('login/start', {})).value.userCode, 'CODE')
  assert.equal((await handler('login/cancel', {})).value.connected, false)
  assert.equal((await handler('logout', {})).value.connected, false)
  assert.deepEqual(calls, [['quota', true], 'login/start', 'login/cancel', 'logout'])
  assert.equal((await handler('unknown', {})).ok, false)
})

test.after?.(() => rmSync(home, { recursive: true, force: true }))
