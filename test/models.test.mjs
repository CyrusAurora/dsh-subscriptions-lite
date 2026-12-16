import test from 'node:test'
import assert from 'node:assert/strict'
import { safeLimits, toPiModel } from '../lib/opencode/models.js'

test('a pi model points at the upstream chat endpoint as plain OpenAI completions', () => {
  const model = toPiModel({
    id: 'deepseek-v4.1-flash-free',
    name: 'DeepSeek V4.1 Flash Free',
    contextWindow: 200000,
    maxTokens: 32000,
    inputModalities: ['text', 'image'],
    efforts: ['low', 'high', 'max'],
  }, 'opencode-local')
  assert.equal(model.api, 'openai-completions')
  assert.equal(model.baseUrl, 'https://opencode.ai/inference/openai/v1')
  assert.equal(model.provider, 'opencode-local')
  assert.deepEqual(model.input, ['text', 'image'])
  assert.equal(model.reasoning, true)
  assert.deepEqual(model.thinkingLevelMap, { off: null, minimal: null, low: 'low', medium: null, high: 'high', xhigh: null, max: 'max' })
  assert.equal(model.compat.supportsReasoningEffort, true)
  assert.deepEqual(model.cost, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 })
})

test('a model with no thinking menu advertises no effort selector', () => {
  const model = toPiModel({ id: 'iceman-free', name: 'Iceman Free', contextWindow: 262144, maxTokens: 131072, inputModalities: ['text'], efforts: [] }, 'opencode-local')
  assert.equal(model.reasoning, false)
  assert.equal(model.thinkingLevelMap, undefined)
  assert.equal(model.compat.supportsReasoningEffort, false)
})

test('safeLimits turns a missing or zero limit into a usable window', () => {
  assert.deepEqual(safeLimits({ contextWindow: 0, maxTokens: 0 }), { contextWindow: 128000, maxTokens: 8192 })
  assert.deepEqual(safeLimits({ contextWindow: 2000, maxTokens: 4000 }), { contextWindow: 2000, maxTokens: 1000 })
  assert.deepEqual(safeLimits({ contextWindow: 200000, maxTokens: 32000 }), { contextWindow: 200000, maxTokens: 32000 })
})
