// Cursor must fail fast under PTC instead of looping.
//
// Measured 2026-11-23: one PTC turn reached 29 steps with 88 refused native
// execs, because Cursor keeps calling its own Read/Grep/Shell while DSH offers
// only run_code. The guard turns that into one clear error.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { register } from 'node:module'

register('./stub-loader.mjs', import.meta.url)

const { isPtcToolSurface, TOOL_REJECT_REASON } = await import('../lib/cursor/index.js')

test('a run_code-only surface is recognised as PTC', () => {
  assert.equal(isPtcToolSurface([{ name: 'run_code' }]), true)
})

test('the standard preset surface is not PTC', () => {
  const standard = [{ name: 'read' }, { name: 'grep' }, { name: 'bash' }, { name: 'run_code' }]
  assert.equal(isPtcToolSurface(standard), false)
  assert.equal(isPtcToolSurface([]), false)
  assert.equal(isPtcToolSurface(undefined), false)
  assert.equal(isPtcToolSurface([{ name: 'read' }]), false)
})

test('the refusal text still names run_code', () => {
  assert.match(TOOL_REJECT_REASON, /run_code/)
})
