import test from 'node:test'
import assert from 'node:assert/strict'
import { CursorSdkQuotaReader, QUOTA_URL, normalizeQuota } from '../lib/cursor-sdk/quota.js'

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

test('quota reader fetches every account separately, caches successes and preserves partial failures', async () => {
  const calls = []
  let clock = 1_000
  const store = { read: async () => ({ type: 'sdk', activeId: 'a', accounts: [
    { id: 'a', email: 'a@example.com', apiKey: 'key-a' },
    { id: 'b', email: 'b@example.com', apiKey: 'key-b' },
  ] }) }
  const fetchImpl = async (url, init) => {
    calls.push({ url, init })
    const account = init.headers.authorization === 'Bearer key-a' ? 'a' : 'b'
    if (account === 'b' && calls.length > 2) throw new Error('HTTP 401')
    return { planUsage: { totalPercentUsed: account === 'a' ? 58 : 12, autoPercentUsed: 21, apiPercentUsed: account === 'a' ? 100 : 0 }, billingCycleEnd: '1800153211000' }
  }
  const reader = new CursorSdkQuotaReader({ store, fetchImpl, now: () => clock, ttlMs: 60_000 })
  const first = await reader.read()
  assert.equal(calls.length, 2)
  assert.equal(calls[0].url, QUOTA_URL)
  assert.equal(calls[0].init.method, 'POST')
  assert.equal(calls[0].init.headers.authorization, 'Bearer key-a')
  assert.equal(calls[1].init.headers.authorization, 'Bearer key-b')
  assert.equal(first.accounts.find((entry) => entry.id === 'a').totalPercentUsed, 58)
  assert.equal(first.accounts.find((entry) => entry.id === 'b').totalPercentUsed, 12)
  assert.equal(first.accounts.find((entry) => entry.id === 'a').billingCycleEnd, 1800153211000)
  assert.equal(JSON.stringify(first).includes('key-a'), false)

  clock += 1_000
  const cached = await reader.read()
  assert.equal(calls.length, 2)
  assert.equal(cached.accounts[0].totalPercentUsed, 58)

  const forced = await reader.read({ force: true })
  assert.equal(calls.length, 4)
  assert.equal(forced.accounts.find((entry) => entry.id === 'b').available, false)
  assert.equal(forced.accounts.find((entry) => entry.id === 'b').error, 'HTTP 401')
  assert.equal(forced.accounts.find((entry) => entry.id === 'a').available, true)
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
