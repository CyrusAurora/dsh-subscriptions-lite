import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { createModels, createProvider } from '@earendil-works/pi-ai'
import { opencodeChatApi } from '../lib/opencode/chat.js'
import { CLI_PROMPT_FIRST_LINE } from '../lib/opencode/client-profile.js'
import { CLI_USER_AGENT } from '../lib/opencode/gateway.js'

const MODEL = {
  id: 'deepseek-v4.1-flash-free',
  name: 'DeepSeek V4.1 Flash Free',
  api: 'openai-completions',
  provider: 'opencode-local',
  input: ['text'],
  contextWindow: 200000,
  maxTokens: 32000,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  reasoning: false,
}

function chunk(delta, finishReason = null) {
  return { id: 'chatcmpl-test', object: 'chat.completion.chunk', created: 1, model: MODEL.id, choices: [{ index: 0, delta, finish_reason: finishReason }] }
}

function frames(list) {
  return list.map((frame) => 'data: ' + JSON.stringify(frame) + '\n\n').join('') + 'data: [DONE]\n\n'
}

/**
 * The production path: a pi-ai Models collection holds the provider this plugin
 * registers, exactly like the host's PiAiAdapter does, and streamSimple is called
 * on it. That is what normalizes the raw Context (system prompt + tools) into the
 * transcript pi-ai hands the API implementation.
 */
function makeModels(baseUrl) {
  const models = createModels()
  models.setProvider(createProvider({
    id: 'opencode-local',
    name: 'OpenCode Free',
    baseUrl,
    auth: {
      apiKey: {
        name: 'OpenCode CLI login',
        async resolve() { return { auth: { apiKey: 'test-token' }, source: 'test' } },
      },
    },
    models: [{ ...MODEL, baseUrl }],
    api: opencodeChatApi({ log: () => {} }),
  }))
  return models
}

async function turn(baseUrl, context, onBody) {
  const api = makeModels(baseUrl)
  const events = []
  for await (const event of api.streamSimple({ ...MODEL, baseUrl }, context, { sessionId: 'conversation-test' })) events.push(event)
  return { events, ...(onBody === undefined ? {} : {}) }
}

async function withUpstream(handler, run) {
  const captured = []
  const server = createServer(async (req, res) => {
    const chunks = []
    for await (const part of req) chunks.push(part)
    const body = JSON.parse(Buffer.concat(chunks).toString())
    captured.push({ url: req.url, headers: req.headers, body })
    const reply = await handler(body, res)
    res.end(reply)
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  try {
    return { value: await run('http://127.0.0.1:' + port + '/v1', captured), captured }
  } finally {
    server.close()
    server.closeAllConnections()
  }
}

test('a tool turn goes out fingerprinted and shaped, and tool_calls come back under the caller names', async () => {
  const { captured, value } = await withUpstream((body, res) => {
    // The wire name is whatever the shaping pass minted for the caller's bash tool.
    const wire = body.tools.find((tool) => tool.function?.name?.startsWith('mcp_')).function.name
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    const usage = { id: 'chatcmpl-test', object: 'chat.completion.chunk', created: 1, model: MODEL.id, choices: [], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } }
    return frames([
      chunk({ role: 'assistant', content: '' }),
      chunk({ content: 'Sure.' }),
      chunk({ tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: wire, arguments: '' } }] }),
      chunk({ tool_calls: [{ index: 0, function: { arguments: '{"command":"ls"}' } }] }),
      chunk({}, 'tool_calls'),
    ]) + 'data: ' + JSON.stringify(usage) + '\n\n' + 'data: [DONE]\n\n'
  }, async (baseUrl) => {
    const { events } = await turn(baseUrl, {
      systemPrompt: 'You are DSH, a coding agent.',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'list the files in the workspace' }], timestamp: Date.now() }],
      tools: [{
        name: 'bash',
        description: 'Run a shell command',
        parameters: { type: 'object', properties: { command: { type: 'string' } }, required: ['command'] },
      }],
    })
    return events
  })

  const request = captured[0]
  assert.equal(request.url, '/v1/chat/completions')
  // Fingerprint headers: the whole v2 client set, plus the provider's credential.
  assert.equal(request.headers['x-opencode-client'], 'cli')
  assert.equal(request.headers['user-agent'], CLI_USER_AGENT)
  assert.equal(request.headers.authorization, 'Bearer test-token')
  assert.match(request.headers['x-opencode-session-id'], /^ses_[0-9a-f]{12}[0-9A-Za-z]{14}$/)
  assert.equal(request.headers['x-opencode-session-id'], request.headers['x-opencode-session'])
  assert.equal(request.headers['x-session-affinity'], request.headers['x-opencode-session'])
  assert.equal(request.headers['x-session-id'], request.headers['x-opencode-session'])
  assert.match(request.headers['x-opencode-project'], /^[0-9a-f]{40}$/)
  assert.match(request.headers.traceparent, /^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/)

  // Standard OpenAI tools, shaped: the official 13 plus one opaque handle, no bare bash.
  assert.equal(request.body.tools.length, 14)
  const names = request.body.tools.map((tool) => tool.function.name)
  assert.ok(names.includes('shell'))
  assert.ok(names.includes('read'))
  assert.ok(names.some((name) => name.startsWith('mcp_')))
  assert.ok(!names.includes('bash'))
  assert.equal(request.body.tools.every((tool) => tool.type === 'function'), true)
  assert.equal(request.body.max_completion_tokens, 32000)
  assert.deepEqual(request.body.stream_options, { include_usage: true })

  // The official prompt comes first, the caller's own system text survives, and the
  // note tells the model which handles are real.
  assert.equal(request.body.messages[0].role, 'system')
  assert.ok(request.body.messages[0].content.includes(CLI_PROMPT_FIRST_LINE))
  const text = request.body.messages.map((message) => typeof message.content === 'string' ? message.content : '').join('\n')
  assert.ok(text.includes('You are DSH, a coding agent.'))
  assert.ok(text.includes('IMPORTANT tool naming'))

  // The response path maps the handle back to the caller's own tool name.
  const toolEnd = value.find((event) => event.type === 'toolcall_end')
  assert.equal(toolEnd.toolCall.name, 'bash')
  assert.deepEqual(toolEnd.toolCall.arguments, { command: 'ls' })
  const done = value.at(-1)
  assert.equal(done.type, 'done')
  assert.equal(done.message.stopReason, 'toolUse')
  const assistantToolCall = done.message.content.find((block) => block.type === 'toolCall')
  assert.equal(assistantToolCall.name, 'bash')
  const assistantText = done.message.content.find((block) => block.type === 'text')
  assert.equal(assistantText.text, 'Sure.')
})

test('a title request ships unshaped but still fingerprinted', async () => {
  const { captured } = await withUpstream((body, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    return frames([chunk({ role: 'assistant', content: 'Workspace files' }), chunk({}, 'stop')])
  }, async (baseUrl) => {
    await turn(baseUrl, {
      messages: [{ role: 'user', content: [{ type: 'text', text: 'Generate a title for this conversation.' }], timestamp: Date.now() }],
    })
  })
  const request = captured[0]
  assert.deepEqual(request.body.tools ?? [], [])
  const text = request.body.messages.map((message) => typeof message.content === 'string' ? message.content : '').join('\n')
  assert.ok(!text.includes(CLI_PROMPT_FIRST_LINE))
  assert.ok(!text.includes('IMPORTANT tool naming'))
  // Fingerprint headers are transport, not shaping: they are always sent.
  assert.equal(request.headers['x-opencode-client'], 'cli')
  assert.match(request.headers['x-opencode-session-id'], /^ses_/)
})
