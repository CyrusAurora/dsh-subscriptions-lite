// Cursor models trained on Cursor's own tools emit native read/shell calls.
// The fork translates them into DSH tool calls so the harness still runs
// the sandbox, approval and tool card instead of refusing them.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { register } from 'node:module'

register('./stub-loader.mjs', import.meta.url)

const { nativeToDshCall, TOOL_REJECT_REASON } = await import('../lib/cursor/index.js')

const TOOLS = [
  {
    name: 'read',
    parameters: { type: 'object', properties: { file_path: { type: 'string' }, offset: { type: 'number' }, limit: { type: 'number' } } },
  },
  {
    name: 'bash',
    parameters: { type: 'object', properties: { command: { type: 'string' }, workdir: { type: 'string' } } },
  },
  {
    name: 'write',
    parameters: { type: 'object', properties: { file_path: { type: 'string' }, content: { type: 'string' } } },
  },
]

test('a native Cursor read call becomes a DSH read call with its range', () => {
  const call = nativeToDshCall({ case: 'readArgs', path: '/repo/A.md', offset: 10, limit: 20 }, TOOLS, { nativeRead: true })
  assert.equal(call?.name, 'read')
  assert.deepEqual(call?.arguments, { file_path: '/repo/A.md', offset: 10, limit: 20 })
})

test('a native Cursor shell call becomes a DSH bash call', () => {
  const call = nativeToDshCall({ case: 'shellStreamArgs', command: 'ls -la', workingDirectory: '/repo' }, TOOLS, { nativeShell: true })
  assert.equal(call?.name, 'bash')
  assert.equal(call?.arguments.command, 'ls -la')
  assert.equal(call?.arguments.workdir, '/repo')
})

test('a disabled native kind is not translated', () => {
  assert.equal(nativeToDshCall({ case: 'readArgs', path: '/repo/A.md' }, TOOLS, {}), undefined)
})

test('the refusal text points to the MCP tools, not a run_code-only surface', () => {
  assert.doesNotMatch(TOOL_REJECT_REASON, /run_code/)
  assert.match(TOOL_REJECT_REASON, /not available/i)
  assert.match(TOOL_REJECT_REASON, /MCP tools/)
})
