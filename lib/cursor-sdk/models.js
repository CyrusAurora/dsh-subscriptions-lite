/**
 * SDK model-catalog helpers.
 *
 * The official @cursor/sdk returns model families with parameter variants
 * (for example Grok 4.7 exposes context, reasoning_effort and fast). DSH
 * selects a single string model id, so each SDK variant gets a stable DSH id
 * that encodes the exact ModelSelection. The id is self-describing enough to
 * recover the selection after a process restart:
 *   grok-4.7[context=256k,reasoning_effort=xhigh,fast=true]
 */

export const DEFAULT_CONTEXT_WINDOW = 200000
export const DEFAULT_MAX_TOKENS = 16384

const MODEL_NAME_COLLATOR = new Intl.Collator('en', { numeric: true, sensitivity: 'base' })

function finitePositive(value) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
}

/** Read a context value such as 256k, 500K, 1m, or a plain token count. */
export function tokenCount(value) {
  if (finitePositive(value)) return Math.floor(value)
  if (typeof value !== 'string') return undefined
  const match = /^\s*(\d+(?:\.\d+)?)\s*([kKmM]?)\s*$/.exec(value)
  if (match === null) return undefined
  const number = Number(match[1])
  const unit = match[2].toLowerCase()
  const multiplier = unit === 'k' ? 1000 : unit === 'm' ? 1000000 : 1
  const result = Math.round(number * multiplier)
  return finitePositive(result) ? result : undefined
}

export function contextWindowForParams(params) {
  const context = (params ?? []).find((entry) => String(entry?.id ?? '').toLowerCase() === 'context')
  return tokenCount(context?.value) ?? DEFAULT_CONTEXT_WINDOW
}

const MAX_MODE_KEY = '__maxMode'

/** Encode one SDK variant as a DSH model id. */
export function sdkModelId(modelId, params = [], maxMode = false) {
  const parts = (Array.isArray(params) ? params : []).map((entry) =>
    `${encodeURIComponent(String(entry.id))}=${encodeURIComponent(String(entry.value))}`,
  )
  if (maxMode === true) parts.push(`${MAX_MODE_KEY}=true`)
  if (parts.length === 0) return String(modelId)
  return `${modelId}[${parts.join(',')}]`
}

/** Recover the SDK ModelSelection from a DSH model id. */
export function parseSdkModelId(value) {
  const text = String(value ?? '')
  if (!text.endsWith(']')) return { id: text, params: [] }
  const open = text.lastIndexOf('[')
  if (open <= 0) return { id: text, params: [] }
  const encoded = text.slice(open + 1, -1)
  const params = []
  let maxMode = false
  for (const part of encoded.split(',')) {
    if (part.length === 0) continue
    const eq = part.indexOf('=')
    if (eq <= 0) return { id: text, params: [] }
    try {
      const id = decodeURIComponent(part.slice(0, eq))
      const value = decodeURIComponent(part.slice(eq + 1))
      if (id === MAX_MODE_KEY) {
        if (value !== 'true') return { id: text, params: [] }
        maxMode = true
      } else {
        params.push({ id, value })
      }
    } catch {
      return { id: text, params: [] }
    }
  }
  return { id: text.slice(0, open), params, ...(maxMode ? { maxMode: true } : {}) }
}

function variantName(model, params) {
  const base = model.displayName || model.id
  if (!params.length) return base
  const details = params.map((entry) => {
    if (entry.id === 'reasoning_effort' || entry.id === 'thought_level') return entry.value
    if (entry.id === 'context') return `${entry.value} context`
    if (entry.id === 'fast') return entry.value === 'true' ? 'fast' : 'standard'
    return `${entry.id}=${entry.value}`
  })
  return `${base} · ${details.join(' · ')}`
}

/**
 * Flatten the SDK's family + variants list into the models DSH can select.
 * Duplicate ids are collapsed, keeping the last SDK entry (the SDK response is
 * the authority for the account's current catalog).
 * @returns {Array<{id:string,name:string,selection:object,contextWindow:number,description?:string}>}
 */
export function flattenSdkModels(models) {
  const byId = new Map()
  for (const model of Array.isArray(models) ? models : []) {
    if (!model || typeof model.id !== 'string' || model.id.length === 0) continue
    const variants = Array.isArray(model.variants) && model.variants.length > 0
      ? model.variants
      : [{ params: [] }]
    for (const variant of variants) {
      const params = Array.isArray(variant?.params) ? variant.params.filter(
        (entry) => entry && typeof entry.id === 'string' && typeof entry.value === 'string',
      ) : []
      const maxMode = variant?.isMaxMode === true
      const id = sdkModelId(model.id, params, maxMode)
      const selection = { id: model.id }
      if (params.length > 0) selection.params = params.map((entry) => ({ id: entry.id, value: entry.value }))
      if (maxMode) selection.maxMode = true
      byId.set(id, {
        id,
        name: `${variantName(model, params)}${maxMode ? ' · max' : ''}`,
        selection,
        ...(model.locked === true ? { locked: true } : {}),
        contextWindow: contextWindowForParams(params),
        ...(typeof variant?.description === 'string' && variant.description.length > 0
          ? { description: variant.description }
          : typeof model.description === 'string' && model.description.length > 0
            ? { description: model.description } : {}),
      })
    }
  }
  return [...byId.values()].sort((left, right) => {
    const byName = MODEL_NAME_COLLATOR.compare(left.name, right.name)
    return byName !== 0 ? byName : MODEL_NAME_COLLATOR.compare(left.id, right.id)
  })
}

export function selectionForModelId(value) {
  const { id, params, maxMode } = parseSdkModelId(value)
  const selection = { id }
  if (params.length > 0) selection.params = params
  if (maxMode === true) selection.maxMode = true
  return selection
}

/**
 * Convert `AiService/AvailableModels` (the catalog used by local SDK runs)
 * to the same family + variant shape returned by `Cursor.models.list`.
 * The two APIs carry the same models, but the local one is account-aware and
 * also works for accounts without Cloud Agent access.
 */
export function sdkModelsFromAvailableModels(response) {
  const models = Array.isArray(response?.models) ? response.models : []
  const locked = response?.displayConfiguration?.lockedSelection
  if (locked && typeof locked.modelId === 'string' && locked.modelId !== '') {
    const model = models.find((entry) => entry?.name === locked.modelId)
    const params = Array.isArray(locked.parameters)
      ? locked.parameters.filter((entry) => entry && typeof entry.id === 'string' && typeof entry.value === 'string').map((entry) => ({ id: entry.id, value: entry.value }))
      : []
    return [{
      id: locked.modelId,
      displayName: typeof locked.displayName === 'string' && locked.displayName !== ''
        ? locked.displayName
        : (typeof model?.clientDisplayName === 'string' && model.clientDisplayName !== '' ? model.clientDisplayName : locked.modelId),
      variants: [{ params }],
      locked: true,
    }]
  }
  return models.flatMap((model) => {
    if (!model || typeof model.name !== 'string' || model.name === '') return []
    const variants = Array.isArray(model.variants) && model.variants.length > 0
      ? model.variants.map((variant) => {
          const params = Array.isArray(variant?.parameterValues)
            ? variant.parameterValues.filter((entry) => entry && typeof entry.id === 'string' && typeof entry.value === 'string').map((entry) => ({ id: entry.id, value: entry.value }))
            : []
          return {
            params,
            ...(typeof variant?.displayName === 'string' ? { displayName: variant.displayName } : {}),
            ...(variant?.isMaxMode === true ? { isMaxMode: true } : {}),
          }
        })
      : [{ params: [] }]
    return [{
      id: model.name,
      displayName: typeof model.clientDisplayName === 'string' && model.clientDisplayName !== '' ? model.clientDisplayName : model.name,
      variants,
    }]
  })
}
