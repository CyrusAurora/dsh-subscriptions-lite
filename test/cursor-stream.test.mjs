// Drive CursorAdapter.stream without a live Cursor connection.
//
// The real path opens HTTP/2 inside AgentRun. The adapter already accepts a
// createAgentRun hook, so a fake run can prove the loop: request goes out,
// a text frame comes back, the turn stops. A non-retryable HTTP status stops
// in one attempt instead of hanging.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { register } from 'node:module'

register('./stub-loader.mjs', import.meta.url)

const { CursorAdapter } = await import('../lib/cursor/index.js')
const { Writer } = await import('../lib/cursor/proto.js')

function textFrame(text) {
  const delta = new Writer().string(1, text).finish()
  const update = new Writer().message(1, delta).finish()
  return { flags: 0, payload: new Writer().message(1, update).finish() }
}

function turnEndedFrame() {
  const update = new Writer().message(14, new Uint8Array()).finish()
  return { flags: 0, payload: new Writer().message(1, update).finish() }
}

function fakeRun(frames, status = 200) {
  const queue = [...frames]
  const written = []
  return {
    written,
    responseContentType: 'application/connect+proto',
    trailers: {},
    finished: false,
    frames: {
      next: async () => queue.shift(),
      pause() {},
      finish() {},
    },
    async start() {},
    writeMessage(payload) {
      written.push(payload)
      return true
    },
    async waitForResponse() {
      return status
    },
    startHeartbeat() {},
    abort() {
      this.finished = true
    },
    close() {
      this.finished = true
    },
  }
}

function adapter(run) {
  return new CursorAdapter({
    auth: { async accessToken() { return 'test-token' } },
    createAgentRun: () => run,
    settings: () => ({ maxToolRounds: 4, retryCount: 0, retryIntervalMs: 0, retryHttpStatusCodes: [] }),
    idleTimeoutMs: 1000,
    progressTimeoutMs: 1000,
    idleCheckIntervalMs: 1000,
  })
}

async function collect(source) {
  const events = []
  for await (const event of source) events.push(event)
  return events
}

test('a text frame comes back as the assistant reply and the turn stops', async () => {
  const run = fakeRun([textFrame('蓝色'), turnEndedFrame()])
  const events = await collect(adapter(run).stream({
    model: 'composer-2.5',
    sessionId: 'cursor-stream-test',
    messages: [{ role: 'user', content: [{ type: 'text', text: '这张图什么颜色' }] }],
    tools: [{ name: 'read' }, { name: 'bash' }],
  }))
  assert.equal(run.written.length, 1)
  assert.deepEqual(events.filter((event) => event.type === 'text-delta').map((event) => event.text), ['蓝色'])
  assert.equal(events.at(-1)?.type, 'finish')
  assert.equal(events.at(-1)?.reason.kind, 'stop')
})

test('a refused HTTP status ends the turn once', async () => {
  const run = fakeRun([], 401)
  const events = await collect(adapter(run).stream({
    model: 'composer-2.5',
    sessionId: 'cursor-stream-401',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
    tools: [{ name: 'read' }],
  }))
  const finish = events.at(-1)
  assert.equal(finish?.type, 'finish')
  assert.equal(finish.reason.kind, 'error')
  assert.match(finish.reason.failure.message, /HTTP 401/)
  assert.equal(run.written.length, 1)
})
