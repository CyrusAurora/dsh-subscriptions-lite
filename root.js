// One Loader row owns the whole package. Keeping every provider behind this
// single package-root entry is what lets the client-module scan find the
// package's `dsh.client` half: subpath entries would each resolve to the same
// package and be rejected as multiple active sources.
import { appendFileSync } from 'node:fs'
import { apply as applyOpencode } from './lib/opencode/index.js'
import { apply as applyCursor } from './lib/cursor-sdk/index.js'
import { apply as applyXai } from './lib/xai-sub/index.js'
import { apply as applyControl } from './lib/control.js'
import { apply as applyFreeApi } from './lib/free-api.js'

export const name = 'dsh-subscriptions-lite'
export const inject = ['credentials', 'llm', 'settings', 'connection']

export function apply(ctx, config = {}) {
  // Record a failing provider: without this the host only shows "not running"
  // and the cause never reaches a file we can read afterwards.
  const step = (label, run) => {
    try {
      run()
    } catch (error) {
      try {
        appendFileSync('/tmp/dsh-plugin-load-err.log', [
          new Date().toISOString(),
          label,
          error && error.stack ? error.stack : String(error),
          '',
        ].join('\n'), { mode: 0o600 })
      } catch {}
      throw error
    }
  }
  step('opencode', () => applyOpencode(ctx, config.opencode ?? {}))
  step('cursor', () => applyCursor(ctx, config.cursor ?? {}))
  step('xai', () => applyXai(ctx))
  step('free-api', () => applyFreeApi(ctx))
  step('control', () => applyControl(ctx))
}
