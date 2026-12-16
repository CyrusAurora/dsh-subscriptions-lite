// The Grok catalogue must come from the CLI proxy: the official endpoint starts
// answering 403 the moment the account runs out of credits, while the CLI proxy
// keeps serving it (measured 2026-11-23).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { GROK_CLI_MODELS_URL, fetchGrokCliModels, mergeGrokModels } from '../lib/grok/catalog.js'

function stubFetch(payload, { status = 200, seen } = {}) {
  return async (url, init) => {
    if (seen) seen.push({ url, headers: init?.headers })
    return {
      ok: status >= 200 && status < 300,
      status,
      async json() { return payload },
    }
  }
}

test('asks the CLI proxy with the CLI identity header', async () => {
  const seen = []
  const ids = await fetchGrokCliModels({
    token: 'st_test',
    fetchImpl: stubFetch({ data: [{ id: 'grok-4.7' }, { id: 'grok-4.7-build-fast' }] }, { seen }),
  })
  assert.deepEqual(ids, ['grok-4.7', 'grok-4.7-build-fast'])
  assert.equal(seen[0].url, GROK_CLI_MODELS_URL)
  assert.equal(seen[0].headers['x-xai-token-auth'], 'xai-grok-cli')
  assert.equal(seen[0].headers.authorization, 'Bearer st_test')
})

test('a rejected catalogue yields no ids instead of throwing', async () => {
  assert.deepEqual(await fetchGrokCliModels({ token: 't', fetchImpl: stubFetch({}, { status: 403 }) }), [])
  assert.deepEqual(await fetchGrokCliModels({ token: '', fetchImpl: stubFetch({}) }), [])
})

test('live ids lead, static entries keep their metadata', () => {
  const staticModels = [
    { id: 'grok-4.7', name: 'Grok 4.7', provider: 'xai-sub', contextWindow: 256000 },
    { id: 'grok-4.3', name: 'Grok 4.3', provider: 'xai-sub' },
  ]
  const merged = mergeGrokModels(staticModels, ['grok-4.7-build-fast', 'grok-4.7'])
  assert.deepEqual(merged.map((model) => model.id), ['grok-4.7-build-fast', 'grok-4.7', 'grok-4.3'])
  assert.equal(merged[1].name, 'Grok 4.7')
  assert.equal(merged[1].contextWindow, 256000)
  assert.match(merged[0].name, /Grok 4\.7 Build Fast/)
})

test('a live-only id still carries the fields the picker reads', () => {
  // Regression: the picker walks model.input, so an id-only entry failed the
  // whole provider list with "model.input is not iterable" as soon as every
  // CLI id was newer than the static catalogue (2026-11-25).
  const staticModels = [{
    id: 'grok-4.3', name: 'Grok 4.3', provider: 'xai-sub', api: 'openai-responses',
    input: ['text', 'image'], output: ['text'], reasoning: true,
    contextWindow: 1000000, maxTokens: 30000,
  }]
  const merged = mergeGrokModels(staticModels, ['grok-4.7', 'grok-4.7-build-fast'])
  for (const model of merged) {
    assert.ok(Array.isArray(model.input) && model.input.length > 0, `${model.id} needs an input array`)
    assert.ok(Array.isArray(model.output), `${model.id} needs an output array`)
    assert.equal(typeof model.contextWindow, 'number')
    assert.equal(typeof model.maxTokens, 'number')
    assert.ok(model.name.length > 0)
  }
})

test('an empty static catalogue still yields usable entries', () => {
  const merged = mergeGrokModels([], ['grok-4.7'])
  assert.equal(merged.length, 1)
  assert.deepEqual(merged[0].input, ['text', 'image'])
  assert.equal(typeof merged[0].contextWindow, 'number')
})
