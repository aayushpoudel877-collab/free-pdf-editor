// Work on text that is part of a scanned image: lift words, wipe ink, find a matching font.
import * as mupdf from "../vendor/mupdf/mupdf.js"
import { need, fontFile, shape } from "./fonts.mjs"

const RGB = mupdf.ColorSpace.DeviceRGB
export const DENSITY = 4 // pixels per point: 288 dpi, about the sharpness of a good scan

// Render part of a page in a line's own frame: u runs along the baseline, v points down, origin at `o`.
export function grab(page, frame, [u0, v0, u1, v1]) {
  const k = DENSITY
  const box = [Math.floor(u0 * k), Math.floor(v0 * k), Math.ceil(u1 * k), Math.ceil(v1 * k)]
  const pix = new mupdf.Pixmap(RGB, box, false)
  pix.clear(255)
  const dev = new mupdf.DrawDevice(mupdf.Matrix.concat(mupdf.Matrix.invert(frame), [k, 0, 0, k, 0, 0]), pix)
  page.run(dev, mupdf.Matrix.identity)
  dev.close()
  dev.destroy()
  return { pix, w: box[2] - box[0], h: box[3] - box[1], rect: box.map(n => n / k) }
}

const lum = (p, i) => (p[i] * 77 + p[i + 1] * 150 + p[i + 2] * 29) >> 8

// Ink is whatever stands out from the paper. The paper level is taken per block so shadows do not count.
export function inkMask({ pix, w, h }) {
  const p = pix.getPixels(), stride = pix.getStride()
  const L = new Uint8Array(w * h)
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) L[y * w + x] = lum(p, y * stride + x * 3)
  const cols = Math.max(1, Math.round(w / Math.max(16, h))), step = w / cols, paper = []
  let contrast = 0
  for (let c = 0; c < cols; c++) {
    const hist = new Uint32Array(256)
    let n = 0
    for (let y = 0; y < h; y++) for (let x = c * step | 0; x < Math.min(w, (c + 1) * step | 0); x++) { hist[L[y * w + x]]++; n++ }
    let sum = 0, mid = 0
    while ((sum += hist[mid]) < n / 2) mid++
    paper.push(mid)
  }
  const diff = (y, x) => {
    const f = Math.max(0, Math.min(cols - 1, x / step - 0.5)), i = Math.floor(f), j = Math.min(cols - 1, i + 1)
    return Math.abs(L[y * w + x] - (paper[i] + (paper[j] - paper[i]) * (f - i)))
  }
  for (let y = 0; y < h; y += 2) for (let x = 0; x < w; x += 2) contrast = Math.max(contrast, diff(y, x))
  const limit = Math.max(18, contrast * 0.3)
  const mask = new Uint8Array(w * h)
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if (diff(y, x) > limit) mask[y * w + x] = 1
  // Marks that hang in from the line above or below belong to that line: 3 = leave alone.
  const stack = [], from = h * 0.4, to = h * 0.72
  for (let e = 0; e < 2 * w; e++) {
    const start = e < w ? e : (h - 1) * w + e - w
    if (mask[start] !== 1) continue
    const part = []
    let reaches = false
    mask[start] = 3; stack.push(start)
    while (stack.length) {
      const i = stack.pop(), x = i % w, y = i / w | 0
      part.push(i)
      if (y > from && y < to) reaches = true
      if (x > 0 && mask[i - 1] === 1) { mask[i - 1] = 3; stack.push(i - 1) }
      if (x < w - 1 && mask[i + 1] === 1) { mask[i + 1] = 3; stack.push(i + 1) }
      if (y > 0 && mask[i - w] === 1) { mask[i - w] = 3; stack.push(i - w) }
      if (y < h - 1 && mask[i + w] === 1) { mask[i + w] = 3; stack.push(i + w) }
    }
    if (reaches) for (const i of part) mask[i] = 4
  }
  for (let i = 0; i < mask.length; i++) if (mask[i] === 4) mask[i] = 1
  return { mask, L }
}

function spread(mask, w, h, r, v = 1) {
  const grow = new Uint8Array(mask)
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if (mask[y * w + x] === v)
    for (let j = Math.max(0, y - r); j <= Math.min(h - 1, y + r); j++)
      for (let i = Math.max(0, x - r); i <= Math.min(w - 1, x + r); i++) if (!grow[j * w + i]) grow[j * w + i] = v
  return grow
}

// Turn a lifted word into pure ink by dividing its own paper out, so it can land on lighter or darker paper.
// Dark ink becomes a picture to multiply onto the page; light ink on a dark ground gets an opacity instead.
export function cutout(shot, letter) {
  const { pix, w, h } = shot, stride = pix.getStride(), ink = pix.getPixels().slice()
  wipe(shot, letter)
  const p = pix.getPixels(), diff = new Float32Array(w * h)
  let sum = 0
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = y * stride + x * 3
    for (let c = 0; c < 3; c++) { const d = ink[i + c] - p[i + c]; sum += d; diff[y * w + x] = Math.max(diff[y * w + x], Math.abs(d)) }
  }
  if (sum <= 0) {
    for (let i = 0; i < p.length; i++) { const v = 255 * ink[i] / (p[i] || 1); p[i] = v > 240 ? 255 : v }
    return null
  }
  const strong = diff.filter(d => d > 18).sort(), full = strong[strong.length * 0.8 | 0] || 255
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = y * stride + x * 3, a = Math.min(1, diff[y * w + x] / full)
    if (a) for (let c = 0; c < 3; c++) p[i + c] = Math.max(0, Math.min(255, p[i + c] + (ink[i + c] - p[i + c]) / a))
    diff[y * w + x] = a < 0.06 ? 0 : a * 255
  }
  return Uint8Array.from(diff)
}

// Fill the ink with the paper around it. Ruled lines (much longer than a letter) stay.
export function wipe(shot, letter) {
  const { pix, w, h } = shot
  const { mask } = inkMask(shot)
  const p = pix.getPixels(), stride = pix.getStride(), long = letter * DENSITY * 2.5, gap = Math.ceil(letter * DENSITY * 0.17)
  // Blurred letters can touch and look like a rule, but a rule has bare paper above and below it.
  const clear = (y, x, e) => [y - gap, y + gap].every(v => {
    let n = 0
    if (v >= 0 && v < h) for (let i = x; i < e; i++) n += mask[v * w + i] === 1
    return n < (e - x) * 0.25
  })
  for (let y = 0; y < h; y++) for (let x = 0; x < w;) {
    let e = x
    while (e < w && mask[y * w + e] === 1) e++
    if (e - x > long && clear(y, x, e)) mask.fill(2, y * w + x, y * w + e)
    x = Math.max(e, x + 1)
  }
  for (let x = 0; x < w; x++) {
    let n = 0
    for (let y = 0; y < h; y++) n += mask[y * w + x] === 1 || mask[y * w + x] === 2
    if (n >= h * 0.98) for (let y = 0; y < h; y++) mask[y * w + x] = 2
  }
  const grow = spread(spread(mask, w, h, 3), w, h, 3, 3)
  // The typical colour of the nearest bare paper on one side; a single pixel would leave streaks.
  const paper = (y, x, step) => {
    const near = []
    for (let i = x, n = 0; n < 24 && near.length < 9 && i >= 0 && i < w && grow[y * w + i] !== 2; i += step, n++) if (!grow[y * w + i]) near.push(y * stride + i * 3)
    return near.length < 3 ? null : [0, 1, 2].map(c => near.map(i => p[i + c]).sort((a, b) => a - b)[near.length >> 1])
  }
  for (let y = 0; y < h; y++) for (let x = 0; x < w;) {
    if (grow[y * w + x] !== 1) { x++; continue }
    let e = x
    while (e < w && grow[y * w + e] === 1) e++
    const a = paper(y, x - 1, -1), b = paper(y, e, 1)
    if (a || b) for (let i = x; i < e; i++) {
      const t = (i - x + 1) / (e - x + 1)
      for (let c = 0; c < 3; c++) p[y * stride + i * 3 + c] = (a ?? b)[c] + ((b ?? a)[c] - (a ?? b)[c]) * t
    }
    // A row with no paper at all copies the row above.
    else if (y > 0) for (let i = x * 3; i < e * 3; i++) p[y * stride + i] = p[(y - 1) * stride + i]
    x = e
  }
}

function bounds(mask, w, h, from = 0, to = w) {
  let x0 = w, x1 = -1, y0 = h, y1 = -1
  for (let y = 0; y < h; y++) for (let x = from; x < to; x++) if (mask[y * w + x] === 1) {
    if (x < x0) x0 = x
    if (x > x1) x1 = x
    if (y < y0) y0 = y
    if (y > y1) y1 = y
  }
  return x1 < 0 ? null : { x0, x1: x1 + 1, y0, y1: y1 + 1 }
}

// Move a cut that falls inside a letter to the nearest gap between words.
export function cut(page, frame, u, size) {
  const reach = size * 0.55, shot = grab(page, frame, [u - reach * 3, -size * 0.95, u + reach * 3, size * 0.32])
  const { mask } = inkMask(shot), { w, h, rect } = shot
  let best = null, start = -1
  for (let x = 0; x <= w; x++) {
    let ink = 0
    for (let y = 0; x < w && y < h; y++) ink += mask[y * w + x] === 1
    if (x < w && ink <= h * 0.04) { if (start < 0) start = x; continue }
    if (start >= 0) {
      const a = rect[0] + start / DENSITY, b = rect[0] + x / DENSITY
      const spot = Math.max(a, Math.min(b, Math.max(u - reach, Math.min(u + reach, (a + b) / 2)))), off = Math.abs(spot - u)
      if (off <= reach && b - a > size * 0.12 && (!best || Math.min(b - a, size * 0.4) - off * 0.2 > best.score)) best = { spot, score: Math.min(b - a, size * 0.4) - off * 0.2 }
    }
    start = -1
  }
  shot.pix.destroy()
  return best ? best.spot : u
}

const S = 48, TOP = -67 // sample size and the row above the baseline where samples start
function sampleWord(b, text) {
  const cache = b.samples ??= new Map()
  if (cache.has(text)) return cache.get(text)
  const t = new mupdf.Text(), h = S * 2
  let pen = 0
  for (const g of shape(b, text)) { t.showGlyph(b.font, [S, 0, 0, -S, (pen + g.x) * S, -g.y * S], g.gid, 32); pen += g.adv }
  const pix = new mupdf.Pixmap(mupdf.ColorSpace.DeviceGray, [-S / 2, TOP, Math.ceil(pen * S + S / 2), TOP + h], false)
  pix.clear(255)
  const dev = new mupdf.DrawDevice(mupdf.Matrix.identity, pix)
  dev.fillText(t, mupdf.Matrix.identity, mupdf.ColorSpace.DeviceGray, [0], 1)
  dev.close()
  const q = pix.getPixels(), stride = pix.getStride(), w = pix.getWidth(), m = new Uint8Array(w * h)
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) m[y * w + x] = q[y * stride + x] < 128 ? 1 : 0
  dev.destroy(); pix.destroy(); t.destroy()
  const out = { m, w, box: bounds(m, w, h) }
  cache.set(text, out)
  return out
}

// Which bundled font does this ink look like? Draw the longest words in each and compare the shapes.
// words: [{text, u0, u1}] in points along the baseline.
export async function match(shot, words, nepali) {
  const { mask, L } = inkMask(shot), { w, h, rect } = shot
  const p = shot.pix.getPixels(), stride = shot.pix.getStride()
  // Ink colour: the average of the strongest tenth of the ink, so soft edges do not wash it out.
  const strong = []
  let paper = 0, n = 0
  for (let i = 0; i < w * h; i++) if (mask[i] === 1) strong.push(i); else { paper += L[i]; n++ }
  if (!strong.length) return null
  paper /= n || 1
  strong.sort((a, b) => Math.abs(L[b] - paper) - Math.abs(L[a] - paper))
  strong.length = Math.max(1, strong.length / 10 | 0)
  const color = [0, 1, 2].map(c => strong.reduce((s, i) => s + p[(i / w | 0) * stride + (i % w) * 3 + c], 0) / strong.length / 255)

  const px = u => Math.max(0, Math.min(w, Math.round((u - rect[0]) * DENSITY)))
  const picks = [...words].sort((a, b) => b.text.length - a.text.length).slice(0, 5)
    .map(x => ({ text: x.text, box: bounds(mask, w, h, px(x.u0) - 2 < 0 ? 0 : px(x.u0) - 2, px(x.u1) + 2) })).filter(x => x.box)
  if (!picks.length) return null
  const middle = a => a.sort((x, y) => x - y)[a.length >> 1]
  let best = null
  const families = nepali ? ["nepali"] : ["sans", "serif", "mono", "calibri", "cambria"], slants = nepali ? [false] : [false, true]
  await Promise.all(families.flatMap(f => [false, true].flatMap(b => slants.map(i => need(fontFile(f, b, i)))))) // download together
  for (const family of families)
    for (const bold of [false, true]) for (const italic of slants) {
      const b = await need(fontFile(family, bold, italic)), sizes = [], wide = [], shifts = []
      let score = 0
      for (const { text, box } of picks) {
        const { m, w: mw, box: c } = sampleWord(b, text)
        if (!c) continue
        const bw = box.x1 - box.x0, bh = box.y1 - box.y0
        const scale = bh / (c.y1 - c.y0), stretch = bw / ((c.x1 - c.x0) * scale)
        let same = 0, a = 0, d = 0
        for (let y = 0; y < bh; y++) {
          const cy = c.y0 + ((y + 0.5) / scale | 0)
          for (let x = 0; x < bw; x++) {
            const i = mask[(y + box.y0) * w + x + box.x0] === 1 ? 1 : 0, j = m[cy * mw + c.x0 + ((x + 0.5) / (scale * stretch) | 0)]
            same += i & j; a += i; d += j
          }
        }
        score += (2 * same / (a + d || 1) - 0.5 * Math.abs(Math.log(stretch))) / picks.length
        sizes.push(S * scale / DENSITY)
        wide.push(stretch)
        shifts.push(rect[1] + (box.y1 - (c.y1 + TOP) * scale) / DENSITY) // how far the true baseline is below the assumed one
      }
      if (sizes.length && (!best || score > best.score)) best = { score, family, bold, italic, color, size: middle(sizes), stretch: middle(wide), shift: middle(shifts) }
    }
  return best
}
