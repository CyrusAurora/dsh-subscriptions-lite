import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'

const MODULE_DIR = new URL('../lib/opencode/', import.meta.url)

test('every opencode module imports without a missing peer of its own', async () => {
  const names = readdirSync(MODULE_DIR).filter((name) => name.endsWith('.js') && name !== 'index.js')
  assert.ok(names.length >= 6)
  for (const name of names) {
    const module = await import(new URL(name, MODULE_DIR).href)
    assert.ok(Object.keys(module).length > 0, name + ' exports nothing')
  }
})

test('no statement starts with a paren after a line ending in a paren (ASI trap)', () => {
  // A statement that begins with '(' right after a line ending with ')' is parsed
  // as a call on the previous value instead of a new statement. The startup block
  // in index.js used to be an immediately-invoked function expression in exactly
  // that position: it parsed as a call on an arrow function's result, so nothing
  // threw and the provider silently never registered. This keeps that shape out of
  // the module directory.
  const offenders = []
  for (const name of readdirSync(MODULE_DIR).filter((entry) => entry.endsWith('.js'))) {
    const lines = readFileSync(new URL(name, MODULE_DIR), 'utf8').split('\n')
    for (let index = 1; index < lines.length; index += 1) {
      const previous = lines[index - 1].trimEnd()
      const current = lines[index].trimStart()
      if (previous === '' || previous.startsWith('//') || previous.startsWith('*') || previous.endsWith('{')) continue
      if (!current.startsWith('(')) continue
      if (!previous.endsWith(')') && !previous.endsWith(']')) continue
      offenders.push(name + ':' + (index + 1) + '  after: ' + previous.slice(-40))
    }
  }
  assert.deepEqual(offenders, [])
})
