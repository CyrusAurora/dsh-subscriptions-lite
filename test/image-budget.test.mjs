// pi-ai sizes one request image as
//   floor(maxRequestImageBytes / requestImageBudgetCount / 4) * 3
// and only rejects the result when it is < 1. A missing count makes that NaN,
// which slips past the guard and surfaces later as
//   "Image request maxImageBytes must be a positive integer"
// so every screenshot from the Computer Use plugin failed on xai-sub (2026-12-04).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { register } from 'node:module'

register('./stub-loader.mjs', import.meta.url)

const { REQUEST_IMAGE_BUDGETS: grokB } = await import('../lib/grok/adapter.js')
const { REQUEST_IMAGE_BUDGETS: freeB } = await import('../lib/free-api.js')

/** The exact expression dsh-llm-pi-ai's resolveImageRequestBudget evaluates. */
const allocatedBytes = (budget) => Math.floor(budget.maxRequestImageBytes / budget.requestImageBudgetCount / 4) * 3

test('both profiles declare the budget divisor pi-ai divides by', () => {
  for (const [name, budget] of [['grok', grokB], ['free-api', freeB]]) {
    assert.equal(typeof budget.requestImageBudgetCount, 'number', name)
    assert.ok(Number.isSafeInteger(budget.requestImageBudgetCount) && budget.requestImageBudgetCount > 0, name)
  }
})

test('the resolved per-image byte cap is a positive integer', () => {
  for (const [name, budget] of [['grok', grokB], ['free-api', freeB]]) {
    const cap = Math.min(allocatedBytes(budget), budget.requestImageMaxBytes ?? 1048576)
    assert.ok(Number.isSafeInteger(cap), name + ': cap is ' + cap)
    assert.ok(cap > 0, name + ': cap is ' + cap)
    // The guard pi-ai applies; NaN must not slip through it.
    assert.ok(!(cap < 1), name)
  }
})

test('the allocation matches the documented 0.75 MiB per image', () => {
  assert.equal(allocatedBytes(grokB), 786432)
})
