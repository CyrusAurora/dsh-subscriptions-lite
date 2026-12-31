// createOpencodeAdapter runs the image-budget guard on the profile it builds.
// 0.6.1 added that guard while the OpenCode budgets omitted
// requestImageBudgetCount, so building the adapter threw and the whole plugin
// row failed to load. Importing the module never called it, so no test failed.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { register } from 'node:module'

register('./stub-loader.mjs', import.meta.url)

const { createOpencodeAdapter } = await import('../lib/opencode/index.js')

test('the OpenCode adapter builds with a complete image budget', () => {
  const catalog = { current: () => [], set() {} }
  const credentials = { current: async () => ({ access: 'token' }), apiKey: async () => 'token' }
  const { adapter } = createOpencodeAdapter({ credentials, catalog, log: () => {} })
  assert.ok(adapter)
})
