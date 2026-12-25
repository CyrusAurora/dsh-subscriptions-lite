// A plugin that builds PiAiAdapter directly bypasses DSH's zod config schema, so
// no default reaches the profile. The guard has to catch a missing budget field
// at registration: without it the NaN survives pi-ai's "< 1" check and only
// fails after a screenshot, as "maxImageBytes must be a positive integer".
import { test } from 'node:test'
import assert from 'node:assert/strict'

const { assertImageBudget, resolveImageBytes } = await import('../lib/image-budget.js')

const good = { maxRequestImageBytes: 20971520, requestImageBudgetCount: 20, requestImageMaxBytes: 1048576 }

test('a complete profile resolves to 768 KiB per image', () => {
  assert.equal(assertImageBudget(good, 'free-api'), 786432)
  assert.equal(resolveImageBytes(good), 786432)
})

test('a missing divisor is rejected by name instead of becoming NaN', () => {
  const { requestImageBudgetCount, ...rest } = good
  assert.throws(() => assertImageBudget(rest, 'free-api'), /requestImageBudgetCount.*positive integer/)
  // The failure pi-ai would have let through:
  assert.ok(Number.isNaN(resolveImageBytes(rest)))
})

test('zero and non-numeric values are rejected', () => {
  assert.throws(() => assertImageBudget({ ...good, requestImageBudgetCount: 0 }, 'x'), /requestImageBudgetCount/)
  assert.throws(() => assertImageBudget({ ...good, maxRequestImageBytes: undefined }, 'x'), /maxRequestImageBytes/)
  assert.throws(() => assertImageBudget({ ...good, requestImageMaxBytes: NaN }, 'x'), /requestImageMaxBytes/)
})

test('a budget that allocates less than one byte is rejected', () => {
  const tiny = { maxRequestImageBytes: 3, requestImageBudgetCount: 20, requestImageMaxBytes: 1048576 }
  assert.throws(() => assertImageBudget(tiny, 'x'), /resolved image budget is 0/)
})
