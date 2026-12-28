/**
 * Standalone SuperGrok (xAI) provider.
 *
 * Login uses xAI's official device-code OAuth flow and the saved token in
 * `$DSH_HOME/subscriptions-lite/xai.json`. Model calls go through pi-ai's
 * official xAI Responses provider and charge the SuperGrok weekly quota.
 */
import { controllers } from '../state.js'
import { SuperGrokAdapter, PROVIDER } from './adapter.js'
import { SuperGrokQuotaReader } from './supergrok.js'
import { SuperGrokLoginCoordinator } from './supergrok-auth.js'

export const name = 'xai-subscription'
export const inject = ['llm', 'connection']
export const CHANNEL = '/xai-subscription'
const LOOPBACK_RPC = Object.freeze({ authority: 'loopback' })

function ok(value) { return { ok: true, value } }
function badRequest(message) {
  return { ok: false, error: { code: 'bad_request', message, details: { issues: [] } } }
}
function errorMessage(error) { return error instanceof Error ? error.message : String(error ?? 'unknown error') }

export function createXaiRpcHandler({ auth, quotaReader, adapter }) {
  return async (endpoint, payload, signal) => {
    try {
      signal?.throwIfAborted?.()
      const input = payload && typeof payload === 'object' ? payload : {}
      if (endpoint === 'status') return ok(await auth.status())
      if (endpoint === 'login/start') return ok(await auth.beginLogin())
      if (endpoint === 'login/cancel') return ok(await auth.cancelLogin())
      if (endpoint === 'logout') return ok(await auth.logout())
      if (endpoint === 'quota') return ok(await quotaReader.read({ force: input.force === true, signal }))
      if (endpoint === 'models') return ok({ models: await adapter.listAllModels(), fetchedAt: Date.now() })
      return badRequest(`unknown SuperGrok endpoint: ${endpoint}`)
    } catch (error) {
      if (signal?.aborted) throw error
      return badRequest(errorMessage(error).slice(0, 500))
    }
  }
}

export function apply(ctx) {
  const superGrok = new SuperGrokQuotaReader({ logger: ctx.logger })
  const adapter = new SuperGrokAdapter({
    getAccessToken: () => superGrok.accessToken(),
    resolveAttachments: () => ctx.get('attachments'),
    logger: ctx.logger,
  })
  let release = ctx.llm.registerAdapter([PROVIDER], adapter)
  const republish = () => {
    try { release?.() } catch {}
    release = ctx.llm.registerAdapter([PROVIDER], adapter)
  }
  const controller = { republish }
  controllers.xai = controller
  ctx.effect(() => () => {
    if (controllers.xai === controller) delete controllers.xai
    try { release?.() } catch {}
    void adapter.dispose()
  })
  const auth = new SuperGrokLoginCoordinator({ logger: ctx.logger })
  auth.onChanged = () => {
    superGrok.clearCache()
    republish()
  }
  const handler = createXaiRpcHandler({ auth, quotaReader: superGrok, adapter })
  ctx.inject(['connection', 'webServer'], (webCtx) => {
    const connection = webCtx.connection
    webCtx.effect(() => {
      if (typeof connection.register === 'function') {
        const routeOptions = connection.register.length >= 4 ? [LOOPBACK_RPC] : []
        return connection.register(webCtx, CHANNEL, handler, ...routeOptions)
      }
      const routeOptions = connection.rpc.handle.length >= 3 ? [LOOPBACK_RPC] : []
      return connection.rpc.handle(CHANNEL, handler, ...routeOptions)
    }, 'xai-subscription: loopback RPC')
  })
}

export { SuperGrokAdapter, PROVIDER } from './adapter.js'
export { SuperGrokLoginCoordinator } from './supergrok-auth.js'
