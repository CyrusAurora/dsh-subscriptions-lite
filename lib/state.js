/**
 * In-process runtime state shared by the providers and the control RPC.
 *
 * It is intentionally small: connection status, the current visible catalog and
 * refresher callbacks. Nothing here is persisted; settings live in settings.js.
 */
/** Live host controllers (Grok login, etc.) exposed to the control RPC. */
export const controllers = {}

export const runtime = {
  grok: { connected: false, expiresAt: null, models: [] },
  cursor: { signedIn: false, models: [] },
  // `account` is null until the import is attempted, then true/false.
  opencode: { ready: false, models: [], error: null, account: null },
  free: {},
  refreshers: new Map(),
}

export function setRuntime(name, patch) {
  if (runtime[name]) Object.assign(runtime[name], patch)
}

export function addRefresher(name, fn) {
  runtime.refreshers.set(name, fn)
  return () => runtime.refreshers.delete(name)
}
