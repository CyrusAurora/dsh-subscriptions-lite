import test from 'node:test'
import assert from 'node:assert/strict'
import {
  modelLabel, readFreeModels, isFreeModel, toSettingsEntry, listingRows, pinnedThinkingLevels, entryEfforts,
} from '../lib/opencode/roster.js'

/** One listing row, shaped like GET /inference/v1/models (opencode 2.3). */
function row(overrides = {}) {
  return {
    id: 'deepseek-v4.1-flash-free',
    object: 'model',
    name: 'DeepSeek V4.1 Flash Free',
    type: 'chat',
    capabilities: {
      tools: { supported: true },
      reasoning: { supported: true, toggle: true, effort: ['low', 'high', 'max'] },
    },
    limit: { context: 200000, output: 32000 },
    modalities: { input: ['text', 'image/png', 'image/jpeg'], output: ['text'] },
    ...overrides,
  }
}

test('only free chat ids that declare tool support are served', () => {
  const entries = readFreeModels({
    data: [
      row(),
      row({ id: 'paid-model', name: 'Paid', cost: { text: {} } }),
      row({ id: 'jev-1.13-free', type: 'decision', capabilities: { tools: { supported: false } } }),
      row({ id: 'iceman-free', name: 'Iceman Free', limit: { context: 262144, output: 131072 } }),
    ],
  })
  assert.deepEqual(entries.map((entry) => entry.id), ['deepseek-v4.1-flash-free', 'iceman-free'])
  assert.equal(entries[0].toolcall, true)
  assert.equal(isFreeModel('iceman-free'), true)
  assert.equal(isFreeModel('big-pickle'), true)
  assert.equal(isFreeModel('claude-sonnet-5'), false)
})

test('capacities, modalities and the reasoning menu come from the row itself', () => {
  const [entry] = readFreeModels({ data: [row()] })
  assert.equal(entry.contextWindow, 200000)
  assert.equal(entry.maxTokens, 32000)
  assert.deepEqual(entry.inputModalities, ['text', 'image'])
  assert.deepEqual(entry.efforts, ['low', 'high', 'max'])
  assert.equal(entry.canDisableThinking, false)
  const [noMenu] = readFreeModels({ data: [row({ id: 'iceman-free', modalities: { input: ['text'] }, capabilities: { tools: { supported: true }, reasoning: { supported: true } } })] })
  assert.deepEqual(noMenu.efforts, [])
  assert.deepEqual(noMenu.inputModalities, ['text'])
})

test('the off switch is not a thinking level', () => {
  const [entry] = readFreeModels({
    data: [row({ capabilities: { tools: { supported: true }, reasoning: { supported: true, effort: ['none', 'high'] } } })],
  })
  assert.deepEqual(entry.efforts, ['high'])
  assert.equal(entry.canDisableThinking, true)
  const map = pinnedThinkingLevels(entryEfforts(entry))
  assert.deepEqual(map, { off: null, minimal: null, low: null, medium: null, high: 'high', xhigh: null, max: null })
})

test('a listing wrapper of any of the three accepted shapes parses, and empty rows are skipped', () => {
  assert.equal(listingRows({ data: [row()] }).length, 1)
  assert.equal(listingRows({ models: [row()] }).length, 1)
  assert.equal(listingRows([row(), '', { id: '' }, 'big-pickle']).length, 2)
})

test('display names prefer the listing and title-case a bare id', () => {
  assert.equal(modelLabel('deepseek-v4.1-flash-free', 'DeepSeek V4.1 Flash Free'), 'DeepSeek V4.1 Flash Free')
  assert.equal(modelLabel('big-pickle'), 'Big Pickle')
  assert.equal(modelLabel('iceman-free'), 'Iceman Free')
})

test('toSettingsEntry projects a listing row for the settings page', () => {
  const [entry] = readFreeModels({ data: [row()] })
  assert.deepEqual(toSettingsEntry(entry), {
    id: 'deepseek-v4.1-flash-free',
    name: 'DeepSeek V4.1 Flash Free',
    displayName: 'DeepSeek V4.1 Flash Free',
    contextWindow: 200000,
    maxTokens: 32000,
    inputModalities: ['text', 'image'],
    reasoning: true,
    toolcall: true,
    efforts: ['low', 'high', 'max'],
    defaultReasoningEffort: undefined,
    canDisableThinking: false,
  })
})