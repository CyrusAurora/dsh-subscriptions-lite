// Every entry point must be importable. A module-level mistake (a TDZ read, a
// missing package, a circular import) does not fail a behaviour test — it stops
// the plugin from loading at all, which is exactly what happened on 2026-11-23
// with OPENROUTER_HEADERS while the other tests stayed green.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { register } from 'node:module'

register('./stub-loader.mjs', import.meta.url)

const ENTRIES = [
  '../root.js',
  '../lib/control.js',
  '../lib/free-api.js',
  '../lib/opencode/index.js',
  '../lib/opencode/roster.js',
  '../lib/opencode/chat.js',
  '../lib/opencode/credentials.js',
  '../lib/opencode/models.js',
  '../lib/opencode/client-profile.js',
  '../lib/opencode/surface.js',
  '../lib/opencode/gateway.js',
  '../lib/cursor-sdk/index.js',
  '../lib/cursor-sdk/adapter.js',
  '../lib/cursor-sdk/models.js',
  '../lib/cursor-sdk/transcript.js',
  '../lib/cursor-sdk/cursor-api.js',
  '../lib/cursor-sdk/quota.js',
  '../lib/cursor-sdk/route.js',
  '../lib/cursor-sdk/routed-adapter.js',
  '../lib/cursor-sdk/supergrok.js',
  '../lib/cursor-sdk/supergrok-auth.js',
  '../lib/cursor-sdk/xai-adapter.js',
]

for (const entry of ENTRIES) {
  test('loads ' + entry, async () => {
    const loaded = await import(entry)
    assert.ok(Object.keys(loaded).length > 0, 'module exported nothing')
  })
}

test('root entry exposes name, inject and apply', async () => {
  const root = await import('../root.js')
  assert.equal(root.name, 'dsh-subscriptions-lite')
  assert.ok(Array.isArray(root.inject) && root.inject.length > 0)
  assert.equal(typeof root.apply, 'function')
})
