import test from 'node:test'
import assert from 'node:assert/strict'
import { AccountRouteResolver } from '../lib/cursor-sdk/route.js'
import { EXCHANGE_URL } from '../lib/cursor-sdk/cursor-api.js'

function tokenFor(sub) {
  return ['e30', Buffer.from(JSON.stringify({ sub })).toString('base64url'), 'sig'].join('.')
}

function grokStub(overrides = {}) {
  return {
    hasToken: async () => true,
    identity: async () => ({ available: true, email: 'g@example.com' }),
    ...overrides,
  }
}

test('Cursor-origin accounts route to the SDK', async () => {
  const calls = []
  const resolver = new AccountRouteResolver({
    superGrok: grokStub(),
    fetchImpl: async (url, init) => {
      calls.push({ url, init })
      return { accessToken: tokenFor('auth0|user_c') }
    },
  })
  const decision = await resolver.resolve({ id: 'c', email: 'c@example.com', apiKey: 'key-c' })
  assert.equal(decision.backend, 'cursor-sdk')
  assert.equal(decision.origin, 'cursor')
  assert.equal(calls.length, 1)
  assert.equal(calls[0].url, EXCHANGE_URL)
  assert.equal(calls[0].init.headers.authorization, 'Bearer key-c')
})

test('Grok accounts without a saved xAI login keep the legacy SDK route', async () => {
  let identityCalls = 0
  const resolver = new AccountRouteResolver({
    superGrok: grokStub({ hasToken: async () => false, identity: async () => { identityCalls += 1; return { available: true, email: 'g@example.com' } } }),
    fetchImpl: async () => ({ accessToken: tokenFor('grok|user_g') }),
  })
  const decision = await resolver.resolve({ id: 'g', email: 'g@example.com', apiKey: 'key-g' })
  assert.equal(decision.backend, 'cursor-sdk')
  assert.equal(identityCalls, 0)
})

test('a Grok account matched to the saved xAI login routes to SuperGrok', async () => {
  const resolver = new AccountRouteResolver({
    superGrok: grokStub(),
    fetchImpl: async () => ({ accessToken: tokenFor('grok|user_g') }),
  })
  const decision = await resolver.resolve({ id: 'g', email: 'G@Example.com', apiKey: 'key-g' })
  assert.equal(decision.backend, 'supergrok')
  assert.equal(decision.origin, 'grok')
})

test('a broken or mismatched saved xAI login fails instead of silently using Cursor usage', async () => {
  const broken = new AccountRouteResolver({
    superGrok: grokStub({ identity: async () => ({ available: false, error: 'invalid_grant' }) }),
    fetchImpl: async () => ({ accessToken: tokenFor('grok|user_g') }),
  })
  const first = await broken.resolve({ id: 'g', email: 'g@example.com', apiKey: 'key-g' })
  assert.equal(first.backend, 'error')
  assert.match(first.error, /invalid_grant/)
  assert.equal(first.code, 'INVALID_CREDENTIAL')

  const other = new AccountRouteResolver({
    superGrok: grokStub({ identity: async () => ({ available: true, email: 'other@example.com' }) }),
    fetchImpl: async () => ({ accessToken: tokenFor('grok|user_g') }),
  })
  const second = await other.resolve({ id: 'g', email: 'g@example.com', apiKey: 'key-g' })
  assert.equal(second.backend, 'error')
  assert.equal(second.code, 'AUTH')
  assert.match(second.error, /does not match/)
})

test('route decisions are cached per account and can be invalidated or forced', async () => {
  let exchanges = 0
  const resolver = new AccountRouteResolver({
    superGrok: grokStub(),
    now: () => 1_000,
    fetchImpl: async () => { exchanges += 1; return { accessToken: tokenFor('grok|user_g') } },
  })
  const account = { id: 'g', email: 'g@example.com', apiKey: 'key-g' }
  await resolver.resolve(account)
  await resolver.resolve(account)
  assert.equal(exchanges, 1)
  await resolver.resolve(account, { force: true })
  assert.equal(exchanges, 2)
  resolver.invalidate('g')
  await resolver.resolve(account)
  assert.equal(exchanges, 3)
})
