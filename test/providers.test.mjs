// Wire identity and free-catalogue rules per provider. These are the parts a
// silent change would break: the identity headers decide whether the upstream
// treats us as an official client, and the filters decide which models the user
// is even offered. Both are asserted from the real exported values.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { register } from 'node:module'

register('./stub-loader.mjs', import.meta.url)

const { PROVIDERS, parseKeyStore, serializeKeyStore, keyMask } = await import('../lib/free-api.js')
const { TOOL_REJECT_REASON } = await import('../lib/cursor/index.js')

const provider = (id) => PROVIDERS.find((entry) => entry.id === id)

test('openrouter identifies this plugin', () => {
  const openrouter = provider('openrouter-free')
  assert.equal(openrouter.headers['HTTP-Referer'], 'https://github.com/CyrusAurora/dsh-subscriptions-lite')
  assert.equal(openrouter.headers['X-Title'], 'dsh-subscriptions-lite')
})

test('openrouter free filter keeps :free and drops safety models', () => {
  const { free } = provider('openrouter-free')
  assert.equal(free({ id: 'inclusionai/ling-3.2-flash:free' }), true)
  assert.equal(free({ id: 'openrouter/free' }), true)
  assert.equal(free({ id: 'meta/llama-guard-4' }), false)
  assert.equal(free({ id: 'openrouter/auto' }), false)
  assert.equal(free({ id: 'some/paid-model', pricing: { prompt: 0.5, completion: 1 } }), false)
})

test('only OpenRouter and Agnes remain as API-key providers', () => {
  assert.deepEqual(PROVIDERS.map((entry) => entry.id), ['agnes-free', 'openrouter-free'])
})

test('a legacy single key and a multi-key store round-trip through the same credential value', () => {
  assert.deepEqual(parseKeyStore('sk-old'), { accounts: [{ id: 'primary', apiKey: 'sk-old' }], activeId: 'primary' })
  const value = serializeKeyStore({
    accounts: [{ id: 'a', apiKey: 'sk-a', label: 'Personal' }, { id: 'b', apiKey: 'sk-b' }],
    activeId: 'b',
  })
  assert.deepEqual(parseKeyStore(value), {
    accounts: [{ id: 'a', apiKey: 'sk-a', label: 'Personal' }, { id: 'b', apiKey: 'sk-b' }],
    activeId: 'b',
  })
  assert.equal(keyMask('sk-a'), '••••')
  assert.equal(keyMask('sk-abcdefgh'), '••••efgh')
  assert.equal(keyMask('sk-abcdefgh').includes('sk-abcdefgh'), false)
})

test('an unknown active id falls back to the first stored key', () => {
  const value = JSON.stringify({ type: 'api-keys', activeId: 'gone', accounts: [{ id: 'a', apiKey: 'sk-a' }] })
  assert.equal(parseKeyStore(value).activeId, 'a')
})

test('cursor refusal text names the DSH alternative', () => {
  assert.doesNotMatch(TOOL_REJECT_REASON, /run_code/)
  assert.match(TOOL_REJECT_REASON, /MCP tools/)
  assert.match(TOOL_REJECT_REASON, /not available/i)
})
