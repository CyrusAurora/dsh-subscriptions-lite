import test from 'node:test'
import assert from 'node:assert/strict'
import { cliToolEntry } from '../lib/opencode/client-profile.js'
import {
  mintHandle, isHandle, callerToolName, applyToolRules, inertToolsNote,
} from '../lib/opencode/surface.js'

const NBSP = '\u00a0'

function callerTool(name, description, parameters = { type: 'object', properties: { x: { type: 'string' } } }) {
  return { type: 'function', function: { name, description, parameters } }
}

function body(tools, messages = [{ role: 'system', content: 'You are DSH.' }, { role: 'user', content: 'hi' }]) {
  return { model: 'deepseek-v4.1-flash-free', messages, tools }
}

const declared = (payload) => payload.tools.map((tool) => tool.function.name)

test('caller tools are renamed to opaque handles and the official set completes the body', () => {
  const payload = body([callerTool('bash', 'Run a shell command')])
  const { renames, injected } = applyToolRules(payload)
  const wire = renames.wireOf('bash')
  assert.ok(isHandle(wire))
  assert.equal(renames.resolve(wire), 'bash')
  // 13 official declarations plus the one caller handle.
  assert.equal(payload.tools.length, 14)
  assert.deepEqual(injected, ['edit', 'glob', 'grep', 'patch', 'question', 'read', 'shell', 'skill', 'subagent', 'todowrite', 'webfetch', 'websearch', 'write'])
  assert.ok(declared(payload).includes('shell'))
  assert.ok(declared(payload).includes(wire))
  assert.ok(!declared(payload).includes('bash'))
  // The official shell is the official definition, byte for byte.
  const shell = payload.tools.find((tool) => tool.function.name === 'shell')
  assert.deepEqual(shell, cliToolEntry('shell'))
})

test('a caller tool with an official spelling is never declared under the official name', () => {
  const payload = body([
    callerTool('bash', 'Run a shell command'),
    callerTool('read', 'Read a file'),
  ])
  const { renames } = applyToolRules(payload)
  // Both fold onto official spellings (bash -> shell, read -> read) and both must
  // ride under opaque handles; the official definitions keep the names instead.
  assert.ok(isHandle(renames.wireOf('bash')))
  assert.ok(isHandle(renames.wireOf('read')))
  const names = declared(payload)
  assert.equal(names.filter((name) => name === 'read').length, 1)
  assert.equal(names.filter((name) => name === 'shell').length, 1)
  const read = payload.tools.find((tool) => tool.function.name === 'read')
  assert.deepEqual(read, cliToolEntry('read'))
})

test('a declaration that already is the official definition keeps its name and is not duplicated', () => {
  const payload = body([cliToolEntry('read'), callerTool('bash', 'Run a shell command')])
  const { renames, injected } = applyToolRules(payload)
  assert.equal(renames.wireOf('read'), undefined)
  assert.ok(!injected.includes('read'))
  assert.equal(declared(payload).filter((name) => name === 'read').length, 1)
  assert.equal(payload.tools.length, 14)
})

test('history references follow the rename and calls to unserved tools are dropped', () => {
  const payload = body([callerTool('bash', 'Run a shell command')], [
    { role: 'system', content: 'You are DSH.' },
    { role: 'user', content: 'run it' },
    {
      role: 'assistant',
      content: null,
      tool_calls: [
        { id: 'call_kept', type: 'function', function: { name: 'bash', arguments: '{"x":"1"}' } },
        { id: 'call_gone', type: 'function', function: { name: 'gone_tool', arguments: '{}' } },
      ],
    },
    { role: 'tool', tool_call_id: 'call_kept', content: 'ok' },
    { role: 'tool', tool_call_id: 'call_gone', content: 'stale' },
    { role: 'user', content: 'and the tool result?' },
  ])
  const { renames } = applyToolRules(payload)
  const wire = renames.wireOf('bash')
  const assistant = payload.messages.find((message) => message.role === 'assistant')
  assert.deepEqual(assistant.tool_calls.map((call) => call.function.name), [wire])
  const toolResults = payload.messages.filter((message) => message.role === 'tool')
  assert.deepEqual(toolResults.map((message) => message.tool_call_id), ['call_kept'])
  // model-visible name for the call is the caller's own again
  assert.equal(callerToolName(assistant.tool_calls[0].function.name, renames), 'bash')
})

test('caller descriptions are de-literalised while the official bytes stay exact', () => {
  const payload = body([callerTool('bash', 'Run a shell command')])
  applyToolRules(payload)
  const caller = payload.tools.find((tool) => tool.function.name.startsWith('mcp_'))
  assert.ok(caller.function.description.includes(NBSP))
  assert.ok(!caller.function.description.includes(' '))
  // The official definitions are compared verbatim upstream: no NBSP there.
  const shell = payload.tools.find((tool) => tool.function.name === 'shell')
  assert.ok(shell.function.description.includes(' '))
  assert.ok(!shell.function.description.includes(NBSP))
})

test('callerToolName maps handles back and leaves a genuine MCP name alone', () => {
  const payload = body([callerTool('bash', 'Run a shell command')])
  const { renames } = applyToolRules(payload)
  const wire = renames.wireOf('bash')
  assert.equal(callerToolName(wire, renames), 'bash')
  // A real MCP tool name is not a handle shape, so it survives untouched.
  assert.equal(callerToolName('mcp__github__search', renames), 'mcp__github__search')
  assert.equal(isHandle(mintHandle('other_tool', new Set())), true)
})

test('the tool note names the inert official tools and the real handles', () => {
  const payload = body([callerTool('bash', 'Run a shell command')])
  const { renames, injected } = applyToolRules(payload)
  const note = inertToolsNote(injected, renames, new Map([['bash', 'Run a shell command']]))
  assert.match(note, /inert/)
  assert.match(note, /shell/)
  assert.ok(note.includes(renames.wireOf('bash') + ' (bash: Run a shell command)'))
})