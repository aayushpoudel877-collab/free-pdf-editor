// Read text from an image with PaddleOCR models: find the lines, straighten each one, read it.
import { HEIGHT, prepare, readings, vote } from "./nepali.mjs"

let load, ort, tesseract
const sessions = new Map()
export function setup({ runtime, loader, threads, core }) {
  ort = runtime
  tesseract = core
  load = loader
  ort.env.wasm.numThreads = threads
}
async function session(name) {
  if (!sessions.has(name)) sessions.set(name, ort.InferenceSession.create(await load(`models/${name}.onnx`), { executionProviders: ["wasm"] }))
  return sessions.get(name)
}
const dictionaries = {}
async function dictionary(lang) {
  return dictionaries[lang] ??= ["", ...new TextDecoder().decode(await load(`models/${lang}.txt`)).split("\n"), " "]
}

// Sample a rectangle (centre, axis, size) of the image into a BGR tensor scaled to -1..1.
function sample(img, cx, cy, ux, uy, bw, bh, w, h) {
  const out = new Float32Array(3 * w * h), { data, width: W, height: H } = img, n = w * h
  // Average a few points per output pixel when shrinking, so thin strokes survive.
  const t = Math.max(1, Math.min(4, Math.round(bh / h)))
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    let r = 0, g = 0, b = 0
    for (let j = 0; j < t; j++) for (let i = 0; i < t; i++) {
      const u = ((x + (i + 0.5) / t) / w - 0.5) * bw, v = ((y + (j + 0.5) / t) / h - 0.5) * bh
      const sx = Math.min(W - 1.001, Math.max(0, cx + ux * u - uy * v - 0.5)), sy = Math.min(H - 1.001, Math.max(0, cy + uy * u + ux * v - 0.5))
      const x0 = sx | 0, y0 = sy | 0, fx = sx - x0, fy = sy - y0, a = (y0 * W + x0) * 4, d = H > 1 ? W * 4 : 0
      const w0 = (1 - fx) * (1 - fy), w1 = fx * (1 - fy), w2 = (1 - fx) * fy, w3 = fx * fy
      r += data[a] * w0 + data[a + 4] * w1 + data[a + d] * w2 + data[a + d + 4] * w3
      g += data[a + 1] * w0 + data[a + 5] * w1 + data[a + d + 1] * w2 + data[a + d + 5] * w3
      b += data[a + 2] * w0 + data[a + 6] * w1 + data[a + d + 2] * w2 + data[a + d + 6] * w3
    }
    const i = y * w + x, k = t * t * 127.5
    out[i] = b / k - 1; out[i + n] = g / k - 1; out[i + 2 * n] = r / k - 1
  }
  return out
}

function hull(pts) {
  pts.sort((a, b) => a[0] - b[0] || a[1] - b[1])
  const half = ps => {
    const h = []
    for (const p of ps) {
      while (h.length > 1 && (h.at(-1)[0] - h.at(-2)[0]) * (p[1] - h.at(-2)[1]) - (h.at(-1)[1] - h.at(-2)[1]) * (p[0] - h.at(-2)[0]) <= 0) h.pop()
      h.push(p)
    }
    return h.slice(0, -1)
  }
  return [...half(pts), ...half(pts.reverse())]
}
function smallestBox(pts) {
  const h = hull(pts)
  let best
  h.forEach((p, i) => {
    const q = h[(i + 1) % h.length], l = Math.hypot(q[0] - p[0], q[1] - p[1])
    if (!l) return
    const ux = (q[0] - p[0]) / l, uy = (q[1] - p[1]) / l
    let a = 1e9, b = -1e9, c = 1e9, d = -1e9
    for (const [x, y] of h) { const u = x * ux + y * uy, v = -x * uy + y * ux; a = Math.min(a, u); b = Math.max(b, u); c = Math.min(c, v); d = Math.max(d, v) }
    if (!best || (b - a) * (d - c) < best.area) best = { area: (b - a) * (d - c), ux, uy, a, b, c, d }
  })
  if (!best) return null
  let { ux, uy, a, b, c, d } = best
  const m = (a + b) / 2, n = (c + d) / 2
  let box = { cx: m * ux - n * uy, cy: m * uy + n * ux, ux, uy, w: b - a + 1, h: d - c + 1 }
  // Turn the axis so it points right.
  while (Math.abs(box.uy) > Math.abs(box.ux) + 1e-9) box = { ...box, ux: -box.uy, uy: box.ux, w: box.h, h: box.w }
  if (box.ux < 0) box = { ...box, ux: -box.ux, uy: -box.uy }
  return box
}

async function detect(img) {
  const { width: W, height: H } = img
  let k = Math.max(1, 736 / Math.min(W, H))
  k = Math.min(k, 1920 / Math.max(W, H))
  const w = Math.max(32, Math.round(W * k / 32) * 32), h = Math.max(32, Math.round(H * k / 32) * 32)
  const s = await session("det")
  const input = new ort.Tensor("float32", sample(img, W / 2, H / 2, 1, 0, W, H, w, h), [1, 3, h, w])
  const prob = (await s.run({ [s.inputNames[0]]: input }))[s.outputNames[0]].data
  const on = new Uint8Array(w * h)
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if (prob[y * w + x] > 0.3) {
    on[y * w + x] = 1
    if (x + 1 < w) on[y * w + x + 1] = 1
    if (y + 1 < h) { on[(y + 1) * w + x] = 1; if (x + 1 < w) on[(y + 1) * w + x + 1] = 1 }
  }
  const boxes = [], stack = []
  for (let i = 0; i < w * h; i++) {
    if (on[i] !== 1) continue
    const edge = []
    let sum = 0, n = 0
    on[i] = 2; stack.push(i)
    while (stack.length) {
      const j = stack.pop(), x = j % w, y = j / w | 0
      sum += prob[j]; n++
      let border = false
      for (const [a, b] of [[x - 1, y], [x + 1, y], [x, y - 1], [x, y + 1]]) {
        if (a < 0 || b < 0 || a >= w || b >= h) { border = true; continue }
        const q = b * w + a
        if (on[q] === 0) border = true
        else if (on[q] === 1) { on[q] = 2; stack.push(q) }
      }
      if (border) edge.push([x + 0.5, y + 0.5])
    }
    if (n < 12 || sum / n < 0.5 || edge.length < 4) continue
    const b = smallestBox(edge)
    if (!b || Math.min(b.w, b.h) < 3) continue
    const grow = b.w * b.h * 1.6 / (b.w + b.h) // PaddleOCR's own margin: the model marks a shrunken core
    const fx = W / w, fy = H / h
    boxes.push({ cx: b.cx * fx, cy: b.cy * fy, ux: b.ux, uy: b.uy, w: (b.w + grow) * fx, h: (b.h + grow) * fy })
  }
  return join(boxes)
}
// A heading with wide gaps can come back in pieces. Pieces that overlap on one line belong together.
function join(boxes) {
  const out = []
  for (const b of boxes.sort((a, b) => a.cx - b.cx)) {
    const a = out.find(a => {
      const dx = b.cx - a.cx, dy = b.cy - a.cy
      return a.ux * b.ux + a.uy * b.uy > 0.998 && Math.abs(dy * a.ux - dx * a.uy) < Math.min(a.h, b.h) * 0.25 && Math.max(a.h, b.h) < Math.min(a.h, b.h) * 1.5 && dx * a.ux + dy * a.uy < (a.w + b.w) / 2
    })
    if (!a) { out.push(b); continue }
    const dx = b.cx - a.cx, dy = b.cy - a.cy, along = dx * a.ux + dy * a.uy, off = dy * a.ux - dx * a.uy
    const from = -a.w / 2, to = Math.max(a.w / 2, along + b.w / 2), top = Math.min(-a.h / 2, off - b.h / 2), end = Math.max(a.h / 2, off + b.h / 2), u = (from + to) / 2, v = (top + end) / 2
    Object.assign(a, { cx: a.cx + a.ux * u - a.uy * v, cy: a.cy + a.uy * u + a.ux * v, w: to - from, h: end - top })
  }
  return out
}

async function read(img, b, lang) {
  const s = await session(lang), dict = await dictionary(lang)
  // Joined Nepali letters are too narrow for the model at their natural width.
  const wide = lang === "nepali" ? 1.6 : 1, flat = Math.min(3200 / wide | 0, Math.max(48, Math.ceil(48 * b.w / b.h)))
  const w = Math.ceil(flat * wide), tw = Math.max(w, 160)
  const px = sample(img, b.cx, b.cy, b.ux, b.uy, b.w, b.h, w, 48)
  const padded = new Float32Array(3 * 48 * tw)
  for (let c = 0; c < 3; c++) for (let y = 0; y < 48; y++) padded.set(px.subarray((c * 48 + y) * w, (c * 48 + y + 1) * w), (c * 48 + y) * tw)
  const out = (await s.run({ [s.inputNames[0]]: new ort.Tensor("float32", padded, [1, 3, 48, tw]) }))[s.outputNames[0]]
  const [, T, C] = out.dims, chars = []
  let prev = 0, score = 0
  for (let t = 0; t < T; t++) {
    let best = 0, p = -1
    for (let c = 0; c < C; c++) if (out.data[t * C + c] > p) { p = out.data[t * C + c]; best = c }
    if (best && best !== prev) { chars.push({ c: dict[best], x: (t + 0.5) / T * tw * flat / w }); score += p }
    prev = best
  }
  return { chars, score: chars.length ? score / chars.length : 0, px: flat === w ? px : sample(img, b.cx, b.cy, b.ux, b.uy, b.w, b.h, flat, 48), w: flat }
}

// Let the Nepali readers check a line. Lines without Nepali letters stay as they are.
function check(img, b, r) {
  const text = r.chars.map(c => c.c).join("")
  if (!/[\u0900-\u097f]/.test(text)) return r
  const w = Math.min(4800, Math.max(HEIGHT, Math.ceil(HEIGHT * b.w / b.h))), n = w * HEIGHT, px = sample(img, b.cx, b.cy, b.ux, b.uy, b.w, b.h, w, HEIGHT), grey = new Uint8Array(n)
  for (let i = 0; i < n; i++) grey[i] = (px[i] + px[i + n] * 2 + px[i + 2 * n]) / 4 * 127.5 + 127.5
  const found = readings(grey, w)
  const words = found[0]
  if (!words.length) return r
  const chars = vote([words.map(x => x.text), found[1].map(x => x.text), text.normalize("NFC").replaceAll("|", "।").split(/\s+/)]).flatMap((t, i) => {
    const { x0, x1 } = words[i], letters = [...t]
    return [...i ? [{ c: " " }] : [], ...letters.map((c, k) => ({ c, x: (x0 + (x1 - x0) * (k + 0.5) / letters.length) * r.w }))]
  })
  return { ...r, chars }
}

// Exact word edges, baseline and letter size from the ink in the straightened line.
function measure({ chars, px, w }, b) {
  const grey = new Float32Array(w * 48), n = w * 48
  for (let i = 0; i < n; i++) grey[i] = (px[i] + px[i + n] * 2 + px[i + 2 * n]) / 4
  const mid = Float32Array.from(grey).sort()[n >> 1]
  let top = 0
  for (const v of grey) top = Math.max(top, Math.abs(v - mid))
  const ink = i => Math.abs(grey[i] - mid) > Math.max(0.12, top * 0.4)
  const nepali = chars.some(x => /[\u0900-\u097f]/.test(x.c)), longest = nepali ? 400 : 100 // Nepali words hang from one unbroken bar
  const cols = new Uint16Array(w), rows = new Uint16Array(48)
  for (let y = 0; y < 48; y++) for (let x = 0; x < w;) {
    let e = x
    while (e < w && ink(y * w + e)) e++
    // A run longer than any letter is a ruled line, not text.
    if (e - x < longest) for (let i = x; i < e; i++) { cols[i]++; rows[y]++ }
    x = Math.max(e, x + 1)
  }
  // The widest blank stretch between two points: where one word really ends and the next begins.
  const blank = (from, to) => {
    const lo = Math.max(0, from | 0), hi = Math.min(w - 1, Math.ceil(to))
    const clear = Math.min(...cols.subarray(lo, hi + 1)) + 1 // photo noise can leave specks in a gap
    let best = null, s = -1
    for (let x = lo; x <= hi; x++) {
      if (cols[x] <= clear) { if (s < 0) s = x; if (!best || x - s > best[1] - best[0]) best = [s, x] } else s = -1
    }
    return best ?? [(from + to) / 2 - 1, (from + to) / 2 + 1]
  }
  const words = []
  let cur = null
  chars.forEach(ch => {
    if (ch.c === " ") { cur = null; return }
    if (!cur) words.push(cur = { text: "", a: ch.x, b: ch.x })
    cur.text += ch.c; cur.b = ch.x
  })
  if (!words.length) return null
  let first = 0, last = w - 1
  while (first < w && !cols[first]) first++
  while (last > 0 && !cols[last]) last--
  words[0].x0 = Math.min(first, words[0].a)
  words.at(-1).x1 = Math.max(last + 1, words.at(-1).b)
  for (let i = 1; i < words.length; i++) {
    const [e, s] = blank(words[i - 1].b, words[i].a)
    words[i - 1].x1 = e; words[i].x0 = s + 1
  }
  // Ink rows of this line only: grow out from the fullest row and stop at a real gap.
  let y0 = rows.indexOf(Math.max(...rows)), y1 = y0
  const need = Math.max(1, w * 0.002)
  for (let y = y0, gap = 0; y >= 0 && gap < 4; y--) rows[y] >= need ? (y0 = y, gap = 0) : gap++
  for (let y = y1, gap = 0; y < 48 && gap < 4; y++) rows[y] >= need ? (y1 = y, gap = 0) : gap++
  const text = words.map(x => x.text).join(" ")
  const up = /[A-Z0-9bdfhkltij()[\]{}|/\\!?'"&%$#@À-ß]/.test(text) ? 0.72 : 0.53
  const down = /[gjpqyQ()[\]{}|,;$@ç]/.test(text) ? 0.21 : 0.01
  const k = b.h / 48
  let size = (y1 - y0 + 1) / (up + down)
  // The baseline is where the ink thins out most sharply in the lower half.
  const bar = rows.indexOf(Math.max(...rows))
  let base = y1 + 1 - down * size, drop = 0
  for (let y = nepali ? bar + 9 : 20; y < 45; y++) {
    const d = rows[y - 1] + rows[y] - rows[y + 1] - rows[y + 2]
    if (d > drop) { drop = d; base = y + 1 }
  }
  // Marks above and below Nepali letters vary by line, so its size comes from the top bar and the baseline.
  if (nepali) size = (base - bar) / 0.58
  return { text, size: size * k, base: base * k, words: words.map(x => ({ text: x.text, x0: x.x0 * k, x1: Math.max(x.x1, x.x0 + 1) * k })) }
}

const turn = (img, q) => {
  const { data, width: W, height: H } = img, src = new Uint32Array(data.buffer, data.byteOffset, W * H)
  const w = q % 2 ? H : W, h = q % 2 ? W : H, out = new Uint32Array(w * h)
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const [a, b] = q === 1 ? [H - 1 - y, x] : q === 2 ? [W - 1 - x, H - 1 - y] : [y, W - 1 - x]
    out[b * w + a] = src[y * W + x]
  }
  return { data: new Uint8ClampedArray(out.buffer), width: w, height: h }
}

async function pass(img, lang, progress, probe) {
  // The orientation check and the full pass share their work.
  let boxes = [...img.boxes ??= await detect(img)]
  boxes.sort((a, b) => a.cy - b.cy || a.cx - b.cx)
  const total = boxes.length
  // For an orientation check a dozen of the longest lines is plenty.
  if (probe) boxes = boxes.sort((a, b) => b.w - a.w).slice(0, 12)
  const lines = []
  let sum = 0
  for (const [n, b] of boxes.entries()) {
    let r = b[lang] ??= await read(img, b, lang)
    if (!probe && lang === "nepali") r = check(img, b, r)
    sum += r.score * b.w
    if (!probe) progress?.((n + 1) / total)
    const m = r.score > 0.5 && measure(r, b)
    if (!m) continue
    const u = -b.w / 2, v = m.base - b.h / 2
    lines.push({ text: m.text, words: m.words, size: m.size, score: r.score, angle: Math.atan2(b.uy, b.ux), x: b.cx + b.ux * u - b.uy * v, y: b.cy + b.uy * u + b.ux * v })
  }
  const wide = boxes.reduce((t, b) => t + b.w, 0)
  return { lines, score: wide ? sum / wide : 0, tall: boxes.filter(b => b.h > b.w * 1.5).length > boxes.length * 0.5 }
}

// lang: "latin", "nepali" or "auto"
// -> [{text, words:[{text,x0,x1}], size, angle, x, y, score}] in image pixels; x,y is the start of the baseline.
export async function recognise(img, lang, progress) {
  // Try a few lines first. English pages score above 0.95 with the right reader and way up; a wrong one stays below 0.8.
  let best = { score: 0, q: 0, img, lang: lang === "auto" ? "latin" : lang }, tall
  const probe = async q => {
    const side = q ? turn(img, q) : img
    for (const l of lang === "auto" ? ["latin", "nepali"] : [lang]) {
      const r = await pass(side, l, null, true)
      if (!q) tall = r.tall
      if (!r.tall && r.score > best.score + 0.05) best = { score: r.score, q, img: side, lang: l }
      if (best.score > 0.85) return
    }
  }
  await probe(0)
  if (best.score < 0.85) for (const q of tall ? [1, 3] : [2]) await probe(q)
  if (best.lang === "nepali") await prepare(load, tesseract)
  const { q } = best, lines = (await pass(best.img, best.lang, progress)).lines
  if (!q) return lines
  const { width: W, height: H } = img
  return lines.map(l => {
    const [x, y] = q === 1 ? [l.y, H - l.x] : q === 2 ? [W - l.x, H - l.y] : [W - l.y, l.x]
    return { ...l, x, y, angle: l.angle - q * Math.PI / 2 }
  })
}
