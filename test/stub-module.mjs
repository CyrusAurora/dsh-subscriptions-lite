// Named exports must exist at link time, so this file lists every symbol the
// plugin imports from the DSH host packages. The default export is a chainable
// stub so things like `z.boolean().default(false)` still evaluate.
const handler = {
  get(target, key) {
    if (key === 'then') return undefined
    if (key === '__esModule') return true
    if (key === Symbol.toPrimitive) return () => ''
    return chain()
  },
  apply() { return chain() },
  construct() { return chain() },
}
function chain() { return new Proxy(function stub() {}, handler) }

export const PiAiAdapter = class PiAiAdapter { constructor() {} }
export const LlmAdapter = class LlmAdapter { constructor() {} }
export const LlmError = class LlmError extends Error {
  constructor(message, code, options) {
    super(message, options)
    this.name = 'LlmError'
    this.code = code
  }
}
export const ToolCallId = (value) => value
export const credentialRef = (name) => name
export const resolveRetryPolicy = () => ({})
export const Writer = class Writer {}
export const encodeValue = (value) => value
export default chain()
