/**
 * Unified control channel for the Subscriptions settings page.
 *
 * The page reads provider status, catalogs and usage from one loopback RPC
 * channel; it writes provider toggles and hidden model ids to the shared
 * settings file. Cursor login/usage still goes through its own
 * `/cursor-subscription` channel because that is where its auth coordinator
 * lives.
 */
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { loadSettings, saveSettings } from './settings.js'
import { controllers, runtime } from './state.js'
import { GROK_MODELS } from './grok/adapter.js'

export const name = 'subscriptions-lite-control'
export const inject = ['connection', 'webServer']

const CHANNEL = '/subscriptions-lite'

function dshHome() {
  return process.env.DSH_HOME || join(homedir(), '.dsh')
}

function grokToken() {
  try {
    const raw = JSON.parse(readFileSync(join(dshHome(), 'subscriptions-lite', 'xai.json'), 'utf8'))
    if (typeof raw?.access === 'string') return raw
  } catch {}
  return null
}

async function snapshot() {
  const settings = loadSettings()
  const token = grokToken()
  return {
    settings,
    status: {
      grok: { connected: Boolean(token?.access ?? runtime.grok.connected), expiresAt: token?.expiresAt ?? runtime.grok.expiresAt ?? null },
      opencode: { ready: runtime.opencode.ready, error: runtime.opencode.error ?? null, account: runtime.opencode.account ?? null },
      cursor: { signedIn: runtime.cursor.signedIn },
    },
    models: {
      // Always expose the full Grok catalog: hidden models must stay listed so
      // they can be checked again on the settings page.
      grok: GROK_MODELS.map((model) => model.id),
      opencode: runtime.opencode.models,
      cursor: runtime.cursor.models,
    },
    free: await (controllers.freeApi?.state?.() ?? []),
  }
}

async function grokUsage() {
  const token = grokToken()
  if (!token?.access) return { available: false, error: 'not signed in' }
  try {
    const response = await fetch('https://cli-chat-proxy.grok.com/v1/billing?format=credits', {
      headers: { authorization: `Bearer ${token.access}`, accept: 'application/json' },
      signal: AbortSignal.timeout(15_000),
    })
    const body = await response.json().catch(() => ({}))
    if (!response.ok) return { available: false, error: body?.error?.message ?? `HTTP ${response.status}` }
    const config = body?.config ?? body
    const value = (entry) => (entry && typeof entry === 'object' ? entry.val : entry)
    const percent = Number(config?.creditUsagePercent)
    return {
      available: true,
      weeklyPercent: Number.isFinite(percent) ? percent : null,
      used: value(config?.used),
      limit: value(config?.monthlyLimit),
      onDemandCap: value(config?.onDemandCap),
      periodStart: config?.currentPeriod?.start ?? config?.billingPeriodStart,
      periodEnd: config?.currentPeriod?.end ?? config?.billingPeriodEnd,
      productUsage: config?.productUsage ?? [],
      raw: body,
    }
  } catch (error) {
    return { available: false, error: error?.message ?? String(error) }
  }
}

export function apply(ctx) {
  const ok = (value) => ({ ok: true, value })
  const fail = (message, code = 'internal') => ({ ok: false, error: { code, message } })
  const handler = async (endpoint, payload = {}) => {
    try {
      if (endpoint === 'state') return ok(await snapshot())
      if (endpoint === 'refresh') {
        const refresher = runtime.refreshers.get(payload.provider)
        if (refresher) await refresher()
        return ok(await snapshot())
      }
      if (endpoint === 'settings.set') {
        saveSettings(payload.settings ?? {})
        // Visibility changes (model checkboxes) only edit settings; the host's
        // picker keeps the model list from the last registration, so publish it
        // again here instead of making the user press "refresh catalog".
        for (const controller of Object.values(controllers)) {
          try {
            controller?.republish?.()
          } catch {
            // A provider that cannot republish must not block the save.
          }
        }
        return ok(await snapshot())
      }
      if (endpoint === 'grok.status') return ok(await (controllers.grok?.status?.() ?? { connected: false }))
      if (endpoint === 'grok.login.start') return ok(await controllers.grok?.beginLogin?.())
      if (endpoint === 'grok.login.cancel') return ok(await controllers.grok?.cancelLogin?.())
      if (endpoint === 'grok.logout') return ok(await controllers.grok?.logout?.())
      if (endpoint === 'freeapi.refresh') {
        if (payload.provider === 'all' || payload.provider === undefined) await controllers.freeApi?.refreshAll?.()
        else await controllers.freeApi?.refresh?.(payload.provider)
        return ok(await snapshot())
      }
      if (endpoint === 'freeapi.key.set') {
        await controllers.freeApi?.setKey?.(payload.provider, payload.key)
        return ok(await snapshot())
      }
      if (endpoint === 'usage') {
        if (payload.provider === 'grok') return ok(await grokUsage())
        if (payload.provider === 'opencode') return ok({ available: true, free: true })
        return ok({ available: false, error: 'Cursor usage is served by /cursor-subscription' })
      }
      return fail(`unknown endpoint: ${endpoint}`, 'bad_request')
    } catch (error) {
      return fail(error?.message ?? String(error))
    }
  }

  ctx.inject(['connection', 'webServer'], (webCtx) => {
    const connection = webCtx.connection
    webCtx.effect(() => {
      if (typeof connection.register === 'function') {
        const options = connection.register.length >= 4 ? [{ authority: 'loopback' }] : []
        return connection.register(webCtx, CHANNEL, handler, ...options)
      }
      const options = connection.rpc.handle.length >= 3 ? [{ authority: 'loopback' }] : []
      return connection.rpc.handle(CHANNEL, handler, ...options)
    }, 'subscriptions-lite: control RPC')
  })
}
