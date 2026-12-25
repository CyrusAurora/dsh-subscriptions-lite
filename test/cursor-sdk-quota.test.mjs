import test from 'node:test'
import assert from 'node:assert/strict'
import { CursorSdkQuotaReader, EXCHANGE_URL, QUOTA_URL, accountOriginFromToken, normalizeQuota, quotaKind } from '../lib/cursor-sdk/quota.js'

function tokenFor(sub) {
  return ['e30', Buffer.from(JSON.stringify({ sub })).toString('base64url'), 'sig'].join('.')
}

test('quota response is normalized to per-account use percentages and cycle times', () => {
  const quota = normalizeQuota({
    billingCycleStart: '1797296696196',
    billingCycleEnd: 1800153211000,
    enabled: true,
    displayMessage: 'You have used 58% of your included usage',
    autoBucketModels: ['x'],
    spendLimitUsage: { individualLimit: 0 },
    planUsage: { totalSpend: 5748, includedSpend: 2000, totalPercentUsed: 58.060606, autoPercentUsed: 21.444, apiPercentUsed: 100 },
  })
  assert.deepEqual(quota, {
    totalPercentUsed: 58.060606,
    autoPercentUsed: 21.444,
    apiPercentUsed: 100,
    billingCycleStart: 1797296696196,
    billingCycleEnd: 1800153211000,
    displayMessage: 'You have used 58% of your included usage',
    enabled: true,
  })
  assert.equal('autoBucketModels' in quota, false)
  assert.throws(() => normalizeQuota([]), /non-object/)
})

test('exchange-token subject and cycle length classify the account systems and quota model', () => {
  assert.equal(accountOriginFromToken(tokenFor('grok|user_1')), 'grok')
  assert.equal(accountOriginFromToken(tokenFor('auth0|user_2')), 'cursor')
  assert.equal(accountOriginFromToken('not-a-jwt'), undefined)
  assert.equal(quotaKind({ billingCycleStart: 0, billingCycleEnd: 7 * 86400000 }), 'shared-weekly')
  assert.equal(quotaKind({ billingCycleStart: 0, billingCycleEnd: 31 * 86400000 }), 'cursor-legacy')
})

test('Grok accounts do not present Cursor legacy placeholder zeros as their quota', async () => {
  const calls = []
  const store = { read: async () => ({ accounts: [{ id: 'grok', email: 'g@example.com', apiKey: 'key-grok' }] }) }
  const fetchImpl = async (url, init) => {
    calls.push({ url, init })
    if (url === EXCHANGE_URL) return { accessToken: tokenFor('grok|user_g') }
    return { billingCycleStart: '1797296696196', billingCycleEnd: '1799975096196', planUsage: { totalPercentUsed: 0, autoPercentUsed: 0, apiPercentUsed: 0 } }
  }
  const reader = new CursorSdkQuotaReader({ store, fetchImpl, ttlMs: 60_000 })
  const result = await reader.read()
  assert.equal(calls.length, 2)
  assert.equal(calls[0].url, EXCHANGE_URL)
  assert.equal(calls[0].init.headers.authorization, 'Bearer key-grok')
  assert.equal(calls[1].url, QUOTA_URL)
  assert.equal(calls[1].init.headers.authorization, `Bearer ${tokenFor('grok|user_g')}`)
  const quota = result.accounts[0]
  assert.equal(quota.kind, 'grok')
  assert.equal(quota.available, false)
  assert.equal(quota.reason, 'grok-subscription')
  assert.equal('totalPercentUsed' in quota, false)
  assert.equal(JSON.stringify(result).includes('key-grok'), false)
})

test('legacy Cursor and shared-weekly accounts are labelled separately', async () => {
  const store = { read: async () => ({ accounts: [
    { id: 'legacy', email: 'legacy@example.com', apiKey: 'key-legacy' },
    { id: 'weekly', email: 'weekly@example.com', apiKey: 'key-weekly' },
  ] }) }
  const fetchImpl = async (url, init) => {
    if (url === EXCHANGE_URL) {
      const which = init.headers.authorization.includes('legacy') ? 'legacy' : 'weekly'
      return { accessToken: tokenFor(`auth0|${which}`) }
    }
    if (init.headers.authorization.includes(tokenFor('auth0|legacy').split('.')[1])) {
      return { enabled: true, billingCycleStart: '1797474811000', billingCycleEnd: '1800153211000', planUsage: { totalPercentUsed: 58, autoPercentUsed: 21, apiPercentUsed: 100 } }
    }
    return { billingCycleStart: '1797296696196', billingCycleEnd: 1797296696196 + 7 * 86400000, planUsage: { totalPercentUsed: 30, autoPercentUsed: 30, apiPercentUsed: 0 } }
  }
  const reader = new CursorSdkQuotaReader({ store, fetchImpl, ttlMs: 60_000 })
  const result = await reader.read()
  const legacy = result.accounts.find((entry) => entry.id === 'legacy')
  const weekly = result.accounts.find((entry) => entry.id === 'weekly')
  assert.equal(legacy.kind, 'cursor-legacy')
  assert.equal(legacy.available, true)
  assert.equal(legacy.apiPercentUsed, 100)
  assert.equal(weekly.kind, 'shared-weekly')
  assert.equal(weekly.totalPercentUsed, 30)
})

test('quota reader caches successes and preserves a single account failure without failing the other', async () => {
  const calls = []
  let clock = 1_000
  const store = { read: async () => ({ type: 'sdk', activeId: 'a', accounts: [
    { id: 'a', email: 'a@example.com', apiKey: 'key-a' },
    { id: 'b', email: 'b@example.com', apiKey: 'key-b' },
  ] }) }
  let failB = false
  const fetchImpl = async (url, init) => {
    calls.push({ url, init })
    const which = init.headers.authorization.includes('key-a') || init.headers.authorization.includes(tokenFor('auth0|a').split('.')[1]) ? 'a' : 'b'
    if (which === 'b' && failB) {
      const error = new Error('HTTP 401')
      error.status = 401
      throw error
    }
    if (url === EXCHANGE_URL) return { accessToken: tokenFor(`auth0|${which}`) }
    return { enabled: true, billingCycleStart: '1797296696196', billingCycleEnd: '1800153211000', planUsage: { totalPercentUsed: which === 'a' ? 58 : 12, autoPercentUsed: 21, apiPercentUsed: which === 'a' ? 100 : 0 } }
  }
  const reader = new CursorSdkQuotaReader({ store, fetchImpl, now: () => clock, ttlMs: 60_000 })
  const first = await reader.read()
  assert.equal(calls.length, 4)
  assert.equal(first.accounts.find((entry) => entry.id === 'a').totalPercentUsed, 58)
  assert.equal(first.accounts.find((entry) => entry.id === 'b').totalPercentUsed, 12)

  clock += 1_000
  await reader.read()
  assert.equal(calls.length, 4)

  failB = true
  const forced = await reader.read({ force: true })
  assert.equal(forced.accounts.find((entry) => entry.id === 'b').available, false)
  assert.equal(forced.accounts.find((entry) => entry.id === 'b').error, 'HTTP 401')
  assert.equal(forced.accounts.find((entry) => entry.id === 'a').available, true)
})

test('a transient network failure is retried once; a permanent failure is not', async () => {
  let attempts = 0
  const store = { read: async () => ({ accounts: [{ id: 'a', email: 'a@example.com', apiKey: 'key-a' }] }) }
  const fetchImpl = async (url) => {
    attempts += 1
    if (url === EXCHANGE_URL) {
      if (attempts === 1) throw new Error('socket disconnected')
      return { accessToken: tokenFor('auth0|a') }
    }
    return { enabled: true, billingCycleStart: '1797296696196', billingCycleEnd: '1800153211000', planUsage: { totalPercentUsed: 15, autoPercentUsed: 15, apiPercentUsed: 0 } }
  }
  const value = await new CursorSdkQuotaReader({ store, fetchImpl }).read()
  assert.equal(attempts, 3)
  assert.equal(value.accounts[0].available, true)
})

test('a SuperGrok login matched by email supplies the Grok account quota without Cursor placeholder calls', async () => {
  const calls = []
  const store = { read: async () => ({ accounts: [
    { id: 'g', email: 'G@Example.com', apiKey: 'key-g' },
    { id: 'c', email: 'c@example.com', apiKey: 'key-c' },
  ] }) }
  const superGrok = { read: async () => ({ available: true, email: 'g@example.com', weeklyPercent: 78, periodStart: 1000, periodEnd: 2000 }) }
  const fetchImpl = async (url, init) => {
    calls.push({ url, authorization: init.headers.authorization })
    if (url === EXCHANGE_URL) {
      return { accessToken: tokenFor(init.headers.authorization.includes('key-g') ? 'grok|g' : 'auth0|c') }
    }
    return { enabled: true, billingCycleStart: '1797296696196', billingCycleEnd: '1800153211000', planUsage: { totalPercentUsed: 58, autoPercentUsed: 21, apiPercentUsed: 100 } }
  }
  const reader = new CursorSdkQuotaReader({ store, fetchImpl, superGrok, ttlMs: 0 })
  const result = await reader.read()
  const grok = result.accounts.find((entry) => entry.id === 'g')
  assert.equal(grok.kind, 'supergrok')
  assert.equal(grok.available, true)
  assert.equal(grok.totalPercentUsed, 78)
  assert.equal(grok.billingCycleEnd, 2000)
  assert.equal(result.accounts.find((entry) => entry.id === 'c').kind, 'cursor-legacy')
  assert.equal(calls.filter((call) => call.url === EXCHANGE_URL).length, 2)
  assert.equal(calls.filter((call) => call.url === QUOTA_URL).length, 1)
})

test('the same email on Cursor and Grok origins does not turn the Cursor account into SuperGrok', async () => {
  const calls = []
  const store = { read: async () => ({ accounts: [
    { id: 'g', email: 'same@example.com', apiKey: 'key-g' },
    { id: 'c', email: 'same@example.com', apiKey: 'key-c' },
  ] }) }
  const superGrok = { read: async () => ({ available: true, email: 'same@example.com', weeklyPercent: 78, periodStart: 1000, periodEnd: 2000 }) }
  const fetchImpl = async (url, init) => {
    calls.push({ url, authorization: init.headers.authorization })
    if (url === EXCHANGE_URL) {
      return { accessToken: tokenFor(init.headers.authorization.includes('key-g') ? 'grok|g' : 'auth0|c') }
    }
    return { enabled: true, billingCycleStart: '1797296696196', billingCycleEnd: '1800153211000', planUsage: { totalPercentUsed: 58, autoPercentUsed: 21, apiPercentUsed: 100 } }
  }
  const reader = new CursorSdkQuotaReader({ store, fetchImpl, superGrok, ttlMs: 0 })
  const result = await reader.read()
  const grok = result.accounts.find((entry) => entry.id === 'g')
  const cursor = result.accounts.find((entry) => entry.id === 'c')
  assert.equal(grok.kind, 'supergrok')
  assert.equal(grok.totalPercentUsed, 78)
  assert.equal(cursor.kind, 'cursor-legacy')
  assert.equal(cursor.available, true)
  assert.equal(cursor.apiPercentUsed, 100)
  assert.equal(calls.filter((call) => call.url === QUOTA_URL).length, 1)
  assert.equal(calls.find((call) => call.url === QUOTA_URL).authorization, `Bearer ${tokenFor('auth0|c')}`)
})


test('quota reader returns no rows without credentials and does not call the network', async () => {
  let called = 0
  const reader = new CursorSdkQuotaReader({
    store: { read: async () => undefined },
    fetchImpl: async () => { called += 1; return {} },
  })
  const result = await reader.read()
  assert.deepEqual(result.accounts, [])
  assert.equal(called, 0)
})
