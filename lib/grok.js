/**
 * Grok (SuperGrok) credential provider for DeepSeek Harness.
 *
 * @deprecated Retired in 0.6.0. Since Cursor became Grok Build, both former
 * account types sign in through the official @cursor/sdk lane in
 * lib/cursor-sdk/. This module is no longer registered by root.js; it is kept
 * with its historical tests as reference and for a possible explicit fallback.
 *
 * Device login and token refresh come from pi-ai's official `xaiOAuth`; the
 * token is persisted under `$DSH_HOME/subscriptions-lite/xai.json` (0600) and
 * injected as `XAI_OAUTH_TOKEN`. Inference is the official pi-ai xAI provider
 * in ./grok/adapter.js, routed as `xai-sub`.
 */
import { mkdir, readFile, unlink, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { xaiProvider } from '@earendil-works/pi-ai/providers/xai'
import { credentialRef } from '@deepseek-ai/dsh-credentials'
import { createGrokAdapter } from './grok/adapter.js'
import { fetchGrokCliModels } from './grok/catalog.js'
import { addRefresher, controllers, setRuntime } from './state.js'

const xaiOAuth = xaiProvider().auth.oauth
const TOKEN_REF = credentialRef('XAI_OAUTH_TOKEN')
const REFRESH_POLL_MS = 60_000
const REFRESH_SKEW_MS = 5 * 60_000

export const name = 'subscriptions-lite-grok'
export const inject = ['credentials', 'llm']

function dshHome() {
  return process.env.DSH_HOME || join(homedir(), '.dsh')
}

function tokenPath() {
  return join(dshHome(), 'subscriptions-lite', 'xai.json')
}

async function loadToken() {
  try {
    const raw = JSON.parse(await readFile(tokenPath(), 'utf8'))
    if (typeof raw?.access !== 'string' || raw.access.length === 0) return null
    const expires = Number(raw.expires ?? raw.expiresAt ?? Date.now() + 60 * 60_000)
    return { ...raw, type: 'oauth', access: raw.access, refresh: raw.refresh ?? '', expires, expiresAt: expires }
  } catch {}
  return null
}

async function saveToken(token) {
  const file = tokenPath()
  await mkdir(dirname(file), { recursive: true, mode: 0o700 })
  await writeFile(file, JSON.stringify(token), { mode: 0o600 })
}

export class GrokProvider {
  constructor(ctx) {
    this.ctx = ctx
    this.token = null
    this.login = null
    this.loginAbort = null
    this.refreshTimer = undefined
  }

  async start() {
    this.token = await loadToken()
    if (this.token) await this.#publish()
    await this.#refreshIfNeeded().catch((error) => this.ctx.logger?.warn?.(`grok: refresh failed: ${error.message}`))
    this.refreshTimer = setInterval(() => {
      void this.#refreshIfNeeded().catch((error) => this.ctx.logger?.warn?.(`grok: refresh failed: ${error.message}`))
    }, REFRESH_POLL_MS)
  }

  async stop() {
    if (this.refreshTimer) clearInterval(this.refreshTimer)
    this.loginAbort?.abort()
    this.login = null
  }

  async #publish() {
    if (!this.token?.access) return
    await this.ctx.credentials.set(TOKEN_REF, this.token.access)
  }

  #expiring() {
    const expires = this.token?.expiresAt ?? this.token?.expires
    return !expires || expires - Date.now() < REFRESH_SKEW_MS
  }

  async #refreshIfNeeded(force = false) {
    if (!this.token?.refresh || (!force && !this.#expiring())) return
    const next = await xaiOAuth.refresh(this.token, AbortSignal.timeout(20_000))
    this.token = { ...next, expiresAt: next.expires }
    await saveToken(this.token)
    await this.#publish()
  }

  async #startLogin() {
    if (this.login?.status === 'pending') {
      return { status: 'pending', userCode: this.login.userCode, url: this.login.url }
    }
    this.loginAbort?.abort()
    const controller = new AbortController()
    this.loginAbort = controller
    let releaseCode
    const codeReady = new Promise((resolve) => { releaseCode = resolve })
    void xaiOAuth.login({
      signal: controller.signal,
      notify: (event) => {
        if (event?.type !== 'device_code') return
        this.login = { status: 'pending', userCode: event.userCode, url: event.verificationUri }
        releaseCode({ status: 'pending', userCode: event.userCode, url: event.verificationUri })
      },
    }).then(async (credential) => {
      this.token = { ...credential, expiresAt: credential.expires }
      await saveToken(this.token)
      await this.#publish()
      this.login = { status: 'complete' }
    }).catch((error) => {
      if (controller.signal.aborted) return
      this.login = { status: 'failed', error: String(error?.message ?? error) }
    })
    return await Promise.race([
      codeReady,
      new Promise((_, reject) => setTimeout(() => reject(new Error('xAI device code request timed out')), 30_000)),
    ])
  }

  async #status() {
    const login = this.login
    return {
      connected: Boolean(this.token?.access),
      expiresAt: this.token?.expiresAt ?? this.token?.expires ?? null,
      login: login === null ? null : {
        status: login.status,
        userCode: login.status === 'pending' ? login.userCode : undefined,
        url: login.status === 'pending' ? login.url : undefined,
        error: login.error,
      },
    }
  }

  async status() {
    return this.#status()
  }

  async beginLogin() {
    return this.#startLogin()
  }

  async cancelLogin() {
    this.loginAbort?.abort()
    this.login = null
    return this.#status()
  }

  async logout() {
    this.loginAbort?.abort()
    this.login = null
    this.token = null
    await this.ctx.credentials.unset(TOKEN_REF).catch(() => {})
    await unlink(tokenPath()).catch(() => {})
    return this.#status()
  }
}

/**
 * Mount the Grok credential provider.
 * @param {import('@deepseek-ai/cordis').Context} ctx
 */
export function apply(ctx) {
  const provider = new GrokProvider(ctx)
  controllers.grok = provider
  ctx.effect(() => () => { if (controllers.grok === provider) delete controllers.grok })
  ctx.effect(() => {
    // Live ids from the CLI proxy lead the catalogue; the static pi-ai list is
    // the fallback. A catalogue change means a new adapter, because the host
    // keeps the model list handed to it at registration time.
    let liveIds = []
    const build = () => createGrokAdapter({
      getToken: () => provider.token?.access,
      getAttachments: () => ctx.get('attachments'),
      liveIds,
    })
    let adapter = build()
    // The host keeps the model list handed to it at registration, so a catalog
    // change only reaches the picker when the adapter is registered again.
    let release = ctx.llm.registerAdapter(['xai-sub'], adapter)
    let publishedIds = ''
    const publish = (ids) => {
      const snapshot = ids.join(',')
      if (snapshot === publishedIds) return
      publishedIds = snapshot
      try { release?.() } catch {}
      release = ctx.llm.registerAdapter(['xai-sub'], adapter)
    }
    const dispose = () => { try { release?.() } catch {} }
    provider.republish = () => {
      try { release?.() } catch {}
      release = ctx.llm.registerAdapter(['xai-sub'], adapter)
    }
    const removeRefresher = addRefresher('grok', async () => {
      const token = provider.token?.access
      if (token) {
        const fetched = await fetchGrokCliModels({ token, signal: AbortSignal.timeout(15000) }).catch(() => [])
        if (fetched.length > 0 && fetched.join(',') !== liveIds.join(',')) {
          liveIds = fetched
          adapter = build()
          try { release?.() } catch {}
          release = ctx.llm.registerAdapter(['xai-sub'], adapter)
        }
      }
      const models = await adapter.listModels('xai-sub')
      setRuntime('grok', {
        connected: Boolean(provider.token?.access),
        expiresAt: provider.token?.expiresAt ?? null,
        models: models.map((model) => model.id),
      })
      return { connected: Boolean(provider.token?.access), expiresAt: provider.token?.expiresAt ?? null, models: models.map((model) => model.id) }
    })
    return () => { removeRefresher(); dispose() }
  })
  ctx.effect(() => {
    void provider.start().then(() => {
      setRuntime('grok', { connected: Boolean(provider.token?.access), expiresAt: provider.token?.expiresAt ?? null })
    }).catch((error) => {
      ctx.logger?.warn?.(`grok: provider failed to start: ${error?.message ?? error}`)
    })
    return () => { void provider.stop() }
  })
}
