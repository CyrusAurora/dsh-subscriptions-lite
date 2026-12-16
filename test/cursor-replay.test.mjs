// A compaction drops the Cursor-side conversation, so the next request rebuilds
// it from the DSH history. That replay has to stay inside a budget: an over-long
// action is truncated upstream, and a truncated replay makes the model repeat
// work it already did (2026-11-25: 22 steps, ~150k chars, nine compactions,
// HANDOFF.md read five times).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { register } from 'node:module'

register('./stub-loader.mjs', import.meta.url)

const { CursorAdapter } = await import('../lib/cursor/index.js')
const { Writer } = await import('../lib/cursor/proto.js')

function turnEndedFrame() {
  const update = new Writer().message(14, new Uint8Array()).finish()
  return { flags: 0, payload: new Writer().message(1, update).finish() }
}

function runOf() {
  const queue = [turnEndedFrame()]
  const written = []
  return {
    written,
    responseContentType: 'application/connect+proto',
    trailers: {},
    finished: false,
    frames: { next: async () => queue.shift(), pause() {}, finish() {} },
    async start() {},
    writeMessage(payload) { written.push(payload); return true },
    async waitForResponse() { return 200 },
    startHeartbeat() {},
    abort() { this.finished = true },
    close() { this.finished = true },
  }
}

function buildHistory(steps, bodyChars) {
  const body = 'x'.repeat(bodyChars)
  const messages = [{ role: 'user', content: [{ type: 'text', text: '审查交接文档并给出结论' }] }]
  for (let i = 0; i < steps; i++) {
    messages.push({ role: 'assistant', content: [{ type: 'text', text: 'step ' + i }, { type: 'tool-call', id: 'c' + i, name: 'read', arguments: '{"file_path":"/repo/FILE' + i + '.md"}' }] })
    messages.push({ role: 'user', content: [{ type: 'tool-result', toolCallId: 'c' + i, content: [{ type: 'text', text: body }] }] })
  }
  return messages
}

async function sentActionFor(messages) {
  const run = runOf()
  const adapter = new CursorAdapter({
    auth: { async accessToken() { return 't' } },
    createAgentRun: () => run,
    settings: () => ({ maxToolRounds: 4, retryCount: 0, retryIntervalMs: 0, retryHttpStatusCodes: [] }),
    idleTimeoutMs: 1000,
    progressTimeoutMs: 1000,
    idleCheckIntervalMs: 1000,
  })
  for await (const _event of adapter.stream({ model: 'composer-2.5', sessionId: 'replay-' + Math.random(), messages, tools: [{ name: 'read' }] })) { /* drain */ }
  return Buffer.from(run.written[0] ?? []).toString('utf8')
}

test('a long history is folded under the replay budget', async () => {
  const action = await sentActionFor(buildHistory(14, 9000))
  assert.ok(action.length < 120000, 'action is ' + action.length + ' bytes')
  assert.match(action, /Earlier steps of this same task, already executed/)
})

test('the newest steps keep their full result', async () => {
  const action = await sentActionFor(buildHistory(6, 2000))
  // Small history: nothing to fold, the last tool result is present in full.
  assert.ok(!action.includes('Earlier steps of this same task'))
  assert.match(action, /[TOOL RESULT]/)
})

test('a short history is replayed verbatim', async () => {
  const action = await sentActionFor([
    { role: 'user', content: [{ type: 'text', text: '只看一个文件' }] },
    { role: 'assistant', content: [{ type: 'tool-call', id: 'a', name: 'read', arguments: '{"file_path":"/repo/A.md"}' }] },
    { role: 'user', content: [{ type: 'tool-result', toolCallId: 'a', content: [{ type: 'text', text: 'A 的内容' }] }] },
  ])
  assert.match(action, /A 的内容/)
  assert.match(action, /Previous tool request: read/)
})
