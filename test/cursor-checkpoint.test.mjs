// DSH replaces an earlier span with a summary message that carries its own
// preamble ("This is an automatically generated checkpoint…"). That summary is
// the durable record of everything before it, so a replay must show it as
// CHECKPOINT and must never fold it away.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { register } from 'node:module'

register('./stub-loader.mjs', import.meta.url)

const { CursorAdapter } = await import('../lib/cursor/index.js')
const { Writer } = await import('../lib/cursor/proto.js')

function turnEnded() {
  return { flags: 0, payload: new Writer().message(1, new Writer().message(14, new Uint8Array()).finish()).finish() }
}

async function actionFor(messages) {
  const queue = [turnEnded()]
  const written = []
  const run = {
    written,
    responseContentType: 'application/connect+proto',
    trailers: {},
    finished: false,
    frames: { next: async () => queue.shift(), pause() {}, finish() {} },
    async start() {},
    writeMessage(p) { written.push(p); return true },
    async waitForResponse() { return 200 },
    startHeartbeat() {},
    abort() { this.finished = true },
    close() { this.finished = true },
  }
  const adapter = new CursorAdapter({
    auth: { async accessToken() { return 't' } },
    createAgentRun: () => run,
    settings: () => ({ maxToolRounds: 4, retryCount: 0, retryIntervalMs: 0, retryHttpStatusCodes: [] }),
    idleTimeoutMs: 800,
    progressTimeoutMs: 800,
    idleCheckIntervalMs: 800,
  })
  for await (const _e of adapter.stream({
    model: 'composer-2.5',
    sessionId: 'checkpoint-' + Math.random(),
    messages,
    tools: [{ name: 'read' }],
  })) { /* drain */ }
  return Buffer.from(written[0] ?? []).toString('utf8')
}

const SUMMARY = 'This is an automatically generated checkpoint condensing an earlier span'

test('a compaction checkpoint keeps its own label and text', async () => {
  const action = await actionFor([
    { role: 'user', content: [{ type: 'text', text: '审查交接文档' }] },
    {
      role: 'user',
      content: [{ type: 'text', text: SUMMARY + '\n\n已读取 HANDOFF.md，发现三处缺口。' }],
      source: { kind: 'compact-checkpoint', compactionId: 'c1' },
    },
    { role: 'user', content: [{ type: 'text', text: '继续' }] },
  ])
  assert.match(action, /\[COMPACTED SUMMARY\]/)
  assert.ok(action.includes('发现三处缺口'), 'the summary text must survive')
  assert.ok(!/\[USER\]\nThis is an automatically generated checkpoint/.test(action), 'a checkpoint is not a user message')
})

test('a checkpoint is never folded away, even with a large history', async () => {
  const body = 'y'.repeat(9000)
  const messages = [{
    role: 'user',
    content: [{ type: 'text', text: SUMMARY + '\n\n关键结论：提交 1cf462d 已完成，标签已打。' }],
    source: { kind: 'compact-checkpoint', compactionId: 'c2' },
  }]
  for (let i = 0; i < 14; i++) {
    messages.push({ role: 'assistant', content: [{ type: 'text', text: 'step ' + i }] })
    messages.push({ role: 'user', content: [{ type: 'tool-result', toolCallId: 't' + i, content: [{ type: 'text', text: body }] }] })
  }
  const action = await actionFor(messages)
  assert.match(action, /关键结论：提交 1cf462d 已完成/)
  assert.match(action, /Earlier turns were condensed into the compacted summary below/)
  assert.ok(action.length < 130000, 'action is ' + action.length)
})
