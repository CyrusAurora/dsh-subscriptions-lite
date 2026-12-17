// DSH sends compaction, timeline-report and title calls on the same session id
// as the main conversation. They are auxiliary LLM calls: the Cursor adapter
// must not resume the main live bridge, consume its pending tool result, or
// overwrite its checkpoint with the auxiliary run's state.
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { register } from 'node:module'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

register('./stub-loader.mjs', import.meta.url)

const { CursorAdapter } = await import('../lib/cursor/index.js')
const { Writer } = await import('../lib/cursor/proto.js')

const traceDir = mkdtempSync(join(tmpdir(), 'cursor-aux-test-'))
const hangTracePath = join(traceDir, 'trace.log')
after(() => rmSync(traceDir, { recursive: true, force: true }))

const SESSION = 'cursor-aux-session'
const TOOLS = [{ name: 'bash', description: 'run a shell command', parameters: { type: 'object', properties: { command: { type: 'string' } } } }]
const COMPACTION_INSTRUCTION = 'You are performing a CONTEXT CHECKPOINT COMPACTION. Output only the checkpoint text: do not call any tool.'

function textFrame(text) {
  const delta = new Writer().string(1, text).finish()
  const update = new Writer().message(1, delta).finish()
  return { flags: 0, payload: new Writer().message(1, update).finish() }
}

function turnEndedFrame() {
  const update = new Writer().message(14, new Uint8Array()).finish()
  return { flags: 0, payload: new Writer().message(1, update).finish() }
}

function checkpointFrame(usedTokens) {
  const checkpoint = new Writer().message(5, new Writer().varint(1, usedTokens).finish()).finish()
  return { flags: 0, payload: new Writer().message(3, checkpoint).finish() }
}

function execFrame(execId, build) {
  const exec = build(new Writer().varint(1, 1).string(15, execId)).finish()
  return { flags: 0, payload: new Writer().message(2, exec).finish() }
}

function mcpArgsFrame({ callId = 'call-1', toolName = 'bash' } = {}) {
  const args = new Writer().string(3, callId).string(5, toolName).finish()
  return execFrame('exec-tool', (w) => w.message(11, args))
}

function requestContextFrame() {
  return execFrame('exec-context', (w) => w.message(10, new Uint8Array()))
}

function fakeRun(initialFrames = []) {
  const queue = [...initialFrames]
  return {
    written: [],
    responseContentType: 'application/connect+proto',
    trailers: {},
    finished: false,
    frames: {
      next: async () => queue.shift(),
      pause() {},
      finish() {},
      resume() {},
      push(...frames) { queue.push(...frames) },
    },
    async start() {},
    writeMessage(payload) { this.written.push(Buffer.from(payload)); return true },
    async waitForResponse() { return 200 },
    startHeartbeat() {},
    abort() { this.finished = true },
    close() { this.finished = true },
  }
}

function makeAdapter(runs, overrides = {}) {
  let next = 0
  const created = []
  const adapter = new CursorAdapter({
    auth: { async accessToken() { return 'test-token' } },
    createAgentRun: () => {
      if (next >= runs.length) throw new Error('unexpected Cursor run ' + (next + 1))
      const run = runs[next++]
      created.push(run)
      return run
    },
    settings: () => ({ maxToolRounds: 10, retryCount: 0, retryIntervalMs: 0, retryHttpStatusCodes: [] }),
    idleTimeoutMs: 1000,
    progressTimeoutMs: 1000,
    idleCheckIntervalMs: 1000,
    toolCallSettleMs: 5,
    hangTracePath,
    ...overrides,
  })
  return { adapter, created }
}

async function collect(source) {
  const events = []
  for await (const event of source) events.push(event)
  return events
}

function replyText(events) {
  return events.filter((event) => event.type === 'text-delta').map((event) => event.text).join('')
}

// A run whose frames arrive asynchronously, so a 60s-scale stall can be tested
// in milliseconds. pause() settles an outstanding next() with undefined, just
// like the real reader when the adapter stops reading.
function delayedRun() {
  const queue = []
  const waiters = []
  let paused = false
  const run = {
    written: [],
    responseContentType: 'application/connect+proto',
    trailers: {},
    finished: false,
    frames: {
      next() {
        if (paused) return Promise.resolve(undefined)
        if (queue.length > 0) return Promise.resolve(queue.shift())
        return new Promise((resolve, reject) => { waiters.push({ resolve, reject }) })
      },
      pause() {
        paused = true
        while (waiters.length > 0) waiters.shift().resolve(undefined)
      },
      finish() { this.pause() },
      resume() { paused = false },
      push(...frames) {
        for (const frame of frames) {
          const waiter = waiters.shift()
          if (waiter !== undefined) waiter.resolve(frame)
          else queue.push(frame)
        }
      },
    },
    async start() {},
    writeMessage(payload) { this.written.push(Buffer.from(payload)); return true },
    async waitForResponse() { return 200 },
    startHeartbeat() {},
    abort(error) {
      this.finished = true
      while (waiters.length > 0) waiters.shift().reject(error)
    },
    close() { this.finished = true },
  }
  return run
}

const firstUser = { role: 'user', content: [{ type: 'text', text: '检查当前日期' }] }
const toolCallAssistant = {
  role: 'assistant',
  content: [{ type: 'tool-call', id: 'call-1', name: 'bash', arguments: '{"command":"date"}' }],
}
const toolResult = {
  role: 'tool',
  toolCallId: 'call-1',
  content: [{ type: 'text', text: 'Thu Dec 17 16:00:00 CST 2026' }],
}

async function startMainToolCall(adapter, run) {
  run.frames.push(mcpArgsFrame(), checkpointFrame(100))
  const events = await collect(adapter.stream({
    model: 'composer-2.5',
    sessionId: SESSION,
    messages: [firstUser],
    tools: TOOLS,
  }))
  assert.equal(events.at(-1)?.reason?.kind, 'tool-calls')
  assert.equal(run.written.length, 1)
}

test('a compaction call is isolated from the main live bridge and keeps the whole transcript', async () => {
  const main = fakeRun()
  const auxiliary = fakeRun([textFrame('压缩摘要'), turnEndedFrame()])
  const { adapter, created } = makeAdapter([main, auxiliary])
  await startMainToolCall(adapter, main)

  const filler = 'z'.repeat(30000)
  const early = 'BEGIN-' + 'x'.repeat(400) + 'EARLY_MARKER'
  const events = await collect(adapter.stream({
    model: 'composer-2.5',
    sessionId: SESSION,
    purpose: 'compaction',
    messages: [
      { role: 'user', content: [{ type: 'text', text: early }] },
      { role: 'assistant', content: [{ type: 'text', text: filler }] },
      { role: 'assistant', content: [{ type: 'text', text: filler }] },
      { role: 'assistant', content: [{ type: 'text', text: filler }] },
      { role: 'assistant', content: [{ type: 'text', text: filler }] },
      toolResult,
      { role: 'user', content: [{ type: 'text', text: COMPACTION_INSTRUCTION }] },
    ],
    tools: TOOLS,
  }))

  assert.equal(created.length, 2, 'the compaction call opens its own Cursor run')
  assert.equal(created[1], auxiliary)
  assert.equal(replyText(events), '压缩摘要')
  assert.equal(main.written.length, 1, 'the main bridge must not receive the compaction prompt')
  assert.equal(main.finished, false, 'the main live bridge must stay usable')

  const action = Buffer.from(auxiliary.written[0]).toString('utf8')
  assert.ok(action.includes(COMPACTION_INSTRUCTION), 'the compact request must reach Cursor')
  assert.ok(action.includes('EARLY_MARKER'), 'compaction must receive the full transcript, not a folded ledger')

  // The next ordinary step must still resume the pending main tool call.
  main.frames.push(textFrame('主对话继续'), turnEndedFrame())
  const next = await collect(adapter.stream({
    model: 'composer-2.5',
    sessionId: SESSION,
    messages: [firstUser, toolCallAssistant, toolResult],
    tools: TOOLS,
  }))
  assert.equal(created.length, 2, 'the ordinary step resumes the existing run instead of rebuilding')
  assert.equal(main.written.length, 2, 'the pending tool result is written back to the main bridge')
  assert.equal(replyText(next), '主对话继续')
})

test('an auxiliary call advertises no tools to Cursor', async () => {
  const main = fakeRun()
  const auxiliary = fakeRun([requestContextFrame(), textFrame('摘要'), turnEndedFrame()])
  const { adapter, created } = makeAdapter([main, auxiliary])
  await startMainToolCall(adapter, main)

  await collect(adapter.stream({
    model: 'composer-2.5',
    sessionId: SESSION,
    purpose: 'compaction',
    messages: [firstUser, { role: 'user', content: [{ type: 'text', text: COMPACTION_INSTRUCTION }] }],
    tools: TOOLS,
  }))

  assert.equal(created.length, 2)
  assert.equal(auxiliary.written.length, 2, 'initial payload plus the request-context reply')
  const contextReply = Buffer.from(auxiliary.written[1]).toString('utf8')
  assert.ok(!contextReply.includes('bash'), 'compaction must not be offered DSH tools that turn it back into an agent step')
})

test('a timeline-report call does not close or overwrite the main live bridge', async () => {
  const main = fakeRun()
  const report = fakeRun([textFrame('摘要报告'), turnEndedFrame()])
  const { adapter, created } = makeAdapter([main, report])
  await startMainToolCall(adapter, main)

  const events = await collect(adapter.stream({
    model: 'composer-2.5',
    sessionId: SESSION,
    purpose: 'timeline-report',
    system: 'Write a report only.',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'Write a Timeline report for this period.' }] }],
  }))

  assert.equal(created.length, 2)
  assert.equal(created[1], report)
  assert.equal(replyText(events), '摘要报告')
  assert.equal(main.finished, false, 'the report call must not close the main run')
  assert.equal(main.written.length, 1)
})

test('a mismatched main-step tool result is not forged into Tool result not provided', async () => {
  const main = fakeRun()
  const rebuilt = fakeRun([textFrame('重建后继续'), turnEndedFrame()])
  const { adapter, created } = makeAdapter([main, rebuilt])
  await startMainToolCall(adapter, main)

  const unrelated = {
    role: 'tool',
    toolCallId: 'some-other-call',
    content: [{ type: 'text', text: 'unrelated old result' }],
  }
  const events = await collect(adapter.stream({
    model: 'composer-2.5',
    sessionId: SESSION,
    messages: [firstUser, toolCallAssistant, unrelated],
    tools: TOOLS,
  }))

  assert.equal(main.written.length, 1, 'no pending exec may be answered with a made-up missing result')
  assert.equal(main.finished, true, 'the unmatched bridge is closed instead of poisoned')
  assert.equal(created.length, 2, 'the step rebuilds from DSH history when no resume matches')
  assert.equal(replyText(events), '重建后继续')
})

test('after DSH adopts a compaction summary, the next main step rebuilds from it and drops the old run', async () => {
  const main = fakeRun()
  const summary = fakeRun([textFrame('压缩完成'), turnEndedFrame()])
  const rebuilt = fakeRun([textFrame('按摘要继续'), turnEndedFrame()])
  const { adapter, created } = makeAdapter([main, summary, rebuilt])
  await startMainToolCall(adapter, main)

  await collect(adapter.stream({
    model: 'composer-2.5',
    sessionId: SESSION,
    purpose: 'compaction',
    messages: [firstUser, { role: 'user', content: [{ type: 'text', text: COMPACTION_INSTRUCTION }] }],
    tools: TOOLS,
  }))

  const next = await collect(adapter.stream({
    model: 'composer-2.5',
    sessionId: SESSION,
    messages: [
      {
        role: 'user',
        source: { kind: 'compact-checkpoint', compactionId: 'c1' },
        content: [{ type: 'text', text: 'SUMMARY CHECKPOINT' }],
      },
      { role: 'user', content: [{ type: 'text', text: '继续' }] },
    ],
    tools: TOOLS,
  }))

  assert.equal(created.length, 3)
  assert.equal(created[2], rebuilt)
  assert.equal(main.finished, true, 'the pre-compaction bridge must be closed')
  assert.ok(Buffer.from(rebuilt.written[0]).toString('utf8').includes('SUMMARY CHECKPOINT'))
  assert.equal(replyText(next), '按摘要继续')
})

test('a heartbeat-only gap after streamed text waits for a late tool call instead of ending the turn', async () => {
  const run = delayedRun()
  const { adapter, created } = makeAdapter([run], {
    progressTimeoutMs: 30,
    idleTimeoutMs: 5000,
    idleCheckIntervalMs: 5,
  })
  run.frames.push(textFrame('我现在把完整报告写入文件。'))
  const collecting = collect(adapter.stream({
    model: 'grok-4.7-xhigh',
    sessionId: SESSION,
    messages: [firstUser],
    tools: TOOLS,
  }))
  // The model is still generating a large tool call; Cursor only sends
  // heartbeats during this gap. The watchdog must not commit the preamble as
  // the final answer before the mcpArgs frame arrives.
  setTimeout(() => {
    run.frames.push(mcpArgsFrame({ callId: 'late-call' }), checkpointFrame(120))
  }, 150)

  const events = await collecting

  assert.equal(created.length, 1)
  assert.ok(events.some((event) => event.type === 'block-end' && event.block?.type === 'tool-call'), 'the late tool call must arrive')
  assert.equal(events.at(-1)?.reason?.kind, 'tool-calls')
})

test('a slow first frame past the progress timeout is awaited instead of aborting the run', async () => {
  const run = delayedRun()
  const { adapter } = makeAdapter([run], {
    progressTimeoutMs: 30,
    idleTimeoutMs: 5000,
    idleCheckIntervalMs: 5,
  })
  const collecting = collect(adapter.stream({
    model: 'grok-4.7-xhigh',
    sessionId: SESSION,
    messages: [firstUser],
    tools: TOOLS,
  }))
  setTimeout(() => {
    run.frames.push(textFrame('迟到的回答'), turnEndedFrame())
  }, 150)

  const events = await collecting

  assert.equal(replyText(events), '迟到的回答')
  assert.equal(events.at(-1)?.reason?.kind, 'stop')
})
