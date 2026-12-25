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
export const TOKENS_FILE = 'opencode-tokens.json'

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
  const metadata = value.metadata && typeof value.metadata === 'object' ? value.metadata : {}
  return {
    access: value.access,
    refresh: typeof value.refresh === 'string' && value.refresh !== '' ? value.refresh : undefined,
    expires: Number.isFinite(expires) && expires > 0 ? expires : undefined,
    server: typeof metadata.server === 'string' && metadata.server !== '' ? metadata.server : DEFAULT_SERVER,
    source: 'cli',
    ...(typeof metadata.accountID === 'string' && metadata.accountID !== '' ? { accountId: metadata.accountID } : {}),
    ...(typeof metadata.email === 'string' && metadata.email !== '' ? { email: metadata.email } : {}),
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
/**
 * Read every distinct OpenCode account the CLI has stored, newest active row
 * winning when the CLI has duplicate rows for the same account.
 */
export async function readCliAccounts({ env = process.env, home = homedir(), log } = {}) {
  const accounts = new Map()
  const add = (credential, fallbackId, label, active) => {
    if (!credential) return
    const id = credential.accountId || credential.email || fallbackId
    const email = credential.email
    const candidate = { ...credential, id, label: email || label || 'OpenCode', cliActive: Boolean(active) }
    const previous = accounts.get(id)
    if (!previous || (candidate.cliActive && !previous.cliActive)) accounts.set(id, candidate)
  }
  for (const dir of stateDirectories(env, home)) {
    const database = join(dir, 'opencode.db')
    if (existsSync(database)) {
      for (const account of await readSqliteAccounts(database, log)) add(account.credential, account.rowId, account.label, account.active)
    }
    for (const file of [join(dir, 'auth.json'), join(home, '.config', 'opencode', 'auth.json')]) {
      if (!existsSync(file)) continue
      try { add(parseAuthFile(readFileSync(file, 'utf8')), 'legacy', 'OpenCode', true) }
      catch (error) { log?.('opencode credential file unreadable: ' + (error?.message ?? error)) }
    }
  }
  return [...accounts.values()]
}

/** The CLI-active credential, retained for callers that only need one account. */
export async function readCliCredential(options = {}) {
  const accounts = await readCliAccounts(options)
  return accounts.find((account) => account.cliActive) ?? accounts[0] ?? null
}

async function readSqliteAccounts(database, log) {
  let DatabaseSync
  try {
    ({ DatabaseSync } = await import('node:sqlite'))
  } catch {
    log?.('node:sqlite is unavailable; the OpenCode CLI credential cannot be read')
    return []
  }
  let db
  try {
    db = new DatabaseSync(database, { readOnly: true })
    const rows = db.prepare(
      "select id, label, active, value from credential where integration_id = 'opencode' order by active desc, time_updated desc",
    ).all()
    return rows.flatMap((row) => {
      const credential = parseCredentialValue(row.value)
      return credential ? [{ credential, rowId: row.id, label: row.label, active: Boolean(row.active) }] : []
    })
  } catch (error) {
    log?.('opencode credential database unreadable: ' + (error?.message ?? error))
    return []
  } finally {
    try { db?.close() } catch {}
  }
}

/**
 * The lane's credential store.
 *
 * It exposes every distinct account found in the CLI store, remembers which
 * one this plugin currently uses, and keeps refreshed tokens per account so a
 * refresh never rewrites another account's credential.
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
    this.selectionVersion = 0
    this.refreshing = new Map()
  }

  #stateFile() {
    return join(this.dataDir, TOKENS_FILE)
  }

  #readState() {
    if (!this.dataDir) return { version: 2, tokens: {} }
    try {
      const raw = JSON.parse(readFileSync(this.#stateFile(), 'utf8'))
      if (raw?.version === 2 && raw.tokens && typeof raw.tokens === 'object') {
        return {
          version: 2,
          tokens: raw.tokens,
          ...(typeof raw.activeAccountId === 'string' ? { activeAccountId: raw.activeAccountId } : {}),
        }
      }
    } catch {}
    return { version: 2, tokens: {} }
  }

  #writeState(state) {
    if (!this.dataDir) return
    try {
      const file = this.#stateFile()
      mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
      writeFileSync(file, JSON.stringify(state, undefined, 2), { mode: 0o600 })
    } catch (error) {
      this.log('opencode account state could not be written: ' + (error?.message ?? error))
    }
  }

  /** The old single-token file, kept only as a fallback when no CLI account exists. */
  readLegacyCached() {
    if (!this.dataDir) return null
    try {
      return parseCredentialValue(JSON.parse(readFileSync(join(this.dataDir, TOKEN_FILE), 'utf8')))
    } catch {
      return null
    }
  }

  #writeToken(accountId, credential) {
    if (!this.dataDir || typeof accountId !== 'string' || accountId === '') return
    const state = this.#readState()
    state.tokens[accountId] = {
      type: 'oauth',
      access: credential.access,
      ...(credential.refresh ? { refresh: credential.refresh } : {}),
      ...(credential.expires ? { expires: credential.expires } : {}),
      server: credential.server,
    }
    this.#writeState(state)
  }

  #activeId(accounts, state) {
    if (accounts.some((account) => account.id === state.activeAccountId)) return state.activeAccountId
    return accounts.find((account) => account.cliActive)?.id ?? accounts[0]?.id
  }

  /** Browser-safe account identity list, with exactly one active account. */
  async listAccounts() {
    const accounts = await readCliAccounts({ env: this.env, home: this.home, log: this.log })
    const activeId = this.#activeId(accounts, this.#readState())
    return accounts.map((account) => ({
      id: account.id,
      label: account.email || account.label || 'OpenCode',
      active: account.id === activeId,
      ...(account.expires ? { expiresAt: account.expires } : {}),
    }))
  }

  /** Switch the account this plugin uses; it does not touch the CLI's own active row. */
  async selectAccount(id) {
    const accounts = await readCliAccounts({ env: this.env, home: this.home, log: this.log })
    if (typeof id !== 'string' || !accounts.some((account) => account.id === id)) throw new Error('unknown OpenCode account')
    const state = this.#readState()
    state.activeAccountId = id
    this.#writeState(state)
    this.selectionVersion += 1
    this.cached = null
    this.cachedAt = 0
    return this.listAccounts()
  }

  /**
   * The credential to authenticate this request with.
   *
   * Returns { access, anonymous, source }. A selected account takes precedence
   * over the CLI's active row. Never throws: any failure to read or refresh
   * degrades to the anonymous pool rather than taking the provider offline.
   */
  async current() {
    const now = Date.now()
    if (this.cached && now - this.cachedAt < CACHE_TTL_MS) return this.cached
    const selectionVersion = this.selectionVersion
    const accounts = await readCliAccounts({ env: this.env, home: this.home, log: this.log })
    const state = this.#readState()
    const activeId = this.#activeId(accounts, state)
    let stored
    if (activeId) {
      const account = accounts.find((entry) => entry.id === activeId)
      const cached = parseCredentialValue(state.tokens?.[activeId])
      const useCached = cached && (!account?.expires || !cached.expires || cached.expires >= account.expires)
      stored = { ...account, ...(useCached ? cached : {}), accountId: activeId }
    } else {
      const legacy = parseCredentialValue(state.tokens?.legacy) ?? this.readLegacyCached()
      stored = legacy ? { ...legacy, accountId: 'legacy' } : undefined
    }
    const answer = await this.resolve(stored)
    if (selectionVersion === this.selectionVersion) {
      this.cached = answer
      this.cachedAt = now
    }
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
   * refresh_token, refresh_token and client_id opencode-cli). One attempt per
   * account at a time; a failure is logged and the stored token is used as-is.
   */
  async refresh(credential) {
    if (!credential.refresh) return null
    const key = credential.accountId ?? 'legacy'
    const pending = this.refreshing.get(key)
    if (pending) return pending
    const attempt = this.doRefresh(credential).finally(() => {
      if (this.refreshing.get(key) === attempt) this.refreshing.delete(key)
    })
    this.refreshing.set(key, attempt)
    return attempt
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
        accountId: credential.accountId,
      }
      this.#writeToken(credential.accountId, refreshed)
      this.log('opencode token refreshed')
      return refreshed
    } catch (error) {
      this.log('opencode token refresh failed: ' + (error?.message ?? error))
      return null
    }
  }
}
