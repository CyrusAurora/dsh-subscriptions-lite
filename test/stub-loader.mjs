// Test-only resolver: the plugin's runtime imports live in the DSH host, which
// is not installed in this repo. Map every @deepseek-ai/* specifier to one
// generic stub so the modules can be imported (and therefore load-checked) here.
import { pathToFileURL } from 'node:url'

const STUB = pathToFileURL(new URL('./stub-module.mjs', import.meta.url).pathname).href

export async function resolve(specifier, context, next) {
  if (specifier.startsWith('@deepseek-ai/')) return { url: STUB, shortCircuit: true }
  return next(specifier, context)
}
