// Cursor's subscription gateway publishes no context window per model, so the
// adapter reports one conservative value for every model. Over-reporting is the
// dangerous direction: DSH condenses at min(W x 0.8, W - O - headroom), so an
// inflated W means no condensing and a request that fails upstream instead of
// being trimmed. Under-reporting only condenses earlier.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { register } from 'node:module'

register('./stub-loader.mjs', import.meta.url)

const { contextWindowFor, DEFAULT_CONTEXT_WINDOW, CursorAdapter } = await import('../lib/cursor/index.js')

test('every model reports the same conservative window', () => {
  for (const id of ['composer-2.5', 'auto', 'claude-fable-5-2-1m', 'gpt-5-4', 'grok-4.7', '']) {
    assert.equal(contextWindowFor(id), DEFAULT_CONTEXT_WINDOW, id)
  }
  assert.equal(DEFAULT_CONTEXT_WINDOW, 200000)
})

test('discovery attaches that window to every listed model', async () => {
  const adapter = new CursorAdapter({
    auth: { async accessToken() { return 't' } },
    fetchModels: async () => [
      { id: 'composer-2.5', name: 'Composer 2.5' },
      { id: 'claude-fable-5-2-1m', name: 'Claude Fable 5.2 1M Extra High' },
      { id: 'auto', name: 'Auto' },
    ],
  })
  const models = await adapter.listModels('cursor-subscription')
  assert.equal(models.length, 3)
  for (const model of models) {
    assert.equal(model.context.contextWindow, DEFAULT_CONTEXT_WINDOW, model.id)
  }
})
