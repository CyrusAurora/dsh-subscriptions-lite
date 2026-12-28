/**
 * SuperGrok / xAI OAuth sign-in for the SuperGrok settings card.
 *
 * xAI's device-code flow and refresh logic come from pi-ai's official xAI
 * provider. Only the token file lives here (`$DSH_HOME/subscriptions-lite/xai.json`,
 * 0600); model requests use it through adapter.js.
 */
import { mkdir, readFile, unlink, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { xaiProvider } from '@earendil-works/pi-ai/providers/xai'
import { superGrokTokenPath } from './supergrok.js'

export class SuperGrokLoginCoordinator {
  constructor(options = {}) {
    this.file = options.file ?? superGrokTokenPath()
    this.oauth = options.oauth ?? xaiProvider().auth.oauth
    this.onChanged = options.onChanged
    this.logger = options.logger
    this.login = null
    this.loginAbort = null
  }

  async #load() {
    try {
      const raw = JSON.parse(await readFile(this.file, 'utf8'))
      if (typeof raw?.access === 'string' && raw.access !== '') return raw
    } catch {}
    return null
  }

  async #save(token) {
    await mkdir(dirname(this.file), { recursive: true, mode: 0o700 })
    await writeFile(this.file, JSON.stringify(token), { mode: 0o600 })
  }

  async status() {
    const token = await this.#load()
    const login = this.login
    return {
      connected: Boolean(token?.access),
      expiresAt: token?.expires ?? token?.expiresAt ?? null,
      login: login === null ? null : {
        status: login.status,
        ...(login.status === 'pending' ? { userCode: login.userCode, url: login.url } : {}),
        ...(login.status === 'failed' ? { error: login.error } : {}),
      },
    }
  }

  async beginLogin() {
    if (this.login?.status === 'pending') {
      return { status: 'pending', userCode: this.login.userCode, url: this.login.url }
    }
    this.loginAbort?.abort()
    const controller = new AbortController()
    this.loginAbort = controller
    let releaseCode
    let failCode
    const codeReady = new Promise((resolve, reject) => { releaseCode = resolve; failCode = reject })
    void this.oauth.login({
      signal: controller.signal,
      notify: (event) => {
        if (event?.type !== 'device_code') return
        this.login = { status: 'pending', userCode: event.userCode, url: event.verificationUri }
        releaseCode({ status: 'pending', userCode: event.userCode, url: event.verificationUri })
      },
    }).then(async (credential) => {
      if (controller.signal.aborted) return
      const expires = Number(credential.expires ?? credential.expiresAt ?? Date.now() + 60 * 60 * 1000)
      await this.#save({ ...credential, expires, expiresAt: expires })
      this.login = { status: 'complete' }
      try { this.onChanged?.() } catch {}
    }).catch((error) => {
      if (controller.signal.aborted) {
        failCode?.(new Error('xAI sign-in cancelled'))
        return
      }
      const message = String(error?.message ?? error)
      this.login = { status: 'failed', error: message }
      failCode?.(new Error(message))
    })
    let timer
    try {
      return await Promise.race([
        codeReady,
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error('xAI device code request timed out')), 30_000)
          timer.unref?.()
        }),
      ])
    } finally {
      clearTimeout(timer)
    }
  }

  async cancelLogin() {
    this.loginAbort?.abort()
    this.login = null
    return this.status()
  }

  async logout() {
    this.loginAbort?.abort()
    this.login = null
    await unlink(this.file).catch(() => {})
    try { this.onChanged?.() } catch {}
    return this.status()
  }
}
