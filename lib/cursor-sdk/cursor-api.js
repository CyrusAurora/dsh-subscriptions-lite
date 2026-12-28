/**
 * Shared Cursor Connect-service request helpers for quota and account routing.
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
 * This is only used to choose the serving backend and quota display.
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
