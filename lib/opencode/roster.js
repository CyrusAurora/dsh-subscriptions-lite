/**
 * Free models from OpenCode's own listing (GET /inference/v1/models). The
 * listing mixes paid and free ids, and a paid id would bill the account, so the
 * free filter is a billing guard. Capacities and thinking menus are taken from
 * each row, not from a local table. See docs/opencode-protocol.md.
 */

/** Thinking levels pi-ai understands. */
export const THINKING_LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']

/** Free ids that carry no "free" token. */
const FREE_WITHOUT_TOKEN = new Set(['big-pickle', 'union-alpha', 'space-bunny-free'])

const DEFAULT_CONTEXT = 131072
const DEFAULT_OUTPUT = 32768

/** The id without a trailing "(variant)" part. */
export function stripVariant(model) {
  const id = String(model ?? '').trim()
  const variant = id.match(/\s*\([^()]+\)$/)
  return (variant ? id.slice(0, variant.index) : id).trim()
}

export function isFreeModel(modelId) {
  const id = stripVariant(modelId)
  if (FREE_WITHOUT_TOKEN.has(id)) return true
  return /(?:^|[-_])free(?=$|[-_.])/.test(id)
}

/** Rows from any of the listing shapes: {data}, {models} or a bare array. */
export function listingRows(payload) {
  const rows = [payload?.data, payload?.models, payload].find(Array.isArray) ?? []
  return rows.filter((row) => (typeof row === 'string' ? row.length > 0 : typeof row?.id === 'string' && row.id.length > 0))
}

/** Thinking levels a row offers, in listing order, without "off"/"none". */
export function rowEfforts(row) {
  const reasoning = row?.capabilities?.reasoning
  if (!reasoning || reasoning.supported === false || !Array.isArray(reasoning.effort)) return []
  const levels = []
  for (const level of reasoning.effort) {
    if (level === 'off' || !THINKING_LEVELS.includes(level) || levels.includes(level)) continue
    levels.push(level)
  }
  return levels
}

/** A default effort, only if the row names one it also offers. */
export function rowDefaultEffort(row) {
  const reasoning = row?.capabilities?.reasoning
  const named = reasoning?.default_effort ?? reasoning?.defaultEffort
  return typeof named === 'string' && rowEfforts(row).includes(named) ? named : undefined
}

function inputModalities(row) {
  const listed = Array.isArray(row?.modalities?.input) ? row.modalities.input : ['text']
  const image = listed.some((type) => typeof type === 'string' && type.startsWith('image/'))
  if (!image) return ['text']
  return listed.includes('text') ? ['text', 'image'] : ['image']
}

const wholePositive = (value) => (Number.isFinite(value) && value > 0 ? Math.trunc(value) : undefined)

/** The listing's name, or the id with each word capitalised. */
export function modelLabel(modelId, name) {
  if (typeof name === 'string' && name.trim()) return name.trim()
  const words = stripVariant(modelId).split(/[-_.]+/).filter(Boolean)
  return words.map((word) => (/^[0-9]/.test(word) ? word : word[0].toUpperCase() + word.slice(1))).join(' ')
}

function canSwitchOffThinking(row) {
  const reasoning = row.capabilities?.reasoning
  return Array.isArray(reasoning?.effort) ? reasoning.effort.includes('none') : reasoning?.toggle === true
}

/** Free chat models that support tools, sorted by id. */
export function readFreeModels(payload) {
  const byId = new Map()
  for (const listed of listingRows(payload)) {
    const row = typeof listed === 'string' ? { id: listed } : listed
    const id = stripVariant(row.id)
    if (!id || byId.has(id) || !isFreeModel(id)) continue
    if (row.type !== undefined && row.type !== 'chat') continue
    if (row.capabilities?.tools?.supported === false) continue
    byId.set(id, {
      id,
      name: modelLabel(id, row.name),
      contextWindow: wholePositive(row.limit?.context) ?? DEFAULT_CONTEXT,
      maxTokens: wholePositive(row.limit?.output) ?? DEFAULT_OUTPUT,
      inputModalities: inputModalities(row),
      toolcall: true,
      efforts: rowEfforts(row),
      defaultReasoningEffort: rowDefaultEffort(row),
      canDisableThinking: canSwitchOffThinking(row),
    })
  }
  return [...byId.values()].sort((a, b) => a.id.localeCompare(b.id))
}

/** pi-ai's thinkingLevelMap with every level pinned; null marks a level not offered. */
export function pinnedThinkingLevels(efforts) {
  if (efforts.length === 0) return undefined
  return Object.fromEntries(THINKING_LEVELS.map((level) => [level, efforts.includes(level) ? level : null]))
}

/** Thinking levels of a catalog entry (older entries call them variants). */
export function entryEfforts(entry) {
  const levels = entry?.efforts ?? entry?.variants ?? []
  return Array.isArray(levels) ? levels.filter((level) => level !== 'off' && THINKING_LEVELS.includes(level)) : []
}

/** A catalog entry in the shape the settings page and adapter read. */
export function toSettingsEntry(entry) {
  const efforts = entry.efforts ?? []
  return {
    id: entry.id,
    name: entry.name,
    displayName: entry.name,
    contextWindow: entry.contextWindow,
    maxTokens: entry.maxTokens,
    inputModalities: entry.inputModalities,
    reasoning: efforts.length > 0,
    toolcall: entry.toolcall !== false,
    efforts,
    defaultReasoningEffort: entry.defaultReasoningEffort,
    canDisableThinking: entry.canDisableThinking === true,
  }
}
