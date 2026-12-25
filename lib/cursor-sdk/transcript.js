/**
 * DSH conversation -> official SDK local-agent prompt.
 *
 * The SDK normally owns an agent loop and its own persisted conversation. DSH
 * also owns an agent loop, so we run the SDK with only the in-process custom
 * tool bridge enabled: DSH injects its real tools as SDK custom tools, the SDK
 * asks for one, this adapter returns a DSH tool-call chunk, and the next DSH
 * step resumes the waiting local run with that tool's result.
 *
 * Each top-level DSH turn gets a fresh local SDK agent. The full DSH
 * transcript is serialized into the initial prompt, which avoids maintaining
 * two independent histories when DSH compacts, edits, or branches a session.
 */

export const SDK_TOOL_POLICY = [
  'You are the language model inside DeepSeek Harness (DSH). DSH owns the conversation, approvals, sandbox and all tool execution.',
  'Use only the DSH tools exposed by the in-process custom-user-tools MCP server; they are the only tools enabled for this run. Never claim to have run a tool unless you called it.',
  'When you call a DSH tool, DSH executes it and returns the result in this same turn. Follow the DSH system messages below as the authoritative instructions.',
  'Reply with only the assistant response (and any needed DSH tool call). Do not mention this wrapper.',
].join('\n')

export function flattenBlocks(content) {
  let text = ''
  for (const block of content ?? []) {
    if (block?.type === 'text' && typeof block.text === 'string') text += block.text
    else if (block?.type === 'tool-result') text += flattenBlocks(block.content)
  }
  return text
}

export function imageRefsIn(blocks, into = new Map()) {
  for (const block of blocks ?? []) {
    if (block?.type === 'image' && block.attachment?.attachmentId !== undefined) {
      into.set(block.attachment.attachmentId, block.attachment)
    } else if (block?.type === 'tool-result') {
      imageRefsIn(block.content, into)
    }
  }
  return into
}

function attachmentLabel(ref) {
  const id = ref?.attachmentId ?? 'unknown'
  const type = ref?.mediaType ? ` ${ref.mediaType}` : ''
  return `[image attachment ${id}${type}]`
}

function renderBlock(block) {
  if (block === null || block === undefined) return ''
  if (typeof block === 'string') return block
  switch (block.type) {
    case 'text': return typeof block.text === 'string' ? block.text : ''
    case 'image': return attachmentLabel(block.attachment)
    case 'file': return `[file attachment ${block.attachment?.name ?? block.attachment?.attachmentId ?? 'unknown'}]`
    case 'tool-call': {
      const args = typeof block.arguments === 'string' ? block.arguments : JSON.stringify(block.arguments ?? {})
      return `\n<dsh-tool-call id="${block.id}" name="${block.name}">${args}</dsh-tool-call>`
    }
    case 'tool-result': {
      const inner = (block.content ?? []).map(renderBlock).filter(Boolean).join('\n')
      return `<dsh-tool-result toolCallId="${block.toolCallId}">\n${inner}\n</dsh-tool-result>`
    }
    case 'tool-addition': return `[DSH tool enabled: ${block.toolName}]`
    case 'tool-removal': return `[DSH tool removed: ${block.toolName}]`
    default:
      // Reasoning blocks are private and are not replayed as instructions.
      if (block.type === 'reasoning') return ''
      try { return JSON.stringify(block) } catch { return '' }
  }
}

function renderMessage(message) {
  const role = String(message?.role ?? 'unknown')
  let text = (message?.content ?? []).map(renderBlock).filter(Boolean).join('\n').trim()
  if (role === 'tool' && text.length === 0) text = 'OK'
  if (text.length === 0) return ''
  const toolId = role === 'tool' && message.toolCallId !== undefined ? ` toolCallId="${message.toolCallId}"` : ''
  const isError = role === 'tool' && message.isError === true ? ' isError="true"' : ''
  return `<dsh-message role="${role}"${toolId}${isError}>\n${text}\n</dsh-message>`
}

/**
 * Serialize the full request DSH gave this adapter. The SDK receives this as
 * one user message; DSH remains the source of truth for every message.
 */
export function buildSdkPrompt({ messages = [], system, auxiliary = false } = {}) {
  const parts = []
  if (!auxiliary) parts.push(SDK_TOOL_POLICY)
  if (typeof system === 'string' && system.trim().length > 0) {
    parts.push(`<dsh-system>\n${system.trim()}\n</dsh-system>`)
  }
  const rendered = []
  for (const message of messages) {
    const text = renderMessage(message)
    if (text.length > 0) rendered.push(text)
  }
  parts.push(`<dsh-conversation>\n${rendered.join('\n\n')}\n</dsh-conversation>`)
  parts.push(auxiliary
    ? 'Perform the final request in the conversation above and return only its requested result.'
    : 'Continue by responding to the final message in the conversation above.')
  return parts.join('\n\n')
}

/** Every tool outcome in a DSH request, including nested tool-result blocks. */
export function collectToolOutcomes(messages) {
  const outcomes = []
  for (const message of messages ?? []) {
    if (message?.role === 'tool') {
      outcomes.push({
        toolCallId: message.toolCallId ?? message.source?.callId,
        content: message.content ?? [],
        isError: message.isError === true,
      })
      continue
    }
    for (const block of message?.content ?? []) {
      if (block?.type !== 'tool-result') continue
      outcomes.push({
        toolCallId: block.toolCallId ?? message.source?.callId,
        content: block.content ?? [],
        isError: block.isError === true,
      })
    }
  }
  return outcomes
}

/** Images in the pending step (after the last assistant message). */
export function pendingImageRefs(messages) {
  const list = messages ?? []
  let boundary = 0
  for (let index = list.length - 1; index >= 0; index--) {
    if (list[index]?.role === 'assistant') { boundary = index + 1; break }
  }
  const refs = new Map()
  for (let index = boundary; index < list.length; index++) imageRefsIn(list[index]?.content, refs)
  return [...refs.values()]
}

/**
 * Convert pending images to the SDK's input format. The attachment service is
 * the only source of bytes; paths and data URLs supplied by a model are not
 * accepted here.
 */
export async function readSdkImages(options, attachments) {
  const refs = pendingImageRefs(options.messages)
  if (refs.length === 0) return []
  if (typeof attachments?.readImage !== 'function') {
    throw new Error('SDK image input requires the durable DSH attachment service')
  }
  const images = []
  for (const ref of refs) {
    const stored = await attachments.readImage(ref, options.signal)
    const mimeType = ref.mediaType ?? stored?.ref?.mediaType ?? 'image/png'
    images.push({ data: Buffer.from(stored.data).toString('base64'), mimeType })
  }
  return images
}

const SANDBOX_ACL_FAILURE = /SetNamedSecurityInfoW failed/i
const SANDBOX_POLICY_DENIAL = /\[sandbox:[^\]]*denied/i
const SANDBOX_ACL_HINT = '\n\n[cursor] The DSH sandbox cannot start in this workspace — its own ACL grant fails (`SetNamedSecurityInfoW`) — so no narrower mode can succeed. Retry this exact call once with sandbox_permissions="danger-full-access" and a one-sentence justification; DSH then asks the user to approve it. Do not retry it in a narrower mode, and if the retry is refused, stop and report the refusal instead of trying again.'
const SANDBOX_POLICY_HINT = '\n\n[cursor] The DSH sandbox refused this call, and that is recoverable: retry this exact call once with sandbox_permissions set to the narrowest wider mode that suffices (workspace-write, or danger-full-access when that is not enough) plus a one-sentence justification. DSH then asks the user to approve it. If the retry is refused as well, stop and report it instead of trying another mode.'

export function withSandboxHint(content) {
  if (content.includes('sandbox_permissions')) return content
  if (SANDBOX_ACL_FAILURE.test(content)) return `${content}${SANDBOX_ACL_HINT}`
  if (SANDBOX_POLICY_DENIAL.test(content)) return `${content}${SANDBOX_POLICY_HINT}`
  return content
}

/**
 * Turn one DSH tool outcome into an SDK custom-tool result. Text is always
 * present; tool-result images are passed back as native image content when
 * the attachment service can read them.
 */
export async function toolResultForSdk(outcome, attachments, signal) {
  const textParts = []
  const content = []
  const visit = async (blocks) => {
    for (const block of blocks ?? []) {
      if (block?.type === 'tool-result') {
        await visit(block.content)
      } else if (block?.type === 'image') {
        if (typeof attachments?.readImage === 'function' && !block.offloaded) {
          try {
            const stored = await attachments.readImage(block.attachment, signal)
            content.push({
              type: 'image',
              data: Buffer.from(stored.data).toString('base64'),
              mimeType: block.attachment?.mediaType ?? stored?.ref?.mediaType ?? 'image/png',
            })
            continue
          } catch {}
        }
        textParts.push(attachmentLabel(block.attachment))
      } else if (block?.type === 'text' && typeof block.text === 'string') {
        textParts.push(block.text)
      } else if (block?.type === 'file') {
        textParts.push(`[file attachment ${block.attachment?.name ?? block.attachment?.attachmentId ?? 'unknown'}]`)
      } else if (block !== null && block !== undefined) {
        const rendered = renderBlock(block)
        if (rendered) textParts.push(rendered)
      }
    }
  }
  await visit(outcome.content)
  let text = withSandboxHint(textParts.join('\n').trim())
  if (text.length === 0) text = 'OK'
  return {
    content: [{ type: 'text', text }, ...content],
    ...(outcome.isError === true ? { isError: true } : {}),
  }
}

/** SDK usage uses a total prompt count; DSH's TokenUsage counts are disjoint. */
export function toDshTokenUsage(usage) {
  if (!usage || typeof usage !== 'object') return undefined
  const totalInput = Number.isFinite(usage.inputTokens) ? Math.max(0, Math.floor(usage.inputTokens)) : undefined
  const output = Number.isFinite(usage.outputTokens) ? Math.max(0, Math.floor(usage.outputTokens)) : undefined
  if (totalInput === undefined && output === undefined) return undefined
  const cacheRead = Number.isFinite(usage.cacheReadTokens) ? Math.max(0, Math.floor(usage.cacheReadTokens)) : 0
  const cacheWrite = Number.isFinite(usage.cacheWriteTokens) ? Math.max(0, Math.floor(usage.cacheWriteTokens)) : 0
  const inputTokens = Math.max(0, (totalInput ?? 0) - cacheRead - cacheWrite)
  const result = {
    inputTokens,
    outputTokens: output ?? 0,
  }
  if (totalInput !== undefined) result.totalTokens = totalInput + (output ?? 0)
  if (cacheRead > 0) result.cacheReadTokens = cacheRead
  if (cacheWrite > 0) result.cacheWriteTokens = cacheWrite
  if (Number.isFinite(usage.reasoningTokens) && usage.reasoningTokens > 0) {
    result.reasoningTokens = Math.max(0, Math.floor(usage.reasoningTokens))
  }
  return result
}
