/**
 * Read-only per-account quota for the SDK-minted Grok Build user keys.
 *
 * The SDK exposes per-run token usage but no plan-quota method. Cursor's CLI
 * reads its dashboard quota from this Connect-service endpoint, and the user
 * API keys minted by Cursor.auth.login() are accepted by the same endpoint.
 * It is an undocumented dashboard interface, so failures are reported per
 * account and never block model requests. API keys stay in request headers.
 */
import { EXCHANGE_URL, QUOTA_URL, QUOTA_CACHE_MS, accountOriginFromToken, normalizeQuota, postQuotaJson, quotaKind } from './cursor-api.js'

export { EXCHANGE_URL, QUOTA_URL, accountOriginFromToken, normalizeQuota, postQuotaJson, quotaKind }

export class CursorSdkQuotaReader {
  #cache = new Map()

  constructor(options = {}) {
    this.store = options.store
    this.fetchImpl = options.fetchImpl ?? postQuotaJson
    this.now = options.now ?? Date.now
    this.ttlMs = options.ttlMs ?? QUOTA_CACHE_MS
    this.logger = options.logger
  }

  clearCache() { this.#cache.clear() }

  #apiKeyHeaders(apiKey) {
    return {
      authorization: `Bearer ${apiKey}`,
      accept: 'application/json',
      'content-type': 'application/json',
    }
  }

  #accessTokenHeaders(accessToken) {
    return {
      authorization: `Bearer ${accessToken}`,
      accept: 'application/json',
      'content-type': 'application/json',
      'connect-protocol-version': '1',
      'x-cursor-client-type': 'cli',
    }
  }

  async #post(url, headers, signal) {
    const attempt = () => this.fetchImpl(url, { method: 'POST', headers, body: '{}', signal })
    try {
      return await attempt()
    } catch (error) {
      const status = Number(error?.status)
      const transient = !Number.isFinite(status) || status === 408 || status === 429 || status >= 500
      if (signal?.aborted || !transient) throw error
      return await attempt()
    }
  }

  async #one(account, { force, signal } = {}) {
    const now = this.now()
    const cached = this.#cache.get(account.id)
    if (!force && cached !== undefined && now - cached.at < this.ttlMs) return cached.value
    try {
      const exchanged = await this.#post(EXCHANGE_URL, this.#apiKeyHeaders(account.apiKey), signal)
      const accessToken = exchanged?.accessToken
      if (typeof accessToken !== 'string' || accessToken === '') throw new Error('API-key exchange returned no access token')
      const raw = await this.#post(QUOTA_URL, this.#accessTokenHeaders(accessToken), signal)
      const quota = normalizeQuota(raw)
      const kind = quotaKind(quota)
      const value = {
        id: account.id,
        ...(account.email ? { email: account.email } : {}),
        available: true,
        kind,
        ...quota,
      }
      this.#cache.set(account.id, { at: now, value })
      return value
    } catch (error) {
      this.logger?.warn?.(`cursor-sdk: quota unavailable for an account: ${error instanceof Error ? error.message : String(error)}`)
      return {
        id: account.id,
        ...(account.email ? { email: account.email } : {}),
        available: false,
        error: error instanceof Error ? error.message.slice(0, 160) : 'quota request failed',
      }
    }
  }

  async read({ force = false, signal } = {}) {
    signal?.throwIfAborted?.()
    const credential = await this.store.read()
    if (credential === undefined || credential.accounts.length === 0) {
      return { fetchedAt: this.now(), accounts: [] }
    }
    const accounts = await Promise.all(credential.accounts.map((account) => this.#one(account, { force, signal })))
    return { fetchedAt: this.now(), accounts }
  }
}
