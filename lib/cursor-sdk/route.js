/**
 * Decide which upstream serves the active Grok Build SDK account.
 *
 * Cursor-origin accounts use Cursor's included usage through the official SDK.
 * Former Grok accounts whose email matches the saved xAI OAuth login use the
 * SuperGrok subscription through xAI's Responses API. If a saved xAI login is
 * present but unusable, fail loudly instead of silently spending Cursor's
 * separate included usage.
 */
import { EXCHANGE_URL, accountOriginFromToken, postQuotaJson } from './cursor-api.js'

export const ROUTE_CACHE_MS = 60 * 1000

function normalizeEmail(value) {
  return typeof value === 'string' ? value.trim().toLowerCase() : ''
}

export class AccountRouteResolver {
  #cache = new Map()

  constructor(options = {}) {
    this.superGrok = options.superGrok
    this.fetchImpl = options.fetchImpl ?? postQuotaJson
    this.now = options.now ?? Date.now
    this.ttlMs = options.ttlMs ?? ROUTE_CACHE_MS
    this.logger = options.logger
  }

  invalidate(accountId) {
    if (accountId === undefined) this.#cache.clear()
    else this.#cache.delete(accountId)
  }

  async #exchange(apiKey, signal) {
    const headers = {
      authorization: `Bearer ${apiKey}`,
      accept: 'application/json',
      'content-type': 'application/json',
    }
    const attempt = () => this.fetchImpl(EXCHANGE_URL, { method: 'POST', headers, body: '{}', signal })
    try {
      return await attempt()
    } catch (error) {
      const status = Number(error?.status)
      const transient = !Number.isFinite(status) || status === 408 || status === 429 || status >= 500
      if (signal?.aborted || !transient) throw error
      return await attempt()
    }
  }

  async resolve(account, { force = false, signal } = {}) {
    if (!account || typeof account.apiKey !== 'string' || account.apiKey === '') {
      return { backend: 'cursor-sdk', origin: undefined }
    }
    const now = this.now()
    const cached = this.#cache.get(account.id)
    if (!force && cached !== undefined && cached.apiKey === account.apiKey && cached.email === account.email
      && now - cached.at < this.ttlMs) return cached.value

    const exchanged = await this.#exchange(account.apiKey, signal)
    const accessToken = exchanged?.accessToken
    if (typeof accessToken !== 'string' || accessToken === '') throw new Error('API-key exchange returned no access token')
    const origin = accountOriginFromToken(accessToken)
    let value = { backend: 'cursor-sdk', origin, accessToken }
    if (origin === 'grok' && this.superGrok !== undefined) {
      const hasToken = typeof this.superGrok.hasToken === 'function' ? await this.superGrok.hasToken() : false
      if (hasToken === true) {
        const identity = await this.superGrok.identity({ force, signal })
        const email = normalizeEmail(account.email)
        if (!identity?.available) {
          value = {
            backend: 'error', origin, code: 'INVALID_CREDENTIAL',
            error: `SuperGrok xAI sign-in unavailable: ${identity?.error ?? 'unknown error'}`,
          }
        } else if (email !== '' && normalizeEmail(identity.email) === email) {
          value = { backend: 'supergrok', origin, accessToken }
        } else {
          value = {
            backend: 'error', origin, code: 'AUTH',
            error: `SuperGrok xAI login (${identity.email}) does not match this account (${account.email || 'no email'})`,
          }
        }
      }
    }
    this.#cache.set(account.id, { at: now, apiKey: account.apiKey, email: account.email, value })
    return value
  }
}
