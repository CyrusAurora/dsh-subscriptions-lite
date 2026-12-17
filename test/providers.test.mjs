// Wire identity and free-catalogue rules per provider. These are the parts a
// silent change would break: the identity headers decide whether the upstream
// treats us as an official client, and the filters decide which models the user
// is even offered. Both are asserted from the real exported values.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { register } from 'node:module'

register('./stub-loader.mjs', import.meta.url)

const { PROVIDERS } = await import('../lib/free-api.js')
const { TOOL_REJECT_REASON } = await import('../lib/cursor/index.js')

const provider = (id) => PROVIDERS.find((entry) => entry.id === id)

test('openrouter identifies this plugin', () => {
  const openrouter = provider('openrouter-free')
  assert.equal(openrouter.headers['HTTP-Referer'], 'https://github.com/CyrusAurora/dsh-subscriptions-lite')
  assert.equal(openrouter.headers['X-Title'], 'dsh-subscriptions-lite')
})

test('commandcode presents as the official CLI', () => {
  const commandcode = provider('commandcode-free')
  assert.match(commandcode.headers['User-Agent'], /^command-code\//)
  assert.equal(commandcode.headers['x-cli-environment'], 'production')
  assert.ok(commandcode.headers['x-command-code-version'])
  assert.ok(commandcode.headers['x-session-id'])
})

test('openrouter free filter keeps :free and drops safety models', () => {
  const { free } = provider('openrouter-free')
  assert.equal(free({ id: 'inclusionai/ling-3.2-flash:free' }), true)
  assert.equal(free({ id: 'openrouter/free' }), true)
  assert.equal(free({ id: 'meta/llama-guard-4' }), false)
  assert.equal(free({ id: 'openrouter/auto' }), false)
  assert.equal(free({ id: 'some/paid-model', pricing: { prompt: 0.5, completion: 1 } }), false)
})

test('commandcode free filter only accepts the :free suffix', () => {
  const { free } = provider('commandcode-free')
  assert.equal(free({ id: 'recursive/flint-v1.0:free' }), true)
  // Badge-only entries are retired or CLI-gated upstream (probed 2026-11-23).
  assert.equal(free({ id: 'MiniMaxAI/MiniMax-M3-Free', display: { badge: 'free' } }), false)
  assert.equal(free({ id: 'some/paid', pricing: { inputCost: 0, outputCost: 0 } }), false)
})

test('cursor refusal text names the DSH alternative', () => {
  assert.doesNotMatch(TOOL_REJECT_REASON, /run_code/)
  assert.match(TOOL_REJECT_REASON, /MCP tools/)
  assert.match(TOOL_REJECT_REASON, /not available/i)
})
