import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SuperGrokQuotaReader, SUPERGROK_BILLING_URL, SUPERGROK_USERINFO_URL, normalizeSuperGrokBilling } from '../lib/cursor-sdk/supergrok.js'

test('SuperGrok billing response keeps the weekly percentage and reset', () => {
  const value = normalizeSuperGrokBilling({ config: {
    creditUsagePercent: 78,
    currentPeriod: { start: '2026-12-22T14:19:21.662939+00:00', end: '2026-12-29T14:19:21.662939+00:00' },
    used: { val: 7.8 },
    monthlyLimit: { val: 10 },
  } })
  assert.equal(value.weeklyPercent, 78)
  assert.equal(value.periodStart, Date.parse('2026-12-22T14:19:21.662939+00:00'))
  assert.equal(value.periodEnd, Date.parse('2026-12-29T14:19:21.662939+00:00'))
  assert.equal(value.used, 7.8)
  assert.equal(value.limit, 10)
  assert.equal(normalizeSuperGrokBilling({ creditUsagePercent: 12 }).weeklyPercent, 12)
})

test('SuperGrok reader refreshes an expiring xAI token and reads billing plus userinfo', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'supergrok-quota-'))
  const file = join(dir, 'xai.json')
  const clock = 1_000_000
  writeFileSync(file, JSON.stringify({ type: 'oauth', access: 'old-access', refresh: 'old-refresh', expires: clock - 1 }))
  const calls = []
  let refreshed = 0
  const oauth = { async refresh(token) { refreshed += 1; assert.equal(token.refresh, 'old-refresh'); return { access: 'new-access', refresh: 'new-refresh', expires: clock + 3_600_000 } } }
  const fetchImpl = async (url, init) => {
    calls.push({ url, init })
    assert.equal(init.method, 'GET')
    assert.equal(init.headers.authorization, 'Bearer new-access')
    if (url === SUPERGROK_USERINFO_URL) return { email: 'person@example.com' }
    if (url === SUPERGROK_BILLING_URL) return { config: { creditUsagePercent: 44, currentPeriod: { start: '2026-12-22T00:00:00Z', end: '2026-12-29T00:00:00Z' } } }
    throw new Error('unexpected URL')
  }
  const reader = new SuperGrokQuotaReader({ file, fetchImpl, oauth, now: () => clock })
  const value = await reader.read()
  assert.equal(refreshed, 1)
  assert.equal(value.available, true)
  assert.equal(value.email, 'person@example.com')
  assert.equal(value.weeklyPercent, 44)
  assert.equal(value.periodEnd, Date.parse('2026-12-29T00:00:00Z'))
  assert.equal(calls.length, 2)
  const saved = JSON.parse(readFileSync(file, 'utf8'))
  assert.equal(saved.access, 'new-access')
  assert.equal(saved.refresh, 'new-refresh')
  assert.equal(saved.expires, clock + 3_600_000)
  rmSync(dir, { recursive: true, force: true })
})

test('SuperGrok reader reports an error instead of a fake number when no login file exists', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'supergrok-empty-'))
  const reader = new SuperGrokQuotaReader({ file: join(dir, 'missing.json'), fetchImpl: async () => { throw new Error('network should not run') } })
  const value = await reader.read()
  assert.equal(value.available, false)
  assert.match(value.error, /ENOENT|no such file/i)
  rmSync(dir, { recursive: true, force: true })
})

test('concurrent forced reads share one SuperGrok token refresh', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'supergrok-concurrent-'))
  const file = join(dir, 'xai.json')
  const clock = 1_000_000
  writeFileSync(file, JSON.stringify({ type: 'oauth', access: 'old-access', refresh: 'old-refresh', expires: clock - 1 }))
  let markStarted
  let release
  const started = new Promise((resolve) => { markStarted = resolve })
  const gate = new Promise((resolve) => { release = resolve })
  let refreshCalls = 0
  const oauth = { async refresh(token) {
    refreshCalls += 1
    assert.equal(token.refresh, 'old-refresh')
    markStarted()
    await gate
    if (refreshCalls > 1) throw new Error('invalid_grant')
    return { access: 'new-access', refresh: 'new-refresh', expires: clock + 3_600_000 }
  } }
  const fetchImpl = async (url, init) => {
    assert.equal(init.headers.authorization, 'Bearer new-access')
    if (url === SUPERGROK_USERINFO_URL) return { email: 'person@example.com' }
    return { config: { creditUsagePercent: 44, currentPeriod: { start: '2026-12-22T00:00:00Z', end: '2026-12-29T00:00:00Z' } } }
  }
  const reader = new SuperGrokQuotaReader({ file, fetchImpl, oauth, now: () => clock, ttlMs: 0 })
  const first = reader.read({ force: true })
  const second = reader.read({ force: true })
  await started
  await new Promise((resolve) => setTimeout(resolve, 20))
  release()
  const [one, two] = await Promise.all([first, second])
  assert.equal(refreshCalls, 1)
  assert.equal(one.available, true)
  assert.equal(two.available, true)
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).refresh, 'new-refresh')
  rmSync(dir, { recursive: true, force: true })
})
