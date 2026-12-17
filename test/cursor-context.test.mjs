// Unreported model windows fall back to a conservative value. A window Cursor
// confirms in a checkpoint is remembered separately by the adapter.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { register } from 'node:module'

register('./stub-loader.mjs', import.meta.url)

const { DEFAULT_CONTEXT_WINDOW, CursorAdapter } = await import('../lib/cursor/index.js')

test('unreported model windows default to the conservative window', async () => {
  const adapter = new CursorAdapter({
    auth: { async accessToken() { return 't' } },
    fetchModels: async () => [],
  })
  for (const id of ['composer-2.5', 'auto', 'claude-fable-5-2-1m', 'gpt-5-4', 'grok-4.7', '']) {
    const resolved = await adapter.resolveModel('cursor-subscription', id)
    assert.equal(resolved.context.contextWindow, DEFAULT_CONTEXT_WINDOW, id)
  }
  assert.equal(DEFAULT_CONTEXT_WINDOW, 200000)
})

test('discovery lists models and resolves each one to the conservative window', async () => {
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
    const resolved = await adapter.resolveModel('cursor-subscription', model.id)
    assert.equal(resolved.context.contextWindow, DEFAULT_CONTEXT_WINDOW, model.id)
  }
})
