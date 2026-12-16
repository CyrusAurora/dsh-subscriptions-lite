/**
 * Shared, profile-scoped settings for the three subscription providers.
 *
 * The file lives next to the Grok token under `$DSH_HOME/subscriptions-lite/`.
 * Every host module (Grok, OpenCode, Cursor, control RPC) reads it through
 * `providerSettings()` so the unified settings page has one source of truth.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { homedir } from 'node:os'

export const DEFAULT_SETTINGS = {
  providers: { grok: true, cursor: true, opencode: true, 'agnes-free': true, 'openrouter-free': true, 'commandcode-free': true },
  hidden: { grok: [], cursor: [], opencode: [], 'agnes-free': [], 'openrouter-free': [], 'commandcode-free': [] },
}

export function settingsFile() {
  return join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'subscriptions-lite', 'settings.json')
}

function merge(raw) {
  const base = structuredClone(DEFAULT_SETTINGS)
  if (!raw || typeof raw !== 'object') return base
  for (const name of Object.keys(base.providers)) {
    if (raw.providers && typeof raw.providers[name] === 'boolean') base.providers[name] = raw.providers[name]
    if (raw.hidden && Array.isArray(raw.hidden[name])) {
      base.hidden[name] = raw.hidden[name].filter((id) => typeof id === 'string')
    }
  }
  return base
}

export function loadSettings() {
  try {
    return merge(JSON.parse(readFileSync(settingsFile(), 'utf8')))
  } catch {
    return merge(null)
  }
}

export function saveSettings(next) {
  const value = merge(next)
  const file = settingsFile()
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
  writeFileSync(file, JSON.stringify(value, null, 2), { mode: 0o600 })
  return value
}

/** Settings for one provider, with cheap defaults when the file is absent. */
export function providerSettings(name) {
  const all = loadSettings()
  return { enabled: all.providers[name] !== false, hidden: all.hidden[name] ?? [] }
}
