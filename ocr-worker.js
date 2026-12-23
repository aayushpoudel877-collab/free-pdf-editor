import * as runtime from "./vendor/ort/ort.wasm.min.mjs"
import { setup, recognise } from "./lib/ocr.mjs"

setup({
  runtime,
  loader: async path => {
    const r = await fetch(new URL(path, import.meta.url))
    if (!r.ok) throw new Error("The text reader could not be downloaded. Check your connection and try again.")
    return new Uint8Array(await r.arrayBuffer())
  },
  core: async () => (await import("./vendor/tesseract/tesseract-core-simd-lstm.mjs")).default, // only for Nepali
  threads: self.crossOriginIsolated ? Math.min(8, Math.max(1, navigator.hardwareConcurrency >> 1)) : 1,
})
onmessage = async ({ data: { id, image, lang } }) => {
  try {
    postMessage({ id, result: await recognise(image, lang, progress => postMessage({ id, progress })) })
  } catch (e) {
    postMessage({ id, error: { message: e.message } })
  }
}
postMessage({ id: 0 }) // ready
