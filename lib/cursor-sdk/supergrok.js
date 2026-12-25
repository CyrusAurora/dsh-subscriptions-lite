/**
 * The original SuperGrok weekly quota, read the same way the old Grok card did:
 * refresh the xAI OAuth token in xai.json, then read the CLI-proxy billing
 * endpoint and the OAuth userinfo email so the quota can be matched to the
 * correct Grok Build account. Nothing here is used for model inference.
 */
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { xaiProvider } from '@earendil-works/pi-ai/providers/xai'
import { postQuotaJson } from './quota.js'

export const SUPERGROK_BILLING_URL = 'https://cli-chat-proxy.grok.com/v1/billing?format=credits'
export const SUPERGROK_USERINFO_URL = 'https://auth.x.ai/oauth2/userinfo'
const REFRESH_SKEW_MS = 5 * 60 * 1000
const CACHE_MS = 60 * 1000

function valueOf(entry) { return entry && typeof entry === 'object' ? entry.val : entry }
function finite(value) { const number = Number(value); return Number.isFinite(number) ? number : undefined }

export function normalizeSuperGrokBilling(raw) {
  const config = raw?.config && typeof raw.config === 'object' ? raw.config : raw ?? {}
  const used = finite(valueOf(config.used))
  const limit = finite(valueOf(config.monthlyLimit))
  const direct = finite(config.creditUsagePercent)
  const percent = direct ?? (used !== undefined && limit !== undefined && limit > 0 ? used / limit * 100 : undefined)
  if (percent === undefined) throw new Error('SuperGrok billing response has no usage percentage')
  const period = config.currentPeriod && typeof config.currentPeriod === 'object' ? config.currentPeriod : {}
  const start = Date.parse(period.start ?? config.billingPeriodStart ?? '')
  const end = Date.parse(period.end ?? config.billingPeriodEnd ?? '')
  return {
    weeklyPercent: percent,
    ...(Number.isFinite(start) ? { periodStart: start } : {}),
    ...(Number.isFinite(end) ? { periodEnd: end } : {}),
    ...(used !== undefined ? { used } : {}),
    ...(limit !== undefined ? { limit } : {}),
  }
}

export function superGrokTokenPath(env = process.env, home = homedir()) {
  return join(env.DSH_HOME || join(home, '.dsh'), 'subscriptions-lite', 'xai.json')
}

export class SuperGrokQuotaReader {
  #cache
  #refreshing

  constructor(options = {}) {
    this.file = options.file ?? superGrokTokenPath()
    this.fetchImpl = options.fetchImpl ?? postQuotaJson
    this.now = options.now ?? Date.now
    this.ttlMs = options.ttlMs ?? CACHE_MS
    this.logger = options.logger
    this.oauth = options.oauth ?? xaiProvider().auth.oauth
    this.#cache = undefined
  }

  async #load() {
    const raw = JSON.parse(await readFile(this.file, 'utf8'))
    if (typeof raw?.access !== 'string' || raw.access === '') return undefined
    const expires = Number(raw.expires ?? raw.expiresAt ?? 0) || undefined
    return { ...raw, expires, expiresAt: expires }
  }

  async #save(token) {
    const file = this.file
    await mkdir(dirname(file), { recursive: true, mode: 0o700 })
    await writeFile(file, JSON.stringify(token), { mode: 0o600 })
  }

  #needsRefresh(token) {
    return !token.expires || token.expires - this.now() < REFRESH_SKEW_MS
  }

  /** One refresh at a time: xAI rotates the refresh token, so duplicates break sign-in. */
  async #refreshToken(token, signal) {
    if (this.#refreshing) return this.#refreshing
    const attempt = (async () => {
      const latest = await this.#load()
      const base = latest ?? token
      if (!base) throw new Error('not signed in')
      if (!this.#needsRefresh(base)) return base
      const next = await this.oauth.refresh(base, signal ?? AbortSignal.timeout(20_000))
      const merged = { ...base, ...next, expires: next.expires ?? next.expiresAt ?? base.expires }
      merged.expiresAt = merged.expires
      await this.#save(merged)
      return merged
    })()
    const running = attempt.finally(() => { if (this.#refreshing === running) this.#refreshing = undefined })
    this.#refreshing = running
    return running
  }

  async read({ force = false, signal } = {}) {
    const now = this.now()
    if (!force && this.#cache !== undefined && now - this.#cache.at < this.ttlMs) return this.#cache.value
    try {
      let token = await this.#load()
      if (!token) throw new Error('not signed in')
      if (this.#needsRefresh(token)) token = await this.#refreshToken(token, signal)
      const headers = { authorization: `Bearer ${token.access}`, accept: 'application/json' }
      const [billing, userinfo] = await Promise.all([
        this.fetchImpl(SUPERGROK_BILLING_URL, { method: 'GET', headers, signal }),
        this.fetchImpl(SUPERGROK_USERINFO_URL, { method: 'GET', headers, signal }),
      ])
      const email = typeof userinfo?.email === 'string' ? userinfo.email : undefined
      if (!email) throw new Error('SuperGrok userinfo has no email')
      const value = { available: true, email, ...normalizeSuperGrokBilling(billing) }
      this.#cache = { at: now, value }
      return value
    } catch (error) {
      this.logger?.warn?.(`cursor-sdk: SuperGrok quota unavailable: ${error instanceof Error ? error.message : String(error)}`)
      return { available: false, error: error instanceof Error ? error.message.slice(0, 160) : 'quota request failed' }
    }
  }
}
