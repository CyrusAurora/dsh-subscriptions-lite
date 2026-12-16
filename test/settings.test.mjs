import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const home = mkdtempSync(join(tmpdir(), 'subs-settings-'))
process.env.DSH_HOME = home
const { loadSettings, saveSettings, providerSettings } = await import('../lib/settings.js')

test('defaults enable every provider and hide nothing', () => {
  const settings = loadSettings()
  assert.deepEqual(settings.providers, { grok: true, cursor: true, opencode: true, 'agnes-free': true, 'openrouter-free': true, 'commandcode-free': true })
  assert.deepEqual(settings.hidden, { grok: [], cursor: [], opencode: [], 'agnes-free': [], 'openrouter-free': [], 'commandcode-free': [] })
})

test('saving and hiding a model round-trips through the profile file', () => {
  saveSettings({ providers: { grok: true, cursor: false, opencode: true }, hidden: { grok: ['grok-build-0.1'], cursor: [], opencode: [] } })
  const settings = loadSettings()
  assert.equal(settings.providers.cursor, false)
  assert.deepEqual(settings.hidden.grok, ['grok-build-0.1'])
  assert.deepEqual(providerSettings('grok'), { enabled: true, hidden: ['grok-build-0.1'] })
  assert.equal(providerSettings('cursor').enabled, false)
})

test.after?.(() => rmSync(home, { recursive: true, force: true }))
