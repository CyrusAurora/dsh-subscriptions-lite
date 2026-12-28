/**
 * Unified control channel for the Subscriptions settings page.
 *
 * The page reads provider status, catalogs and usage from one loopback RPC
 * channel; it writes provider toggles and hidden model ids to the shared
 * settings file. Cursor login/usage still goes through its own
 * `/cursor-subscription` channel because that is where its auth coordinator
 * lives.
 */
import { loadSettings, saveSettings } from './settings.js'
import { controllers, runtime } from './state.js'

export const name = 'subscriptions-lite-control'
export const inject = ['connection', 'webServer']

const CHANNEL = '/subscriptions-lite'

async function snapshot() {
  return {
    settings: loadSettings(),
    status: {
      opencode: { ready: runtime.opencode.ready, error: runtime.opencode.error ?? null, account: runtime.opencode.account ?? null, accounts: runtime.opencode.accounts ?? [], activeAccountId: runtime.opencode.activeAccountId ?? null },
      cursor: { signedIn: runtime.cursor.signedIn },
    },
    models: {
      opencode: runtime.opencode.models,
      cursor: runtime.cursor.models,
    },
    free: await (controllers.freeApi?.state?.() ?? []),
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
      if (endpoint === 'opencode.account.select') {
        await controllers.opencode?.selectAccount?.(payload.id)
        return ok(await snapshot())
      }
      if (endpoint === 'freeapi.refresh') {
        if (payload.provider === 'all' || payload.provider === undefined) await controllers.freeApi?.refreshAll?.()
        else await controllers.freeApi?.refresh?.(payload.provider)
        return ok(await snapshot())
      }
      if (endpoint === 'freeapi.key.add') {
        await controllers.freeApi?.addAccount?.(payload.provider, { key: payload.key, label: payload.label })
        return ok(await snapshot())
      }
      if (endpoint === 'freeapi.key.select') {
        await controllers.freeApi?.selectAccount?.(payload.provider, payload.id)
        return ok(await snapshot())
      }
      if (endpoint === 'freeapi.key.remove') {
        await controllers.freeApi?.removeAccount?.(payload.provider, payload.id)
        return ok(await snapshot())
      }
      if (endpoint === 'usage') {
        if (payload.provider === 'opencode') return ok({ available: true, free: true })
        return ok({ available: false, error: 'Grok Build reports quota through /cursor-subscription; SuperGrok reports through /xai-subscription' })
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
