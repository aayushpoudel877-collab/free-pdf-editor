// Nepali reading: two Tesseract models and PaddleOCR read each line, then vote on every word.
// They fail on different joined letters, so together they make far fewer mistakes than any one alone.

export const HEIGHT = 64 // line height the Tesseract models read best
const MODELS = ["devanagari", "nep"]
let ready

export async function prepare(load, makeCore) {
  if (ready) return
  const [wasm, list, ...models] = await Promise.all(["vendor/tesseract/tesseract-core-simd-lstm.wasm", "models/nepali-words.txt", ...MODELS.map(m => `models/${m}.traineddata`)].map(load))
  const core = await (await makeCore())({ wasmBinary: wasm, print() {}, printErr() {} })
  const readers = MODELS.map((m, i) => {
    core.FS.writeFile(`${m}.traineddata`, models[i])
    const api = new core.TessBaseAPI()
    if (api.Init(null, m, 1)) throw new Error("The Nepali reader could not start. Reload the page and try again.")
    api.SetVariable("tessedit_pageseg_mode", "7") // the picture is one line of text
    api.SetVariable("user_defined_dpi", "300")
    return api
  })
  ready = { core, readers, known: new Set(new TextDecoder().decode(list).normalize("NFC").split(/\s+/)) }
}

// grey: one line, w x HEIGHT bytes -> a reading per model, [{text, x0, x1}] with x as a fraction of the width
export function readings(grey, w) {
  const { core, readers } = ready, head = new TextEncoder().encode(`P5\n${w} ${HEIGHT}\n255\n`), file = new Uint8Array(head.length + grey.length)
  file.set(head); file.set(grey, head.length)
  core.FS.writeFile("/input", file)
  return readers.map(api => {
    if (api.SetImageFile(1, 0) === 1) throw new Error("This picture could not be read.")
    api.Recognize(null)
    return api.GetTSVText(0).split("\n").map(r => r.split("\t")).filter(r => r[0] === "5" && r[11]?.trim())
      .map(r => ({ text: r[11].trim().normalize("NFC").replaceAll("|", "।").replace(/[\u200c\u200d]+$/, ""), x0: r[6] / w, x1: (+r[6] + +r[8]) / w }))
  })
}

function distance(a, b) {
  a = [...a]; b = [...b]
  let row = [0, ...b.map((_, j) => j + 1)]
  a.forEach((x, i) => {
    const next = [i + 1]
    b.forEach((y, j) => next.push(Math.min(row[j] + (x !== y), row[j + 1] + 1, next[j] + 1)))
    row = next
  })
  return row.at(-1) / Math.max(a.length, b.length, 1)
}
// For each word of a, the word of b in the same place, or undefined.
function align(a, b) {
  const D = [], gap = 0.7, out = [], cost = (i, j) => distance(a[i - 1], b[j - 1]) * 1.2
  for (let i = 0; i <= a.length; i++) for (let j = 0; j <= b.length; j++) (D[i] ??= [])[j] = !i || !j ? (i + j) * gap : Math.min(D[i - 1][j - 1] + cost(i, j), D[i - 1][j] + gap, D[i][j - 1] + gap)
  for (let i = a.length, j = b.length; i && j;) {
    if (D[i][j] === D[i - 1][j - 1] + cost(i, j)) out[--i] = b[--j]
    else if (D[i][j] === D[i - 1][j] + gap) i--
    else j--
  }
  return out
}
// The full stop may or may not be spaced from its word, so it stays out of the comparison.
const stem = w => w.replace(/।+$/, ""), bare = w => w.replace(/^[^\u0900-\u097f]+|[^\u0900-\u097f]+$/g, "")

// lists: words of each reader, best reader first -> the first reader's words, corrected
export function vote(lists, known = ready.known) {
  const [base, ...rest] = lists, stems = base.map(stem), others = rest.map(l => align(stems, l.map(stem).filter(Boolean)))
  return base.map((word, i) => {
    if (!stems[i]) return word
    const said = [stems[i], ...others.map(o => o[i])].filter(Boolean)
    const votes = w => said.filter(x => x === w).length + (known.has(bare(w)) ? 1.5 : 0)
    return said.reduce((a, b) => votes(b) > votes(a) ? b : a) + word.slice(stems[i].length)
  })
}
