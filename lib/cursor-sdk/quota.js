/**
 * Read-only per-account quota for the SDK-minted Grok Build user keys.
 *
 * The SDK exposes per-run token usage but no plan-quota method. Cursor's CLI
 * reads its dashboard quota from this Connect-service endpoint, and the user
 * API keys minted by Cursor.auth.login() are accepted by the same endpoint.
 * It is an undocumented dashboard interface, so failures are reported per
 * account and never block model requests. API keys stay in request headers.
 */
import https from 'node:https'

export const QUOTA_URL = 'https://api2.cursor.sh/aiserver.v1.DashboardService/GetCurrentPeriodUsage'
export const EXCHANGE_URL = 'https://api2.cursor.sh/auth/exchange_user_api_key'
export const QUOTA_CACHE_MS = 60 * 1000
const QUOTA_TIMEOUT_MS = 15 * 1000
const MAX_SHARED_WEEKLY_WINDOW_MS = 8 * 24 * 60 * 60 * 1000

function numeric(value) {
  const number = typeof value === 'number' ? value : typeof value === 'string' && value.trim() !== '' ? Number(value) : NaN
  return Number.isFinite(number) ? number : undefined
}

function cycleMs(value) {
  const number = numeric(value)
  if (number === undefined) return undefined
  return number > 0 && number < 1e12 ? Math.round(number * 1000) : Math.round(number)
}

/** Strip the dashboard response down to quota facts safe to send to the browser. */
export function normalizeQuota(raw) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Quota endpoint returned a non-object response')
  }
  const plan = raw.planUsage && typeof raw.planUsage === 'object' ? raw.planUsage : {}
  const result = {
    ...(numeric(plan.totalPercentUsed) !== undefined ? { totalPercentUsed: numeric(plan.totalPercentUsed) } : {}),
    ...(numeric(plan.autoPercentUsed) !== undefined ? { autoPercentUsed: numeric(plan.autoPercentUsed) } : {}),
    ...(numeric(plan.apiPercentUsed) !== undefined ? { apiPercentUsed: numeric(plan.apiPercentUsed) } : {}),
    ...(cycleMs(raw.billingCycleStart) !== undefined ? { billingCycleStart: cycleMs(raw.billingCycleStart) } : {}),
    ...(cycleMs(raw.billingCycleEnd) !== undefined ? { billingCycleEnd: cycleMs(raw.billingCycleEnd) } : {}),
    ...(typeof raw.displayMessage === 'string' && raw.displayMessage.length > 0 ? { displayMessage: raw.displayMessage.slice(0, 300) } : {}),
    ...(raw.enabled === true ? { enabled: true } : {}),
  }
  return result
}

/**
 * The exchanged access token's subject identifies which account system signed
 * us in: former Grok accounts use `grok|...`, Cursor accounts `auth0|...`.
 * This is only used to choose an honest quota presentation, never for access.
 */
export function accountOriginFromToken(accessToken) {
  if (typeof accessToken !== 'string') return undefined
  const encoded = accessToken.split('.')[1]
  if (!encoded) return undefined
  try {
    const payload = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'))
    if (typeof payload?.sub !== 'string') return undefined
    return payload.sub.startsWith('grok|') ? 'grok' : 'cursor'
  } catch {
    return undefined
  }
}

/** The X Subscription has one weekly shared pool; legacy Cursor plans are monthly. */
export function quotaKind(quota) {
  const span = (quota.billingCycleEnd ?? 0) - (quota.billingCycleStart ?? 0)
  return span > 0 && span <= MAX_SHARED_WEEKLY_WINDOW_MS ? 'shared-weekly' : 'cursor-legacy'
}

/** Minimal HTTPS JSON request using Node's own transport (DSH replaces global fetch). */
export function postQuotaJson(url, init = {}) {
  return new Promise((resolve, reject) => {
    const target = new URL(url)
    const signal = init.signal
    const body = init.body === undefined ? undefined : typeof init.body === 'string' ? init.body : JSON.stringify(init.body)
    let settled = false
    const finish = (fn, value) => { if (settled) return; settled = true; fn(value) }
    const request = https.request({
      protocol: target.protocol,
      hostname: target.hostname,
      port: target.port || 443,
      path: target.pathname + target.search,
      method: (init.method ?? (body === undefined ? 'GET' : 'POST')).toUpperCase(),
      headers: {
        ...(init.headers ?? {}),
        ...(body === undefined ? {} : { 'content-length': Buffer.byteLength(body) }),
      },
    }, (response) => {
      const chunks = []
      response.on('data', (chunk) => chunks.push(Buffer.from(chunk)))
      response.on('end', () => {
        if ((response.statusCode ?? 0) < 200 || (response.statusCode ?? 0) >= 300) {
          const error = new Error(`HTTP ${response.statusCode}`)
          error.status = response.statusCode
          finish(reject, error)
          return
        }
        try { finish(resolve, JSON.parse(Buffer.concat(chunks).toString('utf8'))) }
        catch (error) { finish(reject, error) }
      })
      response.on('error', (error) => finish(reject, error))
    })
    request.setTimeout(QUOTA_TIMEOUT_MS, () => request.destroy(new Error('Quota request timed out')))
    request.on('error', (error) => finish(reject, error))
    const abort = () => request.destroy(signal?.reason ?? new Error('Quota request aborted'))
    if (signal?.aborted) abort()
    else signal?.addEventListener('abort', abort, { once: true })
    request.on('close', () => signal?.removeEventListener('abort', abort))
    request.end(body)
  })
}

export class CursorSdkQuotaReader {
  #cache = new Map()

  constructor(options = {}) {
    this.store = options.store
    this.fetchImpl = options.fetchImpl ?? postQuotaJson
    this.now = options.now ?? Date.now
    this.ttlMs = options.ttlMs ?? QUOTA_CACHE_MS
    this.logger = options.logger
    this.superGrok = options.superGrok
  }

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

  async #one(account, { force, signal, superGrok }) {
    const now = this.now()
    const cached = this.#cache.get(account.id)
    if (!force && cached !== undefined && now - cached.at < this.ttlMs) return cached.value

    const email = typeof account.email === 'string' ? account.email.trim().toLowerCase() : ''
    try {
      // Exchange first, as Cursor's own clients do: this both authenticates the
      // dashboard call and identifies whether this is a former Grok or Cursor
      // account. The two account systems do not expose the same quota model.
      const exchanged = await this.#post(EXCHANGE_URL, this.#apiKeyHeaders(account.apiKey), signal)
      const accessToken = exchanged?.accessToken
      if (typeof accessToken !== 'string' || accessToken === '') throw new Error('API-key exchange returned no access token')
      const origin = accountOriginFromToken(accessToken)
      // Email alone is ambiguous now: a former Cursor and a former Grok
      // account can share it. Only a grok| token may use the SuperGrok quota.
      if (origin === 'grok' && email !== '' && superGrok?.available && typeof superGrok.email === 'string' && superGrok.email.trim().toLowerCase() === email) {
        const value = {
          id: account.id,
          ...(account.email ? { email: account.email } : {}),
          available: true,
          kind: 'supergrok',
          ...(Number.isFinite(superGrok.weeklyPercent) ? { totalPercentUsed: superGrok.weeklyPercent } : {}),
          ...(Number.isFinite(superGrok.periodStart) ? { billingCycleStart: superGrok.periodStart } : {}),
          ...(Number.isFinite(superGrok.periodEnd) ? { billingCycleEnd: superGrok.periodEnd } : {}),
        }
        this.#cache.set(account.id, { at: now, value })
        return value
      }
      const raw = await this.#post(QUOTA_URL, this.#accessTokenHeaders(accessToken), signal)
      const quota = normalizeQuota(raw)
      const kind = quotaKind(quota)
      // Former Grok accounts use the X Subscription's shared weekly pool. If
      // this endpoint only has a monthly legacy placeholder for such an account,
      // do not present its zeros as the user's quota.
      if (origin === 'grok' && kind === 'cursor-legacy' && quota.enabled !== true) {
        const value = {
          id: account.id,
          ...(account.email ? { email: account.email } : {}),
          available: false,
          kind: 'grok',
          reason: 'grok-subscription',
        }
        this.#cache.set(account.id, { at: now, value })
        return value
      }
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

  /** Return quota for every stored account; one account's failure never blocks another. */
  async read({ force = false, signal } = {}) {
    signal?.throwIfAborted?.()
    const credential = await this.store.read()
    if (credential === undefined || credential.accounts.length === 0) {
      return { fetchedAt: this.now(), accounts: [] }
    }
    let superGrok
    if (this.superGrok) {
      try { superGrok = await this.superGrok.read({ force, signal }) }
      catch (error) { this.logger?.warn?.(`cursor-sdk: SuperGrok quota unavailable: ${error instanceof Error ? error.message : String(error)}`) }
    }
    const accounts = await Promise.all(credential.accounts.map((account) => this.#one(account, { force, signal, superGrok })))
    return { fetchedAt: this.now(), accounts }
  }
}
