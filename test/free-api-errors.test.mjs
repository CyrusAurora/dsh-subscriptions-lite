// Error branches of the shared free-API catalogue fetch. None of these were
// covered before, which meant a 401 or a 500 would only surface in the app.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { register } from 'node:module'

register('./stub-loader.mjs', import.meta.url)

const { fetchCatalog, PROVIDERS } = await import('../lib/free-api.js')
const openrouter = PROVIDERS.find((p) => p.id === 'openrouter-free')

function stubFetch(handler) {
  const original = globalThis.fetch
  globalThis.fetch = handler
  return () => { globalThis.fetch = original }
}

test('401 surfaces the upstream message instead of a bare status', async () => {
  const restore = stubFetch(async () => ({
    ok: false,
    status: 401,
    async json() { return { error: { message: 'No auth credentials found' } } },
  }))
  try {
    await assert.rejects(() => fetchCatalog(openrouter, 'bad'), /No auth credentials found/)
  } finally { restore() }
})

test('500 without a JSON body falls back to the status text', async () => {
  const restore = stubFetch(async () => ({
    ok: false,
    status: 503,
    async json() { throw new Error('not json') },
  }))
  try {
    await assert.rejects(() => fetchCatalog(openrouter, 'k'), /HTTP 503/)
  } finally { restore() }
})

test('a 200 with a garbage body yields an empty catalogue, not a crash', async () => {
  const restore = stubFetch(async () => ({
    ok: true,
    status: 200,
    async json() { return { nope: true } },
  }))
  try {
    assert.deepEqual(await fetchCatalog(openrouter, 'k'), [])
  } finally { restore() }
})

test('the 200 path filters and normalises', async () => {
  const restore = stubFetch(async () => ({
    ok: true,
    status: 200,
    async json() {
      return {
        data: [
          { id: 'inclusionai/ling-3.2-flash:free', pricing: { prompt: '0', completion: '0' }, context_length: 128000 },
          { id: 'meta/llama-guard-4', pricing: { prompt: '0', completion: '0' } },
          { id: 'paid/model', pricing: { prompt: '0.5', completion: '1' } },
        ],
      }
    },
  }))
  try {
    const models = await fetchCatalog(openrouter, 'k')
    assert.deepEqual(models.map((model) => model.id), ['inclusionai/ling-3.2-flash:free'])
    assert.equal(models[0].contextWindow, 128000)
  } finally { restore() }
})

test('the request carries the provider identity headers', async () => {
  let seen
  const restore = stubFetch(async (url, init) => {
    seen = { url: String(url), headers: init?.headers }
    return { ok: true, status: 200, async json() { return { data: [] } } }
  })
  try {
    await fetchCatalog(openrouter, 'k')
    assert.equal(seen.url, 'https://openrouter.ai/api/v1/models')
    assert.equal(seen.headers['HTTP-Referer'], 'https://github.com/CyrusAurora/dsh-subscriptions-lite')
    assert.equal(seen.headers.authorization, 'Bearer k')
  } finally { restore() }
})

test('free-api profile runs the image-budget guard before it is returned', async () => {
  const { assembleFreeProfile } = await import('../lib/free-api.js')
  const { assertImageBudget } = await import('../lib/image-budget.js')
  const profile = assembleFreeProfile({ id: 'agnes-free', name: 'Agnes' }, { id: 'pi' })
  assert.equal(profile.provider, 'agnes-free')
  assert.equal(profile.piProvider.id, 'pi')
  assert.equal(assertImageBudget(profile, 'free-api agnes-free'), 786432)
  assert.throws(
    () => assembleFreeProfile({ id: 'agnes-free', name: 'Agnes' }, { id: 'pi' }, { maxRequestImageBytes: 20971520 }),
    /requestImageBudgetCount/,
  )
})
