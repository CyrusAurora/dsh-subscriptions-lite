// apply() wiring for the SDK-backed provider, with the DSH host stubbed.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { register } from 'node:module'

register('./stub-loader.mjs', import.meta.url)

const index = await import('../lib/cursor-sdk/index.js')
const { controllers, runtime } = await import('../lib/state.js')

test('cursor SDK apply registers one adapter and its loopback RPC without network I/O', async () => {
  const adapters = []
  const channels = []
  const cleanups = []
  const ctx = {
    credentials: { async resolve() { return undefined }, async set() {}, async unset() {} },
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
  index.apply(ctx)
  assert.equal(adapters.length, 1)
  assert.deepEqual(adapters[0].providers, ['cursor-subscription'])
  assert.equal(adapters[0].adapter.providerInfo('cursor-subscription').name, 'Grok Build (Cursor)')
  assert.equal(channels.length, 1)
  assert.equal(channels[0].channel, '/cursor-subscription')
  assert.ok(controllers.cursor && typeof controllers.cursor.republish === 'function')
  assert.equal(typeof runtime.refreshers.get('cursor'), 'function')
  for (const cleanup of cleanups) cleanup()
  assert.equal(controllers.cursor, undefined)
  assert.equal(runtime.refreshers.has('cursor'), false)
})
