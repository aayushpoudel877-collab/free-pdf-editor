import { readFileSync } from "node:fs"
import { createRequire } from "node:module"
import { fileURLToPath } from "node:url"
const root = fileURLToPath(new URL("..", import.meta.url))
export const loader = async p => new Uint8Array(readFileSync(root + p))
// The Tesseract core is a CommonJS script inside, so it looks for these two in Node.
export const core = async () => {
  Object.assign(globalThis, { require: createRequire(import.meta.url), __dirname: root })
  return (await import("../vendor/tesseract/tesseract-core-simd-lstm.mjs")).default
}
