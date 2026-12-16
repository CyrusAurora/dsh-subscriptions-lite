/**
 * What the OpenCode v2.2.3 CLI puts in a chat body: its system prompt and its 13
 * tool definitions. Both assets come from the sst/opencode v2.2.3 tag (MIT, see
 * THIRD_PARTY_NOTICES) and must stay byte-identical, because the free tier
 * compares them. See docs/opencode-protocol.md.
 */

import { readFileSync } from 'node:fs'

const asset = (file) => readFileSync(new URL('./assets/' + file, import.meta.url), 'utf8')

export const CLI_TOOLS = Object.freeze([
  'edit', 'glob', 'grep', 'patch', 'question', 'read', 'shell',
  'skill', 'subagent', 'todowrite', 'webfetch', 'websearch', 'write',
])

let contracts
function contract(name) {
  contracts ??= JSON.parse(asset('ofm-tool-contracts.json'))
  return Object.hasOwn(contracts, name) ? contracts[name] : undefined
}

const PLATFORM_LABEL = { darwin: ['macOS', 'bash'], linux: ['Linux', 'bash'], win32: ['Windows', 'powershell'] }

function fillShellTemplate(text, platform = process.platform) {
  const [os, shell] = PLATFORM_LABEL[platform] ?? [platform, 'bash']
  return text.replaceAll('${OS}', os).replaceAll('${shell}', shell)
}

/** One official tool as an OpenAI chat tool entry. */
export function cliToolEntry(name) {
  const source = contract(name)
  let description = source?.description ?? 'Agent tool ' + name
  if (name === 'shell') description = fillShellTemplate(description)
  return {
    type: 'function',
    function: {
      name,
      description,
      parameters: source?.parameters == null ? { type: 'object', properties: {} } : structuredClone(source.parameters),
      strict: false,
    },
  }
}

// ---- system prompt ---------------------------------------------------------

let promptTemplate
const template = () => (promptTemplate ??= asset('ofm-agent-context.txt'))

/** First line of the CLI prompt; its presence means the prompt is already in. */
export const CLI_PROMPT_FIRST_LINE = 'You are an AI agent running in OpenCode, a coding agent harness.'

// The guidance lines the CLI fills into its prompt for the shell, write and edit
// tools (packages/core/src/session/system-prompt.ts at v2.2.3).
const GUIDANCE = {
  shell: [
    '- Prefer dedicated tools over shell commands; fall back to the shell when a tool cannot do what you need.',
    '- Do not chain shell commands with separators like `echo "====";` or `printf \'---\'`; the output becomes noisy in a way that makes the user\'s side of the conversation worse.',
  ],
  write: [
    '- Use the write tool to create files or completely replace their content. Prefer using the edit tool for targeted changes.',
  ],
  edit: [
    '- Use the edit tool for targeted changes to existing text files. It replaces the exact text in `oldString` with `newString`, and the values must differ. By default, `oldString` must occur exactly once. If it occurs multiple times, include more surrounding context to make it unique or set `replaceAll` to true to replace every occurrence.',
  ],
}

function renderPrompt(toolNames) {
  const tools = toolNames == null ? CLI_TOOLS : [...toolNames]
  const lines = ['shell', 'write', 'edit'].filter((tool) => tools.includes(tool)).flatMap((tool) => GUIDANCE[tool])
  return template().replace('${OPENCODE_TOOL_GUIDANCE}', lines.join('\n'))
}

function environmentBlock(model, directory = process.cwd()) {
  return [
    'Model: ' + (String(model ?? '').replace(/^opencode\//, '').trim() || 'unknown'),
    'Here is some useful information about the environment you are running in:',
    '<env>',
    '  Working directory: ' + directory,
    '  Workspace root folder: ' + directory,
    '  Platform: ' + process.platform,
    '</env>',
    "Today's date: " + new Date().toDateString(),
  ].join('\n')
}

function systemText(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.map((part) => (typeof part === 'string' ? part : typeof part?.text === 'string' ? part.text : '')).join('\n')
}

/**
 * Put the CLI prompt in front of the caller's system text. Returns false when
 * the body already has it.
 */
export function prependCliPrompt(payload, { workDir, model, toolNames } = {}) {
  if (!payload || typeof payload !== 'object') return false
  const messages = Array.isArray(payload.messages) ? payload.messages : []
  const isSystem = (message) => message?.role === 'system' || message?.role === 'developer'
  if (messages.some((message) => isSystem(message) && systemText(message.content).includes(CLI_PROMPT_FIRST_LINE))) return false

  const prompt = renderPrompt(toolNames) + environmentBlock(model ?? payload.model, workDir)
  const first = messages.findIndex(isSystem)
  if (first === -1) {
    payload.messages = [{ role: 'system', content: prompt }, ...messages]
    return true
  }
  const own = messages[first].content
  let content
  if (Array.isArray(own)) content = [{ type: 'text', text: prompt }, ...own]
  else if (typeof own === 'string' && own.trim() !== '') content = prompt + '\n\n' + own
  else content = prompt
  messages[first] = { ...messages[first], content }
  return true
}
