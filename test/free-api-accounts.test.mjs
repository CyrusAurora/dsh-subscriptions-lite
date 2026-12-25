import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { register } from 'node:module'

register('./stub-loader.mjs', import.meta.url)

const { apply, PROVIDERS } = await import('../lib/free-api.js')
const { controllers } = await import('../lib/state.js')

test('OpenRouter and Agnes key stores add, select, remove, and persist multiple masked accounts', async () => {
  const home = mkdtempSync(join(tmpdir(), 'free-api-accounts-'))
  process.env.DSH_HOME = home
  const saved = new Map()
  const credentials = {
    async resolve(ref) { return saved.has(ref) ? { value: saved.get(ref) } : undefined },
    async set(ref, value) { saved.set(ref, value) },
    async unset(ref) { saved.delete(ref) },
  }
  const ctx = {
    credentials,
    llm: { registerAdapter: () => () => {} },
    get: () => undefined,
    effect: () => {},
    logger: { warn() {}, error() {} },
  }
  const originalFetch = globalThis.fetch
  let lastAuthorization
  globalThis.fetch = async (url, init) => {
    lastAuthorization = init?.headers?.authorization
    const data = String(url).includes('openrouter.ai')
      ? [{ id: 'inclusionai/ling-3.2-flash:free', pricing: { prompt: '0', completion: '0' } }]
      : [{ id: 'agnes-3.0-flash' }]
    return new Response(JSON.stringify(data), { status: 200, headers: { 'content-type': 'application/json' } })
  }
  try {
    saved.set('OPENROUTER_API_KEY', 'sk-legacy')
    apply(ctx)
    const controller = controllers.freeApi
    assert.ok(controller)
    await controller.refreshAll()
    let rows = await controller.state()
    let openrouter = rows.find((row) => row.id === 'openrouter-free')
    assert.equal(openrouter.configured, true)
    assert.deepEqual(openrouter.accounts.map((account) => [account.id, account.label, account.active]), [['primary', 'Key 1', true]])
    assert.equal(JSON.stringify(openrouter).includes('sk-legacy'), false)

    await controller.addAccount('openrouter-free', { key: 'sk-second', label: 'Second' })
    assert.equal(lastAuthorization, 'Bearer sk-second')
    rows = await controller.state()
    openrouter = rows.find((row) => row.id === 'openrouter-free')
    assert.equal(openrouter.accounts.length, 2)
    assert.equal(openrouter.accounts.find((account) => account.active).label, 'Second')
    assert.equal(openrouter.configured, true)
    const second = openrouter.accounts.find((account) => account.active)
    const first = openrouter.accounts.find((account) => !account.active)
    assert.equal(JSON.stringify(openrouter).includes('sk-second'), false)

    await controller.selectAccount('openrouter-free', first.id)
    assert.equal(lastAuthorization, 'Bearer sk-legacy')
    rows = await controller.state()
    assert.equal(rows.find((row) => row.id === 'openrouter-free').accounts.find((account) => account.active).id, first.id)

    await controller.removeAccount('openrouter-free', first.id)
    rows = await controller.state()
    openrouter = rows.find((row) => row.id === 'openrouter-free')
    assert.deepEqual(openrouter.accounts.map((account) => [account.id, account.active]), [[second.id, true]])
    await controller.removeAccount('openrouter-free', second.id)
    rows = await controller.state()
    assert.equal(rows.find((row) => row.id === 'openrouter-free').configured, false)
    assert.equal(saved.has('OPENROUTER_API_KEY'), false)
    assert.deepEqual(PROVIDERS.map((entry) => entry.id), ['agnes-free', 'openrouter-free'])
  } finally {
    globalThis.fetch = originalFetch
    rmSync(home, { recursive: true, force: true })
  }
})
