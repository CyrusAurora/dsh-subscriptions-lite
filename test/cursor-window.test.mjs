// DSH condenses at floor(min(W x 0.8, W - O - headroom)). The numbers the
// adapter reports decide when that happens, so they are pinned here: getting
// them wrong is what made one 12-step Cursor turn compact six times.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { register } from 'node:module'

register('./stub-loader.mjs', import.meta.url)

const { DEFAULT_CONTEXT_WINDOW, DEFAULT_MAX_TOKENS } = await import('../lib/cursor/index.js')

const HEADROOM = 65536
const thresholdFor = (window, output) => Math.min(Math.floor(window * 0.8), window - output - HEADROOM)

test('the reported limits match what Cursor serves', () => {
  assert.equal(DEFAULT_CONTEXT_WINDOW, 200000)
  // Cursor's own error text: "exceeded the 32000 output token maximum".
  assert.equal(DEFAULT_MAX_TOKENS, 32000)
})

test('the output cap keeps the condensing trigger above half the window', () => {
  // The old 64000 put it at 35% of the window, which a single audit turn
  // exceeded while its tool output was still modest.
  const threshold = thresholdFor(DEFAULT_CONTEXT_WINDOW, DEFAULT_MAX_TOKENS)
  assert.equal(threshold, 102464)
  assert.ok(threshold / DEFAULT_CONTEXT_WINDOW > 0.5)
})
