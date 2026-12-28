/**
 * The original SuperGrok weekly quota, read the same way the old Grok card did:
 * refresh the xAI OAuth token in xai.json, then read the CLI-proxy billing
 * endpoint and the OAuth userinfo email so the quota can be matched to the
 * correct Grok Build account. The same OAuth token also authenticates the
 * official xAI Responses calls for a matched SuperGrok account.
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
  #identityCache
  #refreshing

  constructor(options = {}) {
    this.file = options.file ?? superGrokTokenPath()
    this.fetchImpl = options.fetchImpl ?? postQuotaJson
    this.now = options.now ?? Date.now
    this.ttlMs = options.ttlMs ?? CACHE_MS
    this.identityTtlMs = options.identityTtlMs ?? 5 * 60 * 1000
    this.logger = options.logger
    this.oauth = options.oauth ?? xaiProvider().auth.oauth
    this.#cache = undefined
    this.#identityCache = undefined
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

  /** Whether a usable xAI login file exists, without touching the network. */
  async hasToken() {
    try {
      const token = await this.#load()
      return typeof token?.access === 'string' && token.access !== ''
    } catch {
      return false
    }
  }

  /** Return a currently valid access token, refreshing it once if needed. */
  async accessToken({ signal } = {}) {
    let token = await this.#load()
    if (!token) throw new Error('SuperGrok is not signed in')
    if (this.#needsRefresh(token)) token = await this.#refreshToken(token, signal)
    return token.access
  }

  clearCache() {
    this.#cache = undefined
    this.#identityCache = undefined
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

  /** The xAI login's email, used to match a former Grok SDK account. */
  async identity({ force = false, signal } = {}) {
    const now = this.now()
    if (!force && this.#identityCache !== undefined && now - this.#identityCache.at < this.identityTtlMs) return this.#identityCache.value
    try {
      const token = await this.#load()
      if (!token) throw new Error('not signed in')
      const accessToken = this.#needsRefresh(token) ? (await this.#refreshToken(token, signal)).access : token.access
      const userinfo = await this.fetchImpl(SUPERGROK_USERINFO_URL, {
        method: 'GET',
        headers: { authorization: `Bearer ${accessToken}`, accept: 'application/json' },
        signal,
      })
      const email = typeof userinfo?.email === 'string' ? userinfo.email : undefined
      if (!email) throw new Error('SuperGrok userinfo has no email')
      const value = { available: true, email }
      this.#identityCache = { at: now, value }
      return value
    } catch (error) {
      return { available: false, error: error instanceof Error ? error.message.slice(0, 160) : 'xAI userinfo failed' }
    }
  }

  async read({ force = false, signal } = {}) {
    const now = this.now()
    if (!force && this.#cache !== undefined && now - this.#cache.at < this.ttlMs) return this.#cache.value
    try {
      const accessToken = await this.accessToken({ signal })
      const headers = { authorization: `Bearer ${accessToken}`, accept: 'application/json' }
      const [billing, identity] = await Promise.all([
        this.fetchImpl(SUPERGROK_BILLING_URL, { method: 'GET', headers, signal }),
        this.identity({ force, signal }),
      ])
      if (!identity.available) throw new Error(identity.error || 'SuperGrok userinfo unavailable')
      const value = { available: true, email: identity.email, ...normalizeSuperGrokBilling(billing) }
      this.#cache = { at: now, value }
      return value
    } catch (error) {
      this.logger?.warn?.(`cursor-sdk: SuperGrok quota unavailable: ${error instanceof Error ? error.message : String(error)}`)
      return { available: false, error: error instanceof Error ? error.message.slice(0, 160) : 'quota request failed' }
    }
  }
}
