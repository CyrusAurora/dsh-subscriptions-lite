/**
 * The free lane's credential: the local OpenCode CLI's OAuth access token.
 *
 * The CLI logs in with the opencode device flow and keeps the result in its own
 * SQLite store; opencode 2.x no longer writes auth.json. Reading that store
 * directly is deliberate: no subprocess runs on this path at all, not even the
 * CLI to ask it for its own secrets. An access token read here belongs to the
 * user's account and is metered as such; the pooled anonymous credential
 * (Bearer public) is what this lane falls back to when nothing can be read.
 *
 * A token can expire. The CLI refreshes it through the opencode device grant
 * (POST <server>/auth/device/token, grant_type=refresh_token, client_id
 * opencode-cli); this module does the same and keeps the new token in the
 * plugin's own data directory, never writing to the CLI's database.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { SIGNED_OUT_TOKEN } from './gateway.js'

/** The OAuth client the CLI identifies as. */
const CLIENT_ID = 'opencode-cli'

/** The default opencode console origin when the stored credential names none. */
const DEFAULT_SERVER = 'https://opencode.ai/console'

/** A token this close to expiry is refreshed before use. */
const REFRESH_SKEW_MS = 5 * 60 * 1000

/** How long an answer is reused: the CLI store only changes when the user logs in. */
const CACHE_TTL_MS = 60 * 1000

/** Where pluggable credential files live inside the plugin's data directory. */
export const TOKEN_FILE = 'opencode-token.json'

/**
 * Directories the CLI has used for its state, most likely first.
 *
 * XDG on Linux/BSD, the Application Support location env-paths produces on macOS,
 * and a bare ~/.opencode used by early builds.
 */
export function stateDirectories(env = process.env, home = homedir()) {
  const dirs = []
  if (env.XDG_DATA_HOME) dirs.push(join(env.XDG_DATA_HOME, 'opencode'))
  dirs.push(join(home, '.local', 'share', 'opencode'))
  dirs.push(join(home, 'Library', 'Application Support', 'opencode'))
  dirs.push(join(home, '.opencode'))
  return [...new Set(dirs)]
}

/** A credential value the CLI stored, normalised; null when unusable. */
export function parseCredentialValue(value) {
  if (typeof value === 'string') {
    try { value = JSON.parse(value) } catch { return null }
  }
  if (!value || typeof value !== 'object') return null
  if (typeof value.access !== 'string' || value.access === '') return null
  const expires = Number(value.expires)
  return {
    access: value.access,
    refresh: typeof value.refresh === 'string' && value.refresh !== '' ? value.refresh : undefined,
    expires: Number.isFinite(expires) && expires > 0 ? expires : undefined,
    server: typeof value.metadata?.server === 'string' && value.metadata.server !== '' ? value.metadata.server : DEFAULT_SERVER,
    source: 'cli',
  }
}

/** The legacy auth.json shape: { opencode: { type: 'oauth', access, refresh, expires } }. */
export function parseAuthFile(text) {
  try {
    const parsed = JSON.parse(text)
    const entry = parsed?.opencode ?? parsed
    return parseCredentialValue(entry)
  } catch {
    return null
  }
}

/**
 * Read the CLI's stored credential, or null.
 *
 * SQLite is read through node:sqlite, which only recent Node versions carry; an
 * older runtime simply reports no credential and the lane falls back to the
 * anonymous pool, which is honest rather than a crash at startup.
 */
export async function readCliCredential({ env = process.env, home = homedir(), log } = {}) {
  for (const dir of stateDirectories(env, home)) {
    const database = join(dir, 'opencode.db')
    if (existsSync(database)) {
      const credential = await readSqliteCredential(database, log)
      if (credential) return credential
    }
    for (const file of [join(dir, 'auth.json'), join(home, '.config', 'opencode', 'auth.json')]) {
      if (!existsSync(file)) continue
      try {
        const credential = parseAuthFile(readFileSync(file, 'utf8'))
        if (credential) return credential
      } catch (error) {
        log?.('opencode credential file unreadable: ' + (error?.message ?? error))
      }
    }
  }
  return null
}

async function readSqliteCredential(database, log) {
  let DatabaseSync
  try {
    ({ DatabaseSync } = await import('node:sqlite'))
  } catch {
    log?.('node:sqlite is unavailable; the OpenCode CLI credential cannot be read')
    return null
  }
  let db
  try {
    db = new DatabaseSync(database, { readOnly: true })
    const row = db.prepare(
      "select value from credential where integration_id = 'opencode' and active = 1 limit 1",
    ).get()
    return row?.value === undefined ? null : parseCredentialValue(row.value)
  } catch (error) {
    log?.('opencode credential database unreadable: ' + (error?.message ?? error))
    return null
  } finally {
    try { db?.close() } catch {}
  }
}

/**
 * The lane's credential store.
 *
 * current() answers the value to send: a live CLI token, a refreshed token, or the
 * anonymous credential. Precedence is CLI store -> plugin token file -> anonymous:
 * the CLI is the source of truth, and the plugin copy only exists so a refresh
 * survives a restart.
 */
export class CredentialStore {
  constructor({ dataDir, log, env = process.env, home = homedir(), fetchImpl } = {}) {
    this.dataDir = dataDir
    this.log = log ?? (() => {})
    this.env = env
    this.home = home
    this.fetchImpl = fetchImpl ?? ((...args) => fetch(...args))
    this.cached = null
    this.cachedAt = 0
    this.refreshing = null
  }

  /** The plugin-owned copy of a refreshed token, or null. */
  readCached() {
    if (!this.dataDir) return null
    try {
      return parseCredentialValue(JSON.parse(readFileSync(join(this.dataDir, TOKEN_FILE), 'utf8')))
    } catch {
      return null
    }
  }

  writeCached(credential) {
    if (!this.dataDir) return
    try {
      const file = join(this.dataDir, TOKEN_FILE)
      mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
      writeFileSync(file, JSON.stringify({
        type: 'oauth',
        access: credential.access,
        ...(credential.refresh ? { refresh: credential.refresh } : {}),
        ...(credential.expires ? { expires: credential.expires } : {}),
        server: credential.server,
      }, undefined, 2), { mode: 0o600 })
    } catch (error) {
      this.log('opencode token file could not be written: ' + (error?.message ?? error))
    }
  }

  /**
   * The credential to authenticate this request with.
   *
   * Returns { access, anonymous, source }. Never throws: any failure to read or
   * refresh degrades to the anonymous pool, because a working anonymous request
   * beats a provider that refuses to start.
   */
  async current() {
    const now = Date.now()
    if (this.cached && now - this.cachedAt < CACHE_TTL_MS) return this.cached
    const stored = (await readCliCredential({ env: this.env, home: this.home, log: this.log })) ?? this.readCached()
    const answer = await this.resolve(stored)
    this.cached = answer
    this.cachedAt = now
    return answer
  }

  async resolve(stored) {
    if (!stored) return { access: SIGNED_OUT_TOKEN, anonymous: true, source: 'anonymous' }
    if (this.expiring(stored)) {
      const refreshed = await this.refresh(stored)
      if (refreshed) return { ...refreshed, anonymous: false }
      this.log('opencode token is expiring and could not be refreshed; using it as stored')
    }
    return { ...stored, anonymous: false }
  }

  /** The API key pi-ai sends as Authorization: Bearer. */
  async apiKey() {
    return (await this.current()).access
  }

  expiring(credential) {
    if (!credential.expires) return false
    return credential.expires - Date.now() < REFRESH_SKEW_MS
  }

  /**
   * Refresh through the CLI's device grant.
   *
   * The endpoint and body are the ones the CLI itself uses (recovered from the
   * installed binary: POST <server>/auth/device/token with grant_type
   * refresh_token, refresh_token and client_id opencode-cli). One attempt at a
   * time; a failure is logged and the stored token is used as-is.
   */
  async refresh(credential) {
    if (!credential.refresh) return null
    if (this.refreshing) return this.refreshing
    this.refreshing = this.doRefresh(credential).finally(() => { this.refreshing = null })
    return this.refreshing
  }

  async doRefresh(credential) {
    const server = String(credential.server ?? DEFAULT_SERVER).replace(/\/+$/, '')
    try {
      const response = await this.fetchImpl(server + '/auth/device/token', {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({ grant_type: 'refresh_token', refresh_token: credential.refresh, client_id: CLIENT_ID }),
        signal: AbortSignal.timeout(20000),
      })
      const body = await response.json().catch(() => null)
      if (!response.ok || !body) {
        this.log('opencode token refresh failed: HTTP ' + response.status)
        return null
      }
      const access = typeof body.access === 'string' ? body.access : body.access_token
      if (typeof access !== 'string' || access === '') {
        this.log('opencode token refresh answered without an access token')
        return null
      }
      const expiresIn = Number(body.expires_in)
      const refreshed = {
        access,
        refresh: typeof body.refresh === 'string' ? body.refresh : typeof body.refresh_token === 'string' ? body.refresh_token : credential.refresh,
        expires: Number.isFinite(expiresIn) && expiresIn > 0 ? Date.now() + expiresIn * 1000 : Number(body.expires) || undefined,
        server,
        source: 'refresh',
      }
      this.writeCached(refreshed)
      this.log('opencode token refreshed')
      return refreshed
    } catch (error) {
      this.log('opencode token refresh failed: ' + (error?.message ?? error))
      return null
    }
  }
}
