/**
 * The OpenCode provider's request/response adapter, plugged into pi-ai as a chat
 * completions API.
 *
 * pi-ai already speaks standard OpenAI chat completions: it converts the DSH
 * conversation into messages and tool declarations, posts them, and parses the
 * streamed tool_calls back into pi-ai events. This module adds only the three
 * things the free lane requires, around that unmodified transport:
 *
 *  1. CLI identity headers, rebuilt per request (gateway.js). Without them the
 *     upstream answers 429 FreeUsageLimitError however valid the body is.
 *  2. Body shaping (client-profile.js + surface.js): the CLI system prompt, its
 *     13 tool definitions, caller tools renamed to mcp_ handles, and the history
 *     rewritten to match.
 *  3. Name restoration on the response path, so the host sees its own tool names
 *     even though the wire carried handles.
 *
 * There is no JSON envelope anywhere: tools go out as standard OpenAI tools and
 * come back as standard tool_calls.
 */

import { openAICompletionsApi } from '@earendil-works/pi-ai/api/openai-completions.lazy'
import { prependCliPrompt } from './client-profile.js'
import { insertSystemNote, callerToolName, applyToolRules, ToolNames, inertToolsNote } from './surface.js'
import { cliHeaders, conversationSession, DEFAULT_MAX_COMPLETION_TOKENS } from './gateway.js'

const TITLE_CUE = /\b(?:generate|write|create|suggest|come up with)\b[^.\n]{0,40}\btitle\b|\btitle (?:for|of) (?:this|the) (?:conversation|chat|session|exchange|request)\b|\bconversation title\b|\bsummari[sz]e (?:this|the) conversation\b/i

function plainText(content) {
  if (typeof content === 'string') return content
  return Array.isArray(content) ? content.map((part) => part?.text ?? '').join('\n') : ''
}

/**
 * Is this a title-generation call? Those go out exactly as written: the free
 * tier refuses a toolless title call that carries the agent tool list. The test
 * is narrow on purpose: no tools, no tool_choice, one to three
 * user/system/developer turns, and a request for a title in the text.
 */
export function looksLikeTitleCall(body) {
  if (!body || typeof body !== 'object' || body.tool_choice !== undefined) return false
  if (Array.isArray(body.tools) && body.tools.length > 0) return false
  if (!Array.isArray(body.messages)) return false
  const turns = body.messages.filter((message) => message && typeof message === 'object')
  if (turns.length === 0 || turns.length > 3) return false
  if (!turns.every((message) => ['user', 'system', 'developer'].includes(message.role))) return false
  return turns.some((message) => TITLE_CUE.test(plainText(message.content)))
}

/** Caller tool name -> its own description, captured before shaping rewrites the body. */
function callerDescriptions(payload) {
  const descriptions = new Map()
  for (const entry of Array.isArray(payload.tools) ? payload.tools : []) {
    const name = entry?.function?.name
    if (typeof name !== 'string' || name === '') continue
    const description = typeof entry.function.description === 'string'
      ? entry.function.description.replace(/\s+/g, ' ').trim().slice(0, 120)
      : ''
    descriptions.set(name, description)
  }
  return descriptions
}

/**
 * Shape one outbound chat body for the free lane, in place.
 *
 * Steps: the CLI prompt first, then the tool naming pass, then the note about
 * the inert official tools. Running it twice changes nothing more.
 *
 * Returns false for a title request, which must ship unshaped.
 */
export function shapeChatBody(payload, renames, { log } = {}) {
  if (!payload || typeof payload !== 'object') return false
  if (looksLikeTitleCall(payload)) return false

  prependCliPrompt(payload, { model: payload.model })

  const descriptions = callerDescriptions(payload)
  const { injected } = applyToolRules(payload, renames)
  if (injected.length > 0) insertSystemNote(payload, inertToolsNote(injected, renames, descriptions))

  // The v2 client never ships tool_choice "none"; a body carrying it is refused.
  if (payload.tool_choice === 'none'
    || (payload.tool_choice !== null && typeof payload.tool_choice === 'object' && payload.tool_choice.type === 'none')) {
    delete payload.tool_choice
  }
  if (payload.max_tokens === undefined && payload.max_completion_tokens === undefined) {
    payload.max_completion_tokens = DEFAULT_MAX_COMPLETION_TOKENS
  }
  if (payload.stream === true) payload.stream_options = { ...(payload.stream_options ?? {}), include_usage: true }
  if (log) log('shaped chat body: tools=' + (payload.tools?.length ?? 0) + ' renames=' + renames.size + ' injected=' + injected.length)
  return true
}

/**
 * The pi-ai API implementation for this provider.
 *
 * Identical wrapper for stream and streamSimple because pi-ai's simple path
 * forwards headers, onPayload and sessionId into the completions path (see its
 * api/simple-options.js buildBaseOptions).
 */
export function opencodeChatApi({ log } = {}) {
  const base = openAICompletionsApi()
  const run = (method) => (model, context, options) => {
    const renames = new ToolNames()
    const session = conversationSession(options?.sessionId)
    // The credential itself is supplied by the provider's auth (pi-ai turns it into
    // the Authorization header), so only the client-fingerprint headers are added.
    const headers = cliHeaders({ session })
    delete headers.authorization
    const callerOnPayload = options?.onPayload
    const inner = base[method](model, context, {
      ...options,
      headers: { ...(options?.headers ?? {}), ...headers },
      onPayload: async (payload, payloadModel) => {
        const replaced = await callerOnPayload?.(payload, payloadModel)
        const body = replaced ?? payload
        try {
          shapeChatBody(body, renames, { log })
        } catch (error) {
          log?.('chat body shaping failed: ' + (error?.message ?? error))
        }
        return body
      },
    })
    return restoreToolNames(inner, renames, log)
  }
  return { stream: run('stream'), streamSimple: run('streamSimple') }
}

/**
 * Map the wire handles in an assistant event stream back to the caller's names.
 *
 * The tool-call block objects are shared between the start/delta/end events and
 * the final message, so renaming the block in place fixes every later view of it.
 * An error event carries its own message and is handled the same way.
 */
export async function* restoreToolNames(source, renames, log) {
  try {
    for await (const event of source) {
      if (event && (event.type === 'toolcall_start' || event.type === 'toolcall_delta' || event.type === 'toolcall_end')) {
        const block = event.partial?.content?.[event.contentIndex]
        if (block?.type === 'toolCall' && typeof block.name === 'string' && block.name !== '') {
          block.name = callerToolName(block.name, renames)
        }
        if (event.toolCall?.name) event.toolCall.name = callerToolName(event.toolCall.name, renames)
      }
      if (event && (event.type === 'done' || event.type === 'error')) {
        const message = event.type === 'done' ? event.message : event.error
        for (const block of Array.isArray(message?.content) ? message.content : []) {
          if (block?.type === 'toolCall' && typeof block.name === 'string' && block.name !== '') {
            block.name = callerToolName(block.name, renames)
          }
        }
      }
      yield event
    }
  } catch (error) {
    log?.('chat stream ended with an error: ' + (error?.message ?? error))
    throw error
  }
}
