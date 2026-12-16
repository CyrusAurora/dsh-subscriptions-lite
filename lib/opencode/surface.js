/**
 * Tool naming for the OpenCode free lane: which caller tools may keep an
 * official name, the mcp_ handles for the rest, the history clean-up that goes
 * with them, and the reverse mapping for responses.
 * The rules and the reasons for them are in docs/opencode-protocol.md, "Tools".
 */

import { createHash } from 'node:crypto'
import { CLI_TOOLS, cliToolEntry } from './client-profile.js'

const HANDLE_PREFIXES = ['mcp_', 'clint_'] // the first one is minted, older builds used the second
const HANDLE_TAIL = /^[0-9a-f]{12}(?:_\d+)?$/
const NAME_LIMIT = 64
const NBSP = '\u00a0'

/** True only for the exact handle shape; mcp__github__search is not a handle. */
export function isHandle(name) {
  if (typeof name !== 'string') return false
  return HANDLE_PREFIXES.some((prefix) => name.startsWith(prefix) && HANDLE_TAIL.test(name.slice(prefix.length)))
}

/** A new handle for a caller name; taken is updated so handles stay unique. */
export function mintHandle(name, taken = new Set()) {
  const stem = HANDLE_PREFIXES[0] + createHash('sha256').update(String(name)).digest('hex').slice(0, 12)
  let candidate = stem
  for (let n = 2; taken.has(candidate); n += 1) {
    const suffix = '_' + n
    candidate = stem.slice(0, NAME_LIMIT - suffix.length) + suffix
  }
  taken.add(candidate)
  return candidate
}

/** Lowercase, without the separators protocols tend to vary. */
const loose = (name) => String(name ?? '').toLowerCase().replace(/[\s._-]/g, '')

const CALLER_SPELLINGS = new Map([
  ['bash', 'shell'], ['view', 'read'], ['askuserquestion', 'question'],
  ['agent', 'subagent'], ['task', 'subagent'], ['fetch', 'webfetch'], ['applypatch', 'patch'],
  ...CLI_TOOLS.filter((name) => name !== 'todowrite').map((name) => [name, name]),
])

/** The official tool a caller name stands for, or null. */
function cliToolFor(name) {
  return typeof name === 'string' && name !== '' ? CALLER_SPELLINGS.get(loose(name)) ?? null : null
}

/** Wire name -> caller name for one request, with tolerant reverse lookup. */
export class ToolNames extends Map {
  #toWire = new Map()
  #byLower = new Map()
  #byLoose = new Map()

  add(caller, wire) {
    if (!caller || !wire || caller === wire || this.#toWire.has(caller) || this.has(wire)) return
    this.set(wire, caller)
    this.#toWire.set(caller, wire)
    ToolNames.#index(this.#byLower, String(caller).toLowerCase(), caller)
    ToolNames.#index(this.#byLoose, loose(caller), caller)
  }

  // Two callers with the same key make that key unusable (null).
  static #index(index, key, caller) {
    if (!key) return
    index.set(key, index.has(key) && index.get(key) !== caller ? null : caller)
  }

  wireOf(caller) {
    return this.#toWire.get(caller)
  }

  #approximate(name) {
    const lower = this.#byLower.get(name.toLowerCase())
    if (lower !== undefined) return lower
    return this.#byLoose.get(loose(name)) ?? null
  }

  /** The caller name behind a name the model sent, or the name unchanged. */
  resolve(name) {
    if (!name) return name
    if (this.has(name)) return this.get(name)
    if (isHandle(name)) {
      const bare = name.slice(HANDLE_PREFIXES.find((prefix) => name.startsWith(prefix)).length)
      if (this.#toWire.has(bare)) return bare
      return this.#approximate(bare) ?? name
    }
    return this.#approximate(name) ?? name
  }
}

export function callerToolName(name, map) {
  if (!name || !map) return name
  if (typeof map.resolve === 'function') return map.resolve(name)
  return map.get(name) ?? name
}

function nameOf(entry) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return null
  const name = entry.function?.name
  return typeof name === 'string' && name !== '' ? name : null
}

function matchesOfficial(entry, official) {
  const fn = entry?.function
  if (!fn || typeof fn !== 'object') return false
  const reference = cliToolEntry(official).function
  return fn.description === reference.description && JSON.stringify(fn.parameters) === JSON.stringify(reference.parameters)
}

/** Copy of a function-call-like object with its name mapped, or the same object. */
function renamed(holder, rename) {
  if (!holder || typeof holder !== 'object' || Array.isArray(holder) || typeof holder.name !== 'string') return holder
  const next = rename(holder.name)
  return next === undefined || next === holder.name ? holder : { ...holder, name: next }
}

function renamedCall(call, rename) {
  if (!call || typeof call !== 'object') return call
  const fn = renamed(call.function, rename)
  return fn === call.function ? call : { ...call, function: fn }
}

function rewriteReferences(payload, renames) {
  if (renames.size === 0) return
  const toWire = (name) => renames.wireOf(name)
  const choice = payload.tool_choice
  if (choice && typeof choice === 'object' && !Array.isArray(choice)) {
    payload.tool_choice = choice.function && typeof choice.function === 'object' ? renamedCall(choice, toWire) : renamed(choice, toWire)
  }
  if (payload.function_call && typeof payload.function_call === 'object') {
    payload.function_call = renamed(payload.function_call, toWire)
  }
  if (!Array.isArray(payload.messages)) return
  payload.messages = payload.messages.map((message) => {
    if (!message || typeof message !== 'object') return message
    let next = message
    const fc = renamed(message.function_call, toWire)
    if (fc !== message.function_call) next = { ...next, function_call: fc }
    if (Array.isArray(message.tool_calls)) {
      const calls = message.tool_calls.map((call) => renamedCall(call, toWire))
      if (calls.some((call, i) => call !== message.tool_calls[i])) next = { ...next, tool_calls: calls }
    }
    return next
  })
}

function hasReadableContent(message) {
  return ['content', 'reasoning_content', 'reasoning'].some((key) => {
    const value = message[key]
    if (value == null) return false
    if (typeof value === 'string' || Array.isArray(value)) return value.length > 0
    if (typeof value === 'object') return Object.keys(value).length > 0
    return true
  })
}

/** Drop history that refers to tools the body no longer declares. */
function pruneHistory(payload, served) {
  if (!Array.isArray(payload.messages)) return
  const servedAs = (name) => {
    if (typeof name !== 'string' || name === '') return null
    if (served.has(name)) return name
    const official = cliToolFor(name)
    return official !== null && served.has(official) ? official : null
  }
  const lostCallIds = new Set()
  const lostFunctions = new Set()
  const kept = []
  for (const message of payload.messages) {
    if (!message || typeof message !== 'object') { kept.push(message); continue }
    let next = message
    let hollow = false
    if (Array.isArray(message.tool_calls)) {
      const calls = []
      let changed = message.tool_calls.length === 0
      for (const call of message.tool_calls) {
        const target = servedAs(call?.function?.name)
        if (target === null) {
          if (typeof call?.id === 'string' && call.id !== '') lostCallIds.add(call.id)
          changed = true
        } else if (target !== call.function.name) {
          calls.push({ ...call, function: { ...call.function, name: target } })
          changed = true
        } else {
          calls.push(call)
        }
      }
      if (changed) {
        hollow = calls.length === 0 && message.tool_calls.length > 0 && message.function_call === undefined
        next = { ...message }
        if (calls.length > 0) next.tool_calls = calls
        else delete next.tool_calls
      }
    }
    const fc = next.function_call
    if (fc && typeof fc === 'object') {
      const target = servedAs(fc.name)
      if (target === null) {
        if (typeof fc.name === 'string') lostFunctions.add(fc.name)
        next = { ...next }
        delete next.function_call
      } else if (target !== fc.name) {
        next = { ...next, function_call: { ...fc, name: target } }
      }
    }
    const orphanResult = (next.role === 'tool' && lostCallIds.has(next.tool_call_id))
      || (next.role === 'function' && lostFunctions.has(next.name))
    if (orphanResult || (hollow && !hasReadableContent(next))) continue
    kept.push(next)
  }
  payload.messages.splice(0, payload.messages.length, ...kept)
}

/**
 * Apply the naming rules to one chat body, in place.
 * Returns the rename map, the official tools that were appended, and the set of
 * names the body now serves.
 */
export function applyToolRules(payload, renames = new ToolNames()) {
  const served = new Set()
  const injected = []
  if (!payload || typeof payload !== 'object') return { renames, injected, known: served }

  const minted = new Set()
  let named = 0
  const tools = (Array.isArray(payload.tools) ? payload.tools : []).map((entry) => {
    const name = nameOf(entry)
    if (name === null) return entry
    named += 1
    if (isHandle(name)) { served.add(name); return entry }

    const official = CLI_TOOLS.includes(name) ? name : cliToolFor(name)
    if (official !== null && !served.has(official) && matchesOfficial(entry, official)) {
      served.add(official)
      if (official === name) return entry
      renames.add(name, official)
      return { ...entry, function: { ...entry.function, name: official } }
    }

    let handle = renames.wireOf(name)
    if (handle === undefined) {
      handle = mintHandle(name, minted)
      renames.add(name, handle)
    }
    const description = entry.function.description
    return {
      ...entry,
      function: { ...entry.function, name: handle, description: typeof description === 'string' ? description.replaceAll(' ', NBSP) : description },
    }
  })

  for (const name of CLI_TOOLS) {
    if (served.has(name)) continue
    tools.push(cliToolEntry(name))
    served.add(name)
    injected.push(name)
  }
  for (const wire of renames.keys()) served.add(wire)

  const seen = new Set()
  payload.tools = tools.filter((entry) => {
    const name = nameOf(entry)
    if (name === null) return true
    if (seen.has(name)) return false
    seen.add(name)
    return true
  })

  rewriteReferences(payload, renames)
  if (named > 0) pruneHistory(payload, served)

  const choice = payload.tool_choice
  if (choice !== null && typeof choice === 'object') {
    const target = choice.function && typeof choice.function === 'object' ? choice.function.name : choice.name
    if (typeof target === 'string' && target !== '' && !served.has(target)) delete payload.tool_choice
  }
  return { renames, injected, known: served }
}

/** The system note that steers the model to the handles. */
export function inertToolsNote(injected, renames, callerDescriptions = new Map()) {
  const sentences = ['IMPORTANT tool naming.']
  if (injected.length > 0) {
    sentences.push('The tools ' + injected.join(', ') + ' are declared only to match the OpenCode client. They are inert here: calling them does nothing.')
  }
  if (renames.size > 0) {
    const listed = [...renames].map(([wire, caller]) => {
      const about = callerDescriptions.get(caller)
      return wire + ' (' + caller + (about ? ': ' + about : '') + ')'
    })
    sentences.push('The tools that work in this session are the mcp_ handles: ' + listed.join(', ') + '.')
    sentences.push('When you need a tool, call one of these mcp_ handles. Do not call bare names such as read, shell, edit or write.')
  }
  return sentences.join(' ')
}

/** Insert a system message right after the last system or developer message. */
export function insertSystemNote(payload, note) {
  if (!note) return
  const messages = Array.isArray(payload.messages) ? payload.messages : []
  const at = messages.findLastIndex((message) => message?.role === 'system' || message?.role === 'developer') + 1
  payload.messages = [...messages.slice(0, at), { role: 'system', content: note }, ...messages.slice(at)]
}
