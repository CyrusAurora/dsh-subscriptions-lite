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
export const QUOTA_CACHE_MS = 60 * 1000
const QUOTA_TIMEOUT_MS = 15 * 1000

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

/** Minimal HTTPS JSON POST using Node's own transport (DSH replaces global fetch). */
export function postQuotaJson(url, init = {}) {
  return new Promise((resolve, reject) => {
    const target = new URL(url)
    const signal = init.signal
    const body = init.body ?? '{}'
    let settled = false
    const finish = (fn, value) => { if (settled) return; settled = true; fn(value) }
    const request = https.request({
      protocol: target.protocol,
      hostname: target.hostname,
      port: target.port || 443,
      path: target.pathname + target.search,
      method: 'POST',
      headers: {
        ...(init.headers ?? {}),
        accept: 'application/json',
        'content-type': 'application/json',
        'connect-protocol-version': '1',
        'content-length': Buffer.byteLength(body),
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
  }

  #headers(apiKey) {
    return {
      authorization: `Bearer ${apiKey}`,
      accept: 'application/json',
      'content-type': 'application/json',
      'connect-protocol-version': '1',
    }
  }

  async #one(account, { force, signal }) {
    const now = this.now()
    const cached = this.#cache.get(account.id)
    if (!force && cached !== undefined && now - cached.at < this.ttlMs) return cached.value
    try {
      const raw = await this.fetchImpl(QUOTA_URL, {
        method: 'POST',
        headers: this.#headers(account.apiKey),
        body: '{}',
        signal,
      })
      const value = { id: account.id, ...(account.email ? { email: account.email } : {}), available: true, ...normalizeQuota(raw) }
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
    const accounts = await Promise.all(credential.accounts.map((account) => this.#one(account, { force, signal })))
    return { fetchedAt: this.now(), accounts }
  }
}
