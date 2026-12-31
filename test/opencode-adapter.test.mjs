// Building the OpenCode adapter is the path that failed to load in 0.6.1 and
// 0.6.2. The load check only imports the module, so keep a test that builds it.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { register } from 'node:module'

register('./stub-loader.mjs', import.meta.url)

const { createOpencodeAdapter } = await import('../lib/opencode/index.js')

test('the OpenCode adapter builds', () => {
  const catalog = { current: () => [], set() {} }
  const credentials = { current: async () => ({ access: 'token' }), apiKey: async () => 'token' }
  const { adapter } = createOpencodeAdapter({ credentials, catalog, log: () => {} })
  assert.ok(adapter)
})
