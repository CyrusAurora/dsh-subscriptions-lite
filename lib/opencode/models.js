/**
 * A free-lane catalog entry projected into a pi-ai model descriptor.
 *
 * Kept apart from index.js so it can be exercised without the host's peer
 * dependencies (the registration module imports @deepseek-ai/*, which only the
 * DSH runtime provides).
 */

import { pinnedThinkingLevels, entryEfforts } from './roster.js'
import { CHAT_API_BASE, OPENCODE_ORIGIN } from './gateway.js'

const NO_COST = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }

/**
 * Clamp a catalog entry's token limits into a range DSH accepts.
 *
 * A listing row may omit either limit; a 0 context window is rejected by the host
 * as invalid context metadata, so any non-positive number is treated as missing.
 * maxTokens stays strictly below contextWindow.
 */
export function safeLimits(entry) {
  const contextWindow = entry.contextWindow > 0 ? entry.contextWindow : 128000
  let maxTokens = entry.maxTokens > 0 ? entry.maxTokens : 8192
  if (maxTokens >= contextWindow) maxTokens = Math.floor(contextWindow / 2)
  return { contextWindow, maxTokens }
}

/**
 * Build one pi-ai model descriptor pointed at the upstream inference endpoint.
 *
 * The model is a standard OpenAI chat-completions model: the provider's api
 * (lib/opencode/chat.js) supplies the fingerprint headers and the tool shaping,
 * so nothing host-specific lives in the descriptor.
 */
export function toPiModel(entry, providerId) {
  const { contextWindow, maxTokens } = safeLimits(entry)
  const efforts = entryEfforts(entry)
  const thinking = pinnedThinkingLevels(efforts)
  return {
    id: entry.id,
    name: entry.name,
    api: 'openai-completions',
    provider: providerId,
    baseUrl: OPENCODE_ORIGIN + CHAT_API_BASE,
    input: entry.inputModalities ?? ['text'],
    cost: NO_COST,
    contextWindow,
    maxTokens,
    // The host lists efforts only when this is true (pi-ai getSupportedThinkingLevels).
    reasoning: Boolean(thinking),
    ...(entry.defaultReasoningEffort ? { defaultEffort: entry.defaultReasoningEffort } : {}),
    ...(thinking ? { thinkingLevelMap: thinking } : {}),
    compat: { supportsReasoningEffort: Boolean(thinking) },
  }
}
