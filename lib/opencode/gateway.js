/**
 * OpenCode gateway facts: where requests go, how the CLI identifies itself, and
 * the session ids the free tier accepts. See docs/opencode-protocol.md.
 */

import { createHash, randomBytes } from 'node:crypto'

export const OPENCODE_ORIGIN = process.env.SUBSCRIPTIONS_OPENCODE_BASE ?? 'https://opencode.ai'

/** Chat lives under the OpenAI-compatible base; the flat route answers 403. */
export const CHAT_API_BASE = '/inference/openai/v1'
export const LISTING_PATH = '/inference/v1/models'

/** The CLI release whose identity, prompt and tools this lane reproduces. */
const CLI_RELEASE = '2.2.3'
export const CLI_USER_AGENT = 'opencode/latest/' + CLI_RELEASE + '/cli'

/** Token the gateway takes for signed-out use. */
export const SIGNED_OUT_TOKEN = 'public'

/** Output cap the CLI sends when the caller sets none. */
export const DEFAULT_MAX_COMPLETION_TOKENS = 32000

// ---- session ids -----------------------------------------------------------

const DAY_MS = 24 * 60 * 60 * 1000
const PHASE_CYCLE = 2 ** 36 // the timestamp wraps here inside the 48-bit field
const FIELD_MAX = 2 ** 48 - 1
const MINT_SPREAD_MS = 29 * DAY_MS // minted ids are dated within the last 30 days
const REUSE_LIMIT_MS = 60 * DAY_MS
const TAIL_ALPHABET = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz'
const TAIL_LENGTH = 14

/** Last three hex digits of a valid time field: a small counter, complemented. */
export const TIME_FIELD_TAIL = /^[0-9a-f]{9}f[c-f][0-9a-f]$/
const SESSION_SHAPE = /^ses_([0-9a-f]{12})[0-9A-Za-z]{14}$/

const salt = randomBytes(16)

export function isValidSessionId(value) {
  if (typeof value !== 'string') return false
  const match = SESSION_SHAPE.exec(value)
  return match !== null && TIME_FIELD_TAIL.test(match[1])
}

/** The timestamp phase (ms mod 2^36) stored in an id, or null if it is not one. */
export function readSessionPhase(id) {
  if (!isValidSessionId(id)) return null
  const field = FIELD_MAX - parseInt(id.slice(4, 16), 16)
  return Math.floor(field / 4096)
}

/** Age of a phase relative to now, wrapped into a single cycle. */
export function phaseAge(phase, now = Date.now()) {
  const delta = (now % PHASE_CYCLE) - phase
  return delta >= 0 ? delta : delta + PHASE_CYCLE
}

function timeField(stampMs) {
  const counter = 1
  const field = (stampMs % PHASE_CYCLE) * 4096 + counter
  return (FIELD_MAX - field).toString(16).padStart(12, '0')
}

function tailFrom(bytes) {
  let n = 0n
  for (const byte of bytes) n = n * 256n + BigInt(byte)
  const chars = []
  for (let i = 0; i < TAIL_LENGTH; i += 1) {
    chars.push(TAIL_ALPHABET[Number(n % 62n)])
    n /= 62n
  }
  return chars.join('')
}

/**
 * A session id for a conversation signal. A signal that is already a valid id
 * is returned as is. Otherwise the id is derived from the signal and a
 * per-process salt, dated somewhere in the last 30 days (fixed per signal for
 * the current hour).
 */
export function newSessionId(signal, now = Date.now()) {
  if (isValidSessionId(signal)) return signal
  const hash = createHash('sha256').update(salt).update('session:' + String(signal)).digest()
  const hourStart = now - (now % (60 * 60 * 1000))
  const backdate = hash.readUInt32BE(0) % MINT_SPREAD_MS
  return 'ses_' + timeField(hourStart - backdate) + tailFrom(hash.subarray(4, 15))
}

const conversationSessions = new Map()

/** The upstream session for a DSH conversation, stable for this process. */
export function conversationSession(seed) {
  if (isValidSessionId(seed)) return seed
  const key = (typeof seed === 'string' && seed.trim()) || 'global'
  const known = conversationSessions.get(key)
  if (known !== undefined && phaseAge(readSessionPhase(known)) < REUSE_LIMIT_MS) return known
  const fresh = newSessionId(key)
  conversationSessions.set(key, fresh)
  return fresh
}

// ---- headers ---------------------------------------------------------------

const hex = (bytes) => randomBytes(bytes).toString('hex')

/** 40-hex project id: global and 40-hex values pass, anything else is hashed. */
export function projectHeaderValue(project) {
  const value = String(project)
  if (value === 'global' || /^[0-9a-f]{40}$/.test(value)) return value
  return createHash('sha1').update('project:' + value).digest('hex')
}

/** The full CLI header set for one request. */
export function cliHeaders({ session, childSession, project, accept, authorization } = {}) {
  const trace = hex(16)
  const span = hex(8)
  const headers = {
    'content-type': 'application/json',
    authorization: 'Bearer ' + (authorization ?? SIGNED_OUT_TOKEN),
    'user-agent': CLI_USER_AGENT,
    'x-opencode-client': 'cli',
    'x-opencode-project': project == null ? hex(20) : projectHeaderValue(project),
    'x-opencode-session-id': childSession ?? session,
    'x-opencode-session': session,
    'x-session-id': session,
    'x-session-affinity': session,
    traceparent: '00-' + trace + '-' + span + '-01',
    b3: trace + '-' + span + '-1-' + hex(8),
  }
  if (accept) headers.accept = accept
  return headers
}
