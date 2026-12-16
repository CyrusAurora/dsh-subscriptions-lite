import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import {
  CHAT_API_BASE, LISTING_PATH, cliHeaders, isValidSessionId, newSessionId,
  phaseAge, conversationSession, readSessionPhase,
} from '../lib/opencode/gateway.js'
import { prependCliPrompt, cliToolEntry, CLI_PROMPT_FIRST_LINE } from '../lib/opencode/client-profile.js'
import {
  insertSystemNote, mintHandle, isHandle, applyToolRules, ToolNames,
} from '../lib/opencode/surface.js'
import { readFreeModels, isFreeModel } from '../lib/opencode/roster.js'
import { looksLikeTitleCall } from '../lib/opencode/chat.js'

const DAY = 24 * 60 * 60 * 1000
const tool = (name, description = 'Do a thing', parameters = { type: 'object', properties: {} }) =>
  ({ type: 'function', function: { name, description, parameters } })
const names = (payload) => payload.tools.map((entry) => entry.function.name)

test('spec: endpoints', () => {
  assert.equal(CHAT_API_BASE + '/chat/completions', '/inference/openai/v1/chat/completions')
  assert.equal(LISTING_PATH, '/inference/v1/models')
})

test('spec: the session time field is the complement of (phase * 4096 + counter)', () => {
  const now = Date.UTC(2026, 11, 16, 12, 30)
  const id = newSessionId('spec-seed', now)
  assert.equal(id.length, 30)
  const field = 2 ** 48 - 1 - parseInt(id.slice(4, 16), 16)
  assert.ok(field % 4096 < 64)
  assert.equal(readSessionPhase(id), Math.floor(field / 4096))
  const age = phaseAge(readSessionPhase(id), now)
  assert.ok(age >= 0 && age < 30 * DAY)
  assert.equal(newSessionId('spec-seed', now), id)
  assert.equal(newSessionId(id, now), id)
})

test('spec: phase age wraps around the 2^36 ms cycle', () => {
  const cycle = 2 ** 36
  assert.equal(phaseAge(cycle - 10, cycle * 5 + 5), 15)
  assert.equal(readSessionPhase('ses_not-an-id'), null)
  assert.equal(isValidSessionId('ses_' + '0'.repeat(12) + 'a'.repeat(14)), false)
})

test('spec: an empty conversation key shares one global session', () => {
  assert.equal(conversationSession(''), conversationSession(undefined))
  assert.equal(conversationSession('  '), conversationSession('global'))
})

test('spec: child session, token, project and accept headers', () => {
  const headers = cliHeaders({ session: 's1', childSession: 's2', authorization: 'tok', project: 'global', accept: 'text/event-stream' })
  assert.equal(headers['x-opencode-session-id'], 's2')
  assert.equal(headers['x-opencode-session'], 's1')
  assert.equal(headers.authorization, 'Bearer tok')
  assert.equal(headers['x-opencode-project'], 'global')
  assert.equal(headers.accept, 'text/event-stream')
  const [a, b] = [cliHeaders({ session: 's' }), cliHeaders({ session: 's' })]
  assert.notEqual(a['x-opencode-project'], b['x-opencode-project'])
  assert.equal(a.b3.split('-')[0], a.traceparent.split('-')[1])
})

test('spec: handles are mcp_ plus 12 hex of sha256(name), with _n on collision', () => {
  const taken = new Set()
  const expected = 'mcp_' + createHash('sha256').update('bash').digest('hex').slice(0, 12)
  assert.equal(mintHandle('bash', taken), expected)
  assert.equal(mintHandle('bash', taken), expected + '_2')
  assert.equal(isHandle(expected + '_2'), true)
  assert.equal(isHandle('clint_0123456789ab'), true)
  assert.equal(isHandle('mcp__github__search'), false)
  assert.equal(isHandle('mcp_0123456789AB'), false)
})

test('spec: a caller spelling with the exact official definition rides under the official name', () => {
  const exact = cliToolEntry('shell')
  const payload = { messages: [], tools: [{ ...exact, function: { ...exact.function, name: 'bash' } }] }
  const { renames, injected } = applyToolRules(payload)
  assert.equal(renames.wireOf('bash'), 'shell')
  assert.equal(renames.resolve('shell'), 'bash')
  assert.ok(!injected.includes('shell'))
  assert.equal(names(payload).filter((name) => name === 'shell').length, 1)
  assert.equal(payload.tools.length, 13)
})

test('spec: only the top-level description gets NBSP; parameters keep their bytes', () => {
  const parameters = { type: 'object', properties: { q: { type: 'string', description: 'a b c' } } }
  const payload = { messages: [], tools: [tool('lookup', 'find a thing', parameters)] }
  applyToolRules(payload)
  const entry = payload.tools.find((item) => item.function.name.startsWith('mcp_'))
  assert.equal(entry.function.description, 'find\u00a0a\u00a0thing')
  assert.deepEqual(entry.function.parameters, parameters)
})

test('spec: duplicates are declared once, handles pass through, references follow the rename', () => {
  const payload = {
    tools: [tool('lookup'), tool('lookup'), tool('mcp_0123456789ab')],
    tool_choice: { type: 'function', function: { name: 'lookup' } },
    messages: [],
  }
  const { renames } = applyToolRules(payload)
  const wire = renames.wireOf('lookup')
  assert.equal(names(payload).filter((name) => name === wire).length, 1)
  assert.ok(names(payload).includes('mcp_0123456789ab'))
  assert.equal(payload.tool_choice.function.name, wire)
})

test('spec: a tool_choice naming an undeclared tool is removed', () => {
  const payload = { tools: [tool('lookup')], tool_choice: { type: 'function', function: { name: 'elsewhere' } }, messages: [] }
  applyToolRules(payload)
  assert.equal(payload.tool_choice, undefined)
})

test('spec: history for unserved tools goes, with results and hollow turns', () => {
  const payload = {
    tools: [tool('lookup')],
    messages: [
      { role: 'user', content: 'go' },
      { role: 'assistant', content: '', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'gone', arguments: '{}' } }] },
      { role: 'tool', tool_call_id: 'c1', content: 'x' },
      { role: 'assistant', content: 'kept text', tool_calls: [{ id: 'c2', type: 'function', function: { name: 'gone', arguments: '{}' } }] },
      { role: 'assistant', content: null, function_call: { name: 'old_fn', arguments: '{}' } },
      { role: 'function', name: 'old_fn', content: 'y' },
      { role: 'assistant', content: null, tool_calls: [{ id: 'c3', type: 'function', function: { name: 'view', arguments: '{}' } }] },
    ],
  }
  applyToolRules(payload)
  const roles = payload.messages.map((message) => message.role)
  assert.deepEqual(roles, ['user', 'assistant', 'assistant', 'assistant'])
  assert.equal(payload.messages[1].content, 'kept text')
  assert.equal(payload.messages[1].tool_calls, undefined)
  assert.equal(payload.messages[2].function_call, undefined)
  // view is a caller spelling of the official read tool, which the body serves
  assert.equal(payload.messages[3].tool_calls[0].function.name, 'read')
})

test('spec: a name that matches two caller tools loosely is left alone', () => {
  const map = new ToolNames()
  map.add('Lookup', 'mcp_aaaaaaaaaaaa')
  map.add('lookup', 'mcp_bbbbbbbbbbbb')
  assert.equal(map.resolve('LOOKUP'), 'LOOKUP')
  assert.equal(map.resolve('mcp_bbbbbbbbbbbb'), 'lookup')
  map.add('read_file', 'mcp_cccccccccccc')
  assert.equal(map.resolve('readFile'), 'read_file')
})

test('spec: the note goes after the last system or developer message', () => {
  const payload = { messages: [{ role: 'system', content: 'a' }, { role: 'developer', content: 'b' }, { role: 'user', content: 'c' }] }
  insertSystemNote(payload, 'note')
  assert.deepEqual(payload.messages.map((message) => message.content), ['a', 'b', 'note', 'c'])
})

test('spec: the CLI prompt is filled, prepended once, and keeps the caller text', () => {
  const payload = { model: 'm', messages: [{ role: 'system', content: [{ type: 'text', text: 'Mine.' }] }] }
  assert.equal(prependCliPrompt(payload), true)
  const [first, second] = payload.messages[0].content
  assert.ok(first.text.startsWith(CLI_PROMPT_FIRST_LINE))
  assert.ok(!first.text.includes('${'))
  assert.ok(first.text.includes('Prefer dedicated tools over shell commands'))
  assert.equal(second.text, 'Mine.')
  assert.equal(prependCliPrompt(payload), false)
  const bare = { messages: [{ role: 'user', content: 'hi' }] }
  prependCliPrompt(bare)
  assert.equal(bare.messages[0].role, 'system')
  assert.ok(!cliToolEntry('shell').function.description.includes('${'))
})

test('spec: free filter, image input and the thinking off switch', () => {
  assert.equal(isFreeModel('x-free'), true)
  assert.equal(isFreeModel('freeway'), false)
  assert.equal(isFreeModel('union-alpha'), true)
  const [entry] = readFreeModels({ data: [{ id: 'm-free', type: 'chat', modalities: { input: ['text', 'image/png'] }, capabilities: { reasoning: { effort: ['none', 'high'] } } }] })
  assert.deepEqual(entry.inputModalities, ['text', 'image'])
  assert.deepEqual(entry.efforts, ['high'])
  assert.equal(entry.canDisableThinking, true)
  assert.equal(readFreeModels({ data: [{ id: 'paid-model' }, { id: 'e-free', type: 'embedding' }] }).length, 0)
})

test('spec: title calls are recognised narrowly', () => {
  assert.equal(looksLikeTitleCall({ messages: [{ role: 'user', content: 'Generate a title for this conversation.' }] }), true)
  assert.equal(looksLikeTitleCall({ messages: [{ role: 'user', content: 'Generate a title' }], tools: [tool('x')] }), false)
  assert.equal(looksLikeTitleCall({ messages: [{ role: 'assistant', content: 'Generate a title' }] }), false)
  assert.equal(looksLikeTitleCall({ messages: [{ role: 'user', content: 'Fix the bug in main.js' }] }), false)
})
