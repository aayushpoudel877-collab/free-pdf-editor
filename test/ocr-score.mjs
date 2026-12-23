// Word recall of the OCR on images with known text: node test/ocr-score.mjs <image> <text file> [lang]
import { readFileSync } from "node:fs"
import { availableParallelism } from "node:os"
import { core, loader } from "./node.mjs"
import * as runtime from "onnxruntime-web"
import { open } from "../lib/engine.mjs"
import { setup, recognise } from "../lib/ocr.mjs"
setup({ runtime, loader, core, threads: Math.min(4, availableParallelism()) })
const words = s => s.normalize("NFKC").toLowerCase().match(/[\p{L}\p{M}\p{N}]+/gu) ?? []
const [image, truth, lang = "latin"] = process.argv.slice(2)
const ed = await open([new Uint8Array(readFileSync(image))], { loader })
const pic = ed.picture(0), t = Date.now(), lines = await recognise(pic, lang)
await ed.apply(ed.ocrOp(0, lines, pic.scale))
const got = new Map()
for (const w of words(ed.lines(0).map(l => l.text).join("\n"))) got.set(w, (got.get(w) ?? 0) + 1)
const want = words(readFileSync(truth, "utf8"))
const found = want.filter(w => got.get(w) > 0 && got.set(w, got.get(w) - 1)).length
console.log(`${image}: ${(found / want.length * 100).toFixed(2)}% of ${want.length} words, ${lines.length} lines, ${((Date.now() - t) / 1000).toFixed(1)} s`)
process.exit(0)
