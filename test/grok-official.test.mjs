import test from 'node:test'
import assert from 'node:assert/strict'
import { xaiProvider } from '@earendil-works/pi-ai/providers/xai'

test('the official xAI provider exposes the Responses API and Grok models', () => {
  const provider = xaiProvider()
  assert.equal(provider.baseUrl, 'https://api.x.ai/v1')
  const models = provider.getModels()
  assert.ok(models.some((model) => model.id === 'grok-4.7'))
  assert.ok(models.every((model) => model.api === 'openai-responses'))
})
