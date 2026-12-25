// pi-ai sizes one request image as
//   floor(maxRequestImageBytes / requestImageBudgetCount / 4) * 3
// and only rejects the result when it is < 1. A missing count makes that NaN,
// which slips through the guard and surfaces later as
//   "Image request maxImageBytes must be a positive integer".
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { register } from 'node:module'

register('./stub-loader.mjs', import.meta.url)

const { REQUEST_IMAGE_BUDGETS: freeB } = await import('../lib/free-api.js')

/** The exact expression dsh-llm-pi-ai's resolveImageRequestBudget evaluates. */
const allocatedBytes = (budget) => Math.floor(budget.maxRequestImageBytes / budget.requestImageBudgetCount / 4) * 3

test('the free-api profile declares the budget divisor pi-ai divides by', () => {
  assert.equal(typeof freeB.requestImageBudgetCount, 'number', 'free-api')
  assert.ok(Number.isSafeInteger(freeB.requestImageBudgetCount) && freeB.requestImageBudgetCount > 0, 'free-api')
})

test('the resolved per-image byte cap is a positive integer', () => {
  const cap = Math.min(allocatedBytes(freeB), freeB.requestImageMaxBytes ?? 1048576)
  assert.ok(Number.isSafeInteger(cap), 'free-api: cap is ' + cap)
  assert.ok(cap > 0, 'free-api: cap is ' + cap)
  // The guard pi-ai applies; NaN must not slip through it.
  assert.ok(!(cap < 1), 'free-api')
})

test('the allocation matches the documented 0.75 MiB per image', () => {
  assert.equal(allocatedBytes(freeB), 786432)
})
