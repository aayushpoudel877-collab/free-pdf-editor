// The editor engine. Runs in a browser worker and in Node; no DOM.
import * as mupdf from "../vendor/mupdf/mupdf.js"
import { FAMILIES, isDevanagari, fontFile, describe, need, shape, probe, hasInk, setLoader, groupFont, SILENT } from "./fonts.mjs"
import { strip } from "./strip.mjs"
import { grab, wipe, match, cutout, cut } from "./scan.mjs"

const M = mupdf.Matrix
const LIGATURES = { ﬀ: "ff", ﬁ: "fi", ﬂ: "fl", ﬃ: "ffi", ﬄ: "ffl", ﬅ: "st", ﬆ: "st" }
const len = (x, y) => Math.hypot(x, y)
const num = n => +n.toFixed(4) + ""
const at = (m, x, y) => [m[0], m[1], m[2], m[3], x, y]

const spot = g => g.gid + "," + Math.round(g.m[4] * 10) + "," + Math.round(g.m[5] * 10)

export class EditError extends Error {
  constructor(code, message) { super(message); this.code = code }
}

export async function open(files, { loader, password } = {}) {
  if (loader) setLoader(loader)
  const isPdf = b => new TextDecoder("latin1").decode(b.subarray(0, 1024)).includes("%PDF-")
  const bytes = files.length === 1 && isPdf(files[0]) ? files[0] : imagesToPdf(files)
  const ed = new Editor(bytes, password)
  ed.fresh = bytes !== files[0]
  return ed
}

function load(bytes, password) {
  let doc
  try { doc = mupdf.Document.openDocument(bytes, "application/pdf").asPDF() } catch (e) {
    throw new EditError("damaged", "This file is damaged and could not be opened.")
  }
  if (doc.needsPassword() && !(password && doc.authenticatePassword(password)))
    throw new EditError("password", password ? "That password is not right." : "This PDF needs a password.")
  if (password) doc.authenticatePassword(password)
  if (!doc.countPages()) throw new EditError("damaged", "This PDF has no pages.")
  return doc
}

// Phone photos carry their rotation in EXIF, not in the pixels.
function exifRotation(b) {
  if (b[0] !== 0xff || b[1] !== 0xd8) return 0
  const v = new DataView(b.buffer, b.byteOffset, b.byteLength)
  for (let i = 2; i + 4 < b.length && b[i] === 0xff; i += 2 + v.getUint16(i + 2)) {
    if (b[i + 1] !== 0xe1 || v.getUint32(i + 4) !== 0x45786966) continue
    const t = i + 10, le = v.getUint16(t) === 0x4949, ifd = t + v.getUint32(t + 4, le)
    for (let n = v.getUint16(ifd, le), j = ifd + 2; n--; j += 12)
      if (v.getUint16(j, le) === 0x112) return { 3: 180, 6: 90, 8: 270 }[v.getUint16(j + 8, le)] || 0
    return 0
  }
  return 0
}

function imagesToPdf(files) {
  const doc = new mupdf.PDFDocument()
  for (const f of files) {
    let image
    try { image = new mupdf.Image(f) } catch (e) { throw new EditError("type", "Open a PDF, JPG or PNG file.") }
    const w = image.getWidth(), h = image.getHeight(), dpi = image.getXResolution()
    // Use the image's own resolution when it gives a sensible page, otherwise fit A4 width.
    const pt = dpi > 96 && w * 72 / dpi < 1500 ? 72 / dpi : (w > h ? 842 : 595) / w
    const res = { XObject: { I: doc.addImage(image) } }
    const body = `q ${num(w * pt)} 0 0 ${num(h * pt)} 0 0 cm /I Do Q`
    doc.insertPage(-1, doc.addPage([0, 0, w * pt, h * pt], exifRotation(f), res, body))
  }
  return doc.saveToBuffer("").asUint8Array().slice()
}

class Editor {
  constructor(bytes, password, undo = true) {
    this.bytes = bytes
    this.password = password
    this.doc = load(bytes, password)
    this.locked = !this.doc.hasPermission("edit")
    if (undo) this.doc.enableJournal()
    this.ops = []
    this.undone = []
    this.reset()
  }
  reset() { this.models = new Map(); this.fonts = new Map(); this.added = new Map(); this.groups = new Map() }
  // Merely loading a page can make MuPDF repair or complete it, and its journal insists on an open operation.
  look(fn) {
    this.doc.beginImplicitOperation()
    try { return fn() } finally { this.doc.endOperation() }
  }
  get pageCount() { return this.doc.countPages() }
  size(i) { const [a, b, c, d] = this.look(() => this.doc.loadPage(i).getBounds()); return [c - a, d - b] }

  render(i, scale) {
    const pix = this.look(() => this.doc.loadPage(i).toPixmap(M.scale(scale, scale), mupdf.ColorSpace.DeviceRGB, true, true))
    // White paper behind transparent pages.
    const w = pix.getWidth(), h = pix.getHeight(), s = pix.getStride(), p = pix.getPixels()
    const data = new Uint8ClampedArray(w * h * 4)
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const a = y * s + x * 4, b = (y * w + x) * 4, k = 255 - p[a + 3]
      data[b] = p[a] + k; data[b + 1] = p[a + 1] + k; data[b + 2] = p[a + 2] + k; data[b + 3] = 255
    }
    pix.destroy()
    return { width: w, height: h, data }
  }

  // ---- reading a page ----

  model(i) {
    if (!this.models.has(i)) this.models.set(i, this.look(() => this.readPage(i)))
    return this.models.get(i)
  }
  // Every glyph the page draws, with its font, matrix and whether it shows.
  glyphs(page, visit) {
    let last, before
    const read = (visible, clip) => (text, ...rest) => {
      // Outlined text is painted twice (fill, then stroke) but written once.
      const repeat = text.pointer === before
      before = text.pointer
      const ctm = rest.find(a => a?.length === 6)
      const alpha = visible ? rest.at(-1) : 1
      text.walk({
        showGlyph(font, trm, gid, u) {
          if (gid < 0) { if (last) last.text += String.fromCodePoint(u); return }
          const m = M.concat(trm, ctm)
          last = { font, m, gid, u, text: String.fromCodePoint(Math.max(0, u)), visible, clip, alpha: typeof alpha === "number" ? alpha : 1 }
          if (!repeat) visit(last)
        },
      })
    }
    const dev = new mupdf.Device({ fillText: read(true), strokeText: read(true), clipText: read(true, true), clipStrokeText: read(true, true), ignoreText: read(false) })
    page.runPageContents(dev, M.identity)
    dev.close()
  }
  readPage(i) {
    const page = this.doc.loadPage(i)
    const glyphs = new Map()
    const key = (x, y) => Math.round(x * 10) + "," + Math.round(y * 10)
    const drawn = []
    this.glyphs(page, g => { drawn.push(g); const k = key(g.m[4], g.m[5]); glyphs.has(k) ? glyphs.get(k).push(g) : glyphs.set(k, [g]) })
    const take = (x, y) => {
      for (const dx of [0, -1, 1]) for (const dy of [0, -1, 1]) {
        const list = glyphs.get(Math.round(x * 10) + dx + "," + (Math.round(y * 10) + dy))
        if (list?.length) return list.shift()
      }
    }

    const lines = []
    let block = -1, line
    page.toStructuredText("preserve-ligatures,preserve-whitespace").walk({
      beginTextBlock() { block++ },
      beginLine(box, wmode, dir) { line = { block, box, dir, wmode, recs: [], rtl: false }; lines.push(line) },
      onChar(c, o, font, size, quad, color, bidi) {
        font.destroy()
        if (c === SILENT) return
        if (bidi & 1) line.rtl = true
        const g = take(o[0], o[1]), prev = line.recs.at(-1)
        const s = LIGATURES[c] ?? (c === "\u00a0" ? " " : c)
        if (!g && s.trim() && !(prev && Math.abs(o[0] - prev.o[0]) + Math.abs(o[1] - prev.o[1]) < size * 1.5)) return // text of a form field or note
        if (!g && prev && s.trim()) { prev.s += s; prev.quad = [prev.quad[0], prev.quad[1], quad[2], quad[3], prev.quad[4], prev.quad[5], quad[6], quad[7]]; return }
        line.recs.push({ s, o, size, quad, color: color.length === 3 ? color : [0, 0, 0], g })
      },
    })
    // One letter group can be several shapes (Nepali). Shapes no character claimed belong to the one drawn just before.
    const owner = new Map()
    for (const l of lines) for (const r of l.recs) if (r.g) owner.set(r.g, r)
    let own = null
    for (const g of drawn) {
      if (owner.has(g)) { own = owner.get(g); own.all = [g] } else if (own && len(g.m[4] - own.g.m[4], g.m[5] - own.g.m[5]) < own.size * 3) own.all.push(g)
    }
    for (const r of owner.values()) {
      if (r.all.length < 2) continue
      r.parts = r.all
    }
    const model = { page: i, bounds: page.getBounds(), lines: [] }
    for (const l of lines) {
      while (l.recs.length && !l.recs.at(-1).s.trim()) l.recs.pop()
      while (l.recs.length && !l.recs[0].s.trim()) l.recs.shift()
      const first = l.recs.find(r => r.g)
      if (!first) continue
      // Unit vector along the baseline, taken from the glyph itself.
      const [a, b] = first.g.m, k = len(a, b)
      l.u = [a / k, b / k]
      l.recs.forEach((r, n) => {
        const next = l.recs[n + 1]
        r.pos = (r.o[0] - l.recs[0].o[0]) * l.u[0] + (r.o[1] - l.recs[0].o[1]) * l.u[1]
        r.end = (r.quad[2] - l.recs[0].o[0]) * l.u[0] + (r.quad[3] - l.recs[0].o[1]) * l.u[1]
        if (r.parts) r.end = Math.max(...r.parts.map(g => (g.m[4] - l.recs[0].o[0]) * l.u[0] + (g.m[5] - l.recs[0].o[1]) * l.u[1] + g.font.advanceGlyph(g.gid) * len(g.m[0], g.m[1])))
        r.g ??= null
        if (next) r.adv = (next.o[0] - r.o[0]) * l.u[0] + (next.o[1] - r.o[1]) * l.u[1]
        else r.adv = Math.max(0, r.end - r.pos)
      })
      l.o = l.recs[0].o
      l.text = l.recs.map(r => r.s).join("")
      l.width = Math.max(...l.recs.map(r => r.end))
      l.scan = l.recs.some(r => r.g && !r.g.visible)
      l.fixed = l.rtl || l.wmode === 1
      l.id = model.lines.push(l) - 1
    }
    return model
  }

  lines(i) {
    return this.model(i).lines.map(l => {
      const g = l.recs.find(r => r.g).g
      return {
        id: l.id, text: l.text, box: l.box, scan: l.scan, fixed: l.fixed, block: l.block,
        origin: l.o, angle: Math.atan2(l.u[1], l.u[0]), width: l.width,
        style: { ...describe(g.font), size: len(g.m[2], g.m[3]), color: l.recs.find(r => r.g).color },
      }
    })
  }

  // For a scanned line the style has to be read from the ink.
  async scanStyle(page, l) {
    if (l.found === undefined) {
      const size = len(...l.recs.find(r => r.g).g.m.slice(2, 4))
      const shot = grab(page, this.frame(l), [-size * 0.1, -size * 0.95, l.width + size * 0.1, size * 0.32])
      const words = []
      for (const r of l.recs) {
        if (r.s === " " || !words.length) words.push({ text: "", u0: r.pos, u1: r.end })
        if (r.s === " ") continue
        const w = words.at(-1)
        if (!w.text) w.u0 = r.pos
        w.text += r.s
        w.u1 = r.end
      }
      l.found = await match(shot, words.filter(w => w.text), isDevanagari(l.text))
    }
    return l.found
  }
  async style(i, id) {
    const l = this.model(i).lines[id], plain = this.lines(i)[id].style
    const s = l.scan && await this.scanStyle(this.look(() => this.doc.loadPage(i)), l)
    return s ? { ...plain, name: "", family: s.family, bold: s.bold, italic: s.italic, size: s.size, color: s.color } : plain
  }
  frame(l) { return [l.u[0], l.u[1], -l.u[1], l.u[0], l.o[0], l.o[1]] }

  fontInfo(f) {
    const id = f.isIndirect() ? f.asIndirect() : f.toString()
    if (!this.fonts.has(id)) {
      let info = null
      try { info = probe(f) } catch (e) { /* unreadable font: the bundled ones stand in */ }
      this.fonts.set(id, info)
    }
    return this.fonts.get(id)
  }
  // Every font a page can reach, including inside reused parts.
  pageFonts(page) {
    const found = []
    const walk = (res, depth) => {
      if (!res.isDictionary() || depth > 5) return
      const fonts = res.get("Font")
      if (fonts.isDictionary()) fonts.forEach(f => {
        if (this.fontInfo(f)) found.push(this.fontInfo(f))
      })
      const xo = res.get("XObject")
      if (xo.isDictionary()) xo.forEach(x => { if (x.get("Subtype").toString() === "/Form") walk(x.get("Resources"), depth + 1) })
    }
    walk(page.getObject().getInheritable("Resources"), 0)
    return found
  }

  // ---- operations ----

  async apply(op) {
    if (this.locked) throw new EditError("locked", "The owner of this PDF does not allow editing. Open it with the owner password to edit it.")
    this.doc.beginOperation(op.type)
    try {
      const note = await this.run(op)
      this.doc.endOperation()
      this.ops.push(op)
      this.undone = []
      this.models.delete(op.page)
      return note
    } catch (e) {
      this.doc.abandonOperation()
      this.reset()
      throw e
    }
  }
  run(op) {
    return { edit: this.edit, move: this.move, add: this.add, ocr: this.ocr, field: this.field }[op.type].call(this, op)
  }
  undo() {
    if (!this.ops.length) return null
    const op = this.ops.pop()
    this.undone.push(op); this.doc.undo(); this.reset()
    return op.page
  }
  redo() {
    if (!this.undone.length) return null
    const op = this.undone.pop()
    this.ops.push(op); this.doc.redo(); this.reset()
    return op.page
  }
  // Levels above 1 merge "duplicate" objects and can swap fonts, so only unused objects are dropped.
  // Saving ends MuPDF's undo history, so replay the edits on a fresh copy and save that one.
  async save() {
    const copy = new Editor(this.bytes, this.password, false)
    for (const op of this.ops) { await copy.run(op); copy.models.delete(op.page) }
    const out = copy.doc.saveToBuffer("garbage=1,compress").asUint8Array().slice()
    copy.doc.destroy()
    return out
  }

  // One new character (or shaped Devanagari word) in the style of an existing glyph.
  async item(s, like, style = {}) {
    const r = like, m = r.g?.m ?? [r.size, 0, 0, -r.size, 0, 0]
    const color = style.color ?? r.color
    const own = r.info && !style.family && style.bold === undefined && style.italic === undefined
    const k = style.size ? style.size / len(m[2], m[3]) : 1
    const mat = m.slice(0, 4).map(v => v * k)
    const base = { s, m: mat, color, alpha: r.g?.alpha ?? 1, visible: true, size: r.size * k }
    if (own && !isDevanagari(s)) {
      const g = r.info.byChar.get(s.codePointAt(0)) ?? (s === " " ? r.info.byChar.get(160) : null)
      if (g && (s === " " || hasInk(r.info, g))) return { ...base, info: r.info, code: g, adv: g.width * len(mat[0], mat[1]) }
    }
    const d = r.g ? describe(r.g.font) : { family: "sans" }
    const bold = style.bold ?? d.bold, italic = style.italic ?? d.italic
    for (const family of isDevanagari(s) ? ["nepali"] : [style.family ?? d.family, "sans", "nepali"]) {
      const b = await need(fontFile(family, bold, italic)), glyphs = shape(b, s)
      if (glyphs.every(g => g.gid > 0)) {
        const w = glyphs.reduce((t, g) => t + g.adv, 0)
        return { ...base, bundled: b, glyphs, adv: w * len(mat[0], mat[1]) }
      }
    }
    throw new EditError("letter", `None of the available fonts can write “${s}”. The original text was kept.`)
  }

  async items(text, like, style) {
    const out = []
    for (const part of text.match(/[\u0900-\u097f\u200c\u200d]+|[^\u0900-\u097f\u200c\u200d]/gu) ?? []) out.push(await this.item(part, like, style))
    return out
  }

  bind(l, fonts) {
    for (const r of l.recs) {
      if (r.info !== undefined) continue
      r.info = null
      if (!r.g) continue
      const look = g => {
        const name = g.font.getName(), k = g.gid + ":" + g.text, same = fonts.filter(f => f.name === name)
        const info = same.find(f => f.byGlyph.has(k)) ?? same[0] ?? null
        return { info, code: info?.byGlyph.get(k) ?? null, g }
      }
      Object.assign(r, { info: look(r.g).info, code: look(r.g).code })
      if (r.parts) r.shapes = r.parts.map(look)
    }
  }

  // An existing character as a layout item, keeping its exact glyph and spacing.
  async keep(r, l, style) {
    if (!r.g) return { s: r.s, gap: true, m: [r.size, 0, 0, -r.size], adv: r.adv * (style?.size ?? r.size) / r.size, color: r.color, alpha: 1, visible: true, size: r.size, rec: r, line: l }
    if (r.g.visible && style || r.g.visible && !(r.shapes ?? [r]).every(x => x.code)) {
      const [it, ...more] = await this.items(r.s, r, style ?? {})
      it.more = more
      return it
    }
    return { s: r.s, info: r.info, code: r.code, m: r.g.m.slice(0, 4), adv: r.adv, color: r.color, alpha: r.g.alpha, visible: r.g.visible, size: r.size, rec: r, line: l, shapes: r.shapes }
  }

  async edit({ page: i, line: id, text, style }) {
    const model = this.model(i), l = model.lines[id]
    if (!l) throw new EditError("gone", "That line is no longer there.")
    if (l.fixed && text) throw new EditError("direction", "Vertical and right-to-left text can be moved or deleted, but not rewritten yet.")
    const page = this.doc.loadPage(i)
    text = text.replace(/\s*\n\s*/g, " ").trimEnd().normalize("NFC")
    const fonts = this.pageFonts(page)
    this.bind(l, fonts)
    const { recs } = l, chars = recs.map(r => r.s)

    // Leave the unchanged start and end of the line alone.
    let p = 0, used = 0
    while (p < recs.length && text.startsWith(chars[p], used)) used += chars[p++].length
    let q = 0, tail = 0
    while (q < recs.length - p && text.length - tail - chars[recs.length - 1 - q].length >= used
      && text.endsWith(chars[recs.length - 1 - q], text.length - tail)) tail += chars[recs.length - 1 - q++].length
    if (p === recs.length && used === text.length && !style) return
    // Whole words where letters depend on their neighbours, or where they are pixels.
    if (l.scan && style) p = q = used = tail = 0
    else {
      const joined = c => l.scan ? c !== " " : isDevanagari(c)
      while (p > 0 && joined(chars[p - 1])) used -= chars[--p].length
      while (q > 0 && joined(chars[recs.length - q])) tail -= chars[recs.length - q--].length
    }
    const scanned = l.scan && await this.scanStyle(page, l)
    const like = recs[p < recs.length - q ? p : Math.max(0, p - 1)].g ? recs[p < recs.length - q ? p : Math.max(0, p - 1)] : recs.find(r => r.g)
    let fresh
    if (scanned) {
      const k = scanned.size, w = k * Math.min(1.25, Math.max(0.8, scanned.stretch)), [ux, uy] = l.u
      const ink = { g: { ...like.g, m: [w * ux, w * uy, k * uy, -k * ux, 0, 0], alpha: 1 }, info: null, size: k, color: scanned.color }
      fresh = await this.items(text.slice(used, text.length - tail), ink, { family: scanned.family, bold: scanned.bold, italic: scanned.italic, ...style, size: style?.size })
      fresh.forEach(f => { f.drop = scanned.shift })
    } else fresh = await this.items(text.slice(used, text.length - tail), like, style)
    if (!l.scan) this.space(fresh, l)

    const kept = async (from, to) => (await Promise.all(recs.slice(from, to).map(r => this.keep(r, l, style)))).flatMap(x => x.more ? [x, ...x.more] : [x])
    const head = await kept(0, p), rest = await kept(recs.length - q, recs.length)
    // The whole line is written again, so it stays one line; on a scan the ink before the change is left alone.
    const from = l.scan && !style ? p : 0
    const items = [...head, ...fresh, ...rest]
    const plan = await this.layout(model, l, items, from, fonts)
    await this.write(page, model, plan.rows, plan.rows.map(r => r.line).filter(Boolean))
    return plan.note
  }

  // New letters follow the line's own letter spacing and word gaps.
  space(items, l) {
    const gaps = [], words = []
    l.recs.forEach((r, n) => {
      if (n === l.recs.length - 1 || !r.g) { if (!r.g) words.push(r.adv); return }
      if (r.s === " ") return void words.push(r.adv)
      if (r.code && l.recs[n + 1].g && l.recs[n + 1].s !== " ") gaps.push(r.adv - r.code.width * len(r.g.m[0], r.g.m[1]))
    })
    const mid = a => a.sort((x, y) => x - y)[a.length >> 1]
    const track = gaps.length > 3 ? mid(gaps) : 0, word = words.length ? mid(words) : 0
    for (const it of items) {
      if (it.s === " ") { if (word > 0) it.adv = word } else if (Math.abs(track) > it.size * 0.01) it.adv += track
    }
  }

  // Place items on the line; long paragraph lines spill into the next ones.
  async layout(model, l, items, from, fonts) {
    const [ux, uy] = l.u
    const across = (o, k) => (k.o[0] - o.o[0]) * ux + (k.o[1] - o.o[1]) * uy
    const below = (o, k) => -(k.o[0] - o.o[0]) * uy + (k.o[1] - o.o[1]) * ux
    const straight = k => !k.fixed && Math.abs(k.u[0] - ux) < 0.01 && Math.abs(k.u[1] - uy) < 0.01
    const block = model.lines.filter(k => k.block === l.block && straight(k))
    const size = l.recs[0].size
    const width = its => its.reduce((t, x) => t + x.adv, 0) - (its.at(-1)?.s === " " ? its.at(-1).adv : 0)
    const right = k => across(l, k) + k.width
    const column = Math.max(...block.map(right))
    const next = k => block.filter(n => { const d = below(k, n); return d > size * 0.5 && d < size * 2.2 && across(k, n) < size && across(k, n) > -size * 4 })
      .sort((a, b) => below(k, a) - below(k, b))[0]
    const inParagraph = k => next(k) && right(k) > column - size * 6 && right(k) - across(l, next(k)) > size * 12

    // Free room to the right: up to the next thing on this line, or the page edge.
    const [bx0, by0, bx1, by1] = model.bounds
    const edge = Math.abs(uy) > 0.5 ? (uy > 0 ? by1 - l.o[1] : l.o[1] - by0) : (ux > 0 ? bx1 - l.o[0] : l.o[0] - bx0)
    const room = (k, y = 0) => {
      const base = { o: k.o }
      const others = model.lines.filter(n => n !== k && straight(n) && Math.abs(below(base, n) - y) < size * 0.6 && across(base, n) > (y ? -1e9 : k.width - size * 0.5))
      if (y && others.some(n => across(base, n) < size * 40 && across(base, n) + n.width > 0)) return 0
      return Math.min(edge - across(l, k) - Math.min(size * 1.5, 18), ...others.map(n => across(base, n) - size * 0.4))
    }

    const rows = []
    let note
    const w = width(items), grew = w > l.width + 0.5
    const many = block.length > 1 && inParagraph(l)
    // Single centred lines (titles) stay centred.
    const mid = (bx0 + bx1) / 2 - l.o[0]
    const centred = !l.scan && ux > 0.99 && !many && l.o[0] - bx0 > (bx1 - bx0) * 0.12 && Math.abs(l.width / 2 - mid) < 2
    if (centred && Math.abs(w - l.width) > 0.5) {
      const start = Math.max(-(l.o[0] - bx0) + 18, mid - w / 2)
      rows.push({ line: l, items, ink: 0, start })
    } else rows.push({ line: l, items, ink: from, start: 0 })

    if (many && grew && w > column + 0.5) {
      let k = l, row = rows[0], guard = 0
      while (guard++ < 200) {
        const limit = column - across(l, k)
        let pen = 0, cut = -1
        for (let n = 0; n < row.items.length; n++) {
          if (row.items[n].s === " " && pen <= limit + 0.5) cut = n
          pen += row.items[n].adv
        }
        if (width(row.items) <= limit + 0.5 || cut < 1) break
        const spill = row.items.slice(cut + 1)
        row.space = row.items[cut]
        row.items = row.items.slice(0, cut)
        row.ink = Math.min(row.ink, row.items.length)
        const n = inParagraph(k) || next(k) && right(k) > column - size * 6 ? next(k) : null
        if (n) {
          this.bind(n, fonts)
          const old = await Promise.all(n.recs.map(r => this.keep(r, n)))
          row = { line: n, items: [...spill, { ...row.space, rec: null, adv: row.space.adv }, ...old.flatMap(x => x.more ? [x, ...x.more] : [x])], ink: 0, start: 0 }
          rows.push(row)
          k = n
        } else {
          const prev = block.filter(b => below(b, k) > size * 0.5).sort((a, b) => below(a, k) - below(b, k))[0]
          const lead = prev ? Math.min(below(prev, k), size * 2) : size * 1.2
          if (room(k, lead) > width(spill)) {
            rows.push({ line: null, origin: [k.o[0] - uy * lead, k.o[1] + ux * lead], items: spill, ink: 0, start: 0 })
            note = "The paragraph needed one more line."
          } else {
            row.items = [...row.items, row.space, ...spill]
            row.fit = limit
          }
          break
        }
      }
    }
    // Justified lines stay flush with the column.
    if (many && !l.scan && block.filter(k => Math.abs(right(k) - column) < 1).length > block.length * 0.6)
      for (const row of rows) {
        if (!row.line || Math.abs(right(row.line) - column) > 1 || row.fit) continue
        const target = column - across(l, row.line), spaces = row.items.filter(x => x.s === " ").length, slack = target - width(row.items)
        if (!spaces || Math.abs(slack) < 0.3 || slack > target * 0.12 || slack < 0) continue
        row.items = row.items.map(x => x.s === " " ? { ...x, adv: x.adv + slack / spaces } : x)
        row.ink = 0
      }
    if (rows.length === 1 && grew) {
      const r = rows[0], free = Math.max(room(l), l.width) - r.start
      if (width(r.items) > free) r.fit = free
    }
    for (const r of rows) if (r.fit && width(r.items) > r.fit) {
      const k = Math.max(0.55, r.fit / width(r.items))
      r.items = r.items.map(x => ({ ...x, m: [x.m[0] * k, x.m[1] * k, x.m[2], x.m[3]], adv: x.adv * k, squeeze: k }))
      r.ink = 0
      note = "The text was narrowed to fit the space."
    }
    return { rows, note }
  }
  // ---- writing ----

  async write(page, model, rows, erase) {
    // Lift scanned words before anything is wiped.
    for (const row of rows) {
      const base = row.origin ?? row.line.o, u = (row.line ?? rows[0].line).u
      let pen = row.start
      row.placed = row.items.map(it => {
        const drop = it.drop ?? 0
        const pos = { it, x: base[0] + u[0] * pen - u[1] * drop, y: base[1] + u[1] * pen + u[0] * drop, pen }
        pen += it.adv
        return pos
      })
      row.crops = []
      let run = null
      row.placed.slice(row.ink).forEach(pl => {
        const { it } = pl
        if (it.visible || !it.rec) { if (it.s !== " ") run = null; return }
        const r = it.rec
        if (run && run.line === it.line) { run.u1 = Math.max(run.u1, r.end) }
        else row.crops.push(run = { line: it.line, u0: r.pos, u1: r.end, x: pl.x, y: pl.y, size: r.size, squeeze: it.squeeze ?? 1 })
      })
      for (const c of row.crops) {
        const f = this.frame(c.line), pad = c.size * 0.12
        c.shot = grab(page, f, [cut(page, f, c.u0 - pad, c.size), -c.size * 0.95, cut(page, f, c.u1 + pad, c.size), c.size * 0.32])
      }
    }
    // Take the old glyphs out.
    for (const row of rows) if (row.line && erase.includes(row.line)) {
      row.stencil = row.line.recs.some(r => r.g?.clip)
      // An empty stencil would let the whole picture behind it through; a blank letter keeps it closed.
      if (row.stencil && !row.placed.length) row.placed = [{ it: await this.item(" ", row.line.recs[0], { family: "sans" }), x: row.line.o[0], y: row.line.o[1], pen: 0 }]
      this.erase(model.page, row.line, row.stencil && ((res, ctm) => {
        const body = []
        this.text(res, row.placed, M.invert(ctm), body, true)
        return body.join("\n")
      }), row.stencil)
    }
    this.finish()
    page = this.doc.loadPage(model.page)
    const inv = M.invert(page.getTransform())
    let out = []
    const erased = new Set(rows.filter(r => r.line).flatMap(r => r.line.recs))
    if (erased.size) await this.restore(model, erased, inv, out)
    const patch = (shot, frame, dx = 0, sx = 1, alpha) => {
      const [u0, v0, u1, v1] = shot.rect
      const m = M.concat(M.concat([(u1 - u0) * sx, 0, 0, -(v1 - v0), u0 * sx + dx, v1], frame), inv)
      const name = this.resource(this.resources(page), "XObject", this.image(shot, alpha))
      const blend = alpha === null ? `/${this.resource(this.resources(page), "ExtGState", this.doc.addObject({ BM: this.doc.newName("Multiply") }))} gs ` : ""
      out.push(`q ${blend}${m.map(num).join(" ")} cm /${name} Do Q`)
    }
    for (const row of rows) {
      const l = row.line
      if (!l?.scan || !erase.includes(l)) continue
      const old = l.recs.slice(row.ink).filter(r => r.g && !r.g.visible)
      if (!old.length) continue
      const size = old[0].size, pad = size * 0.12
      const f = this.frame(l), end = Math.max(...old.map(r => r.end))
      const shot = grab(page, f, [cut(page, f, old[0].pos - pad, size), -size * 0.95, cut(page, f, end + pad, size), size * 0.32])
      wipe(shot, size)
      patch(shot, f)
      // Neighbouring lines overlap a little, so the next one must see this one already gone.
      this.append(page, out.join("\n"))
      out = []
      page = this.doc.loadPage(model.page)
    }
    for (const row of rows) for (const c of row.crops) {
      const f = this.frame(c.line)
      patch(c.shot, [f[0], f[1], f[2], f[3], c.x, c.y], -c.u0 * c.squeeze, c.squeeze, cutout(c.shot, c.size))
    }
    for (const row of rows) if (!row.stencil) this.text(page, row.placed, inv, out)
    this.append(page, out.join("\n"))
  }

  image({ pix, w, h }, alpha) {
    const p = pix.getPixels(), s = pix.getStride(), rgb = new Uint8Array(w * h * 3)
    for (let y = 0; y < h; y++) rgb.set(p.subarray(y * s, y * s + w * 3), y * w * 3)
    const name = n => this.doc.newName(n)
    const make = (data, space, more) => this.doc.addStream(data, { Type: name("XObject"), Subtype: name("Image"), Width: w, Height: h, BitsPerComponent: 8, ColorSpace: name(space), ...more })
    return make(rgb, "DeviceRGB", alpha && { SMask: make(alpha, "DeviceGray") })
  }

  // Text operators for placed items. Neighbours in one style share a TJ so other programs see whole words.
  text(res, placed, inv, out, inside) {
    if (res.getObject) res = this.resources(res)
    let open = null
    const close = () => { if (open) { out.push(`[${open.tj.join("")}] TJ${inside ? "" : " ET Q"}`); open = null } }
    for (const { it, x, y, pen } of placed) {
      if (it.gap || !it.code && !it.bundled) continue
      if (it.shapes || it.glyphs && isDevanagari(it.s)) {
        close()
        const k = it.squeeze ?? 1
        const show = (m, font, code) => out.push(`/${this.resource(res, "Font", font)} 1 Tf ${M.concat(m, inv).map(num).join(" ")} Tm <${code}> Tj`)
        out.push(`${inside ? "" : `q ${this.paint(res, it)} BT`}${it.visible ? "" : " 3 Tr"}`)
        if (it.shapes) {
          const o = it.rec.g.m
          for (const { g, info, code } of it.shapes) {
            const dx = g.m[4] - o[4], dy = g.m[5] - o[5]
            show([g.m[0] * k, g.m[1] * k, g.m[2], g.m[3], x + dx * k, y + dy], info.obj, code.code)
          }
        } else {
          let p = 0
          const group = this.group(it.bundled)
          for (const g of it.glyphs) {
            // A mark drawn back under its letter still ends where the letter ends, or programs see a space after it.
            const adv = Math.max(0, g.adv - g.x), id = g.gid + ":" + g.text + ":" + adv
            if (!group.codes.has(id)) { group.codes.set(id, group.glyphs.length + 1); group.glyphs.push({ ...g, adv }) }
            show(M.concat([1, 0, 0, 1, p + g.x, g.y], at(it.m, x, y)), group.ref, group.codes.get(id).toString(16).padStart(4, "0"))
            p += g.adv
          }
        }
        if (!inside) out.push("ET Q")
        continue
      }
      const ref = it.bundled ? this.bundledRef(it.bundled) : it.info.obj
      const code = it.bundled ? it.glyphs[0].gid.toString(16).padStart(4, "0") : it.code.code
      const natural = it.bundled ? it.glyphs[0].adv : it.code.adv
      const k = len(it.m[0], it.m[1])
      const same = [it.bundled?.file ?? it.info, it.visible, it.alpha, ...it.color, ...it.m.map(v => v.toFixed(3)), (it.drop ?? 0).toFixed(3)]
      if (open && same.every((v, n) => v === open.same[n])) {
        const off = (open.pen - pen) / k * 1000
        if (Math.abs(off) > 0.5) open.tj.push(num(off))
      } else {
        close()
        const f = this.resource(res, "Font", ref)
        out.push(`${inside ? "" : `q ${this.paint(res, it)} BT`} /${f} 1 Tf${it.visible ? "" : " 3 Tr"} ${M.concat(at(it.m, x, y), inv).map(num).join(" ")} Tm`)
        open = { same, tj: [] }
      }
      open.tj.push(`<${code}>`)
      open.pen = pen + natural * k
    }
    close()
  }
  paint(res, it) {
    const gs = it.alpha < 0.999 ? `/${this.resource(res, "ExtGState", this.doc.addObject({ ca: it.alpha }))} gs ` : ""
    return gs + it.color.map(num).join(" ") + " rg"
  }
  bundledRef(b) {
    // Built in a document of its own and copied over: MuPDF's addFont remembers fonts that undo has removed.
    b.ref ??= new mupdf.PDFDocument().addFont(b.font)
    if (!this.added.has(b.file)) this.added.set(b.file, this.doc.graftObject(b.ref))
    return this.added.get(b.file)
  }
  // Fonts for letter groups are filled in once their letters are known, and always before anything is drawn with them.
  group(b) {
    if (!this.groups.has(b)) this.groups.set(b, { ref: this.doc.addObject(this.doc.newDictionary()), codes: new Map(), glyphs: [] })
    return this.groups.get(b)
  }
  finish() {
    for (const [b, { ref, glyphs }] of this.groups) groupFont(this.doc, this.bundledRef(b), glyphs).forEach((v, k) => ref.put(k, v))
    this.groups.clear()
  }
  resources(page) {
    const obj = page.getObject()
    if (!obj.getInheritable("Resources").isDictionary()) obj.put("Resources", this.doc.newDictionary())
    return obj.getInheritable("Resources")
  }
  resource(res, kind, ref) {
    let dict = res.get(kind)
    if (!dict.isDictionary()) { res.put(kind, this.doc.newDictionary()); dict = res.get(kind) }
    const id = ref.isIndirect() ? ref.asIndirect() : ref.toString()
    let name
    dict.forEach((v, k) => { if ((v.isIndirect() ? v.asIndirect() : v.toString()) === id) name = k })
    if (name && /^[\w.+-]+$/.test(name)) return name
    name = `Ed${typeof id === "number" ? id : Math.abs([...id].reduce((h, c) => h * 31 + c.charCodeAt(0) | 0, 7))}`
    dict.put(name, ref)
    return name
  }
  // The old content is wrapped so that whatever state it leaves behind cannot shift new text.
  append(page, body) {
    this.finish()
    if (!body) return
    const obj = page.getObject(), old = obj.get("Contents"), list = this.doc.newArray()
    list.push(this.doc.addStream("q\n", {}))
    if (old.isArray()) old.forEach(c => list.push(c))
    else if (!old.isNull()) list.push(old)
    list.push(this.doc.addStream("\nQ\n" + body + "\n", {}))
    obj.put("Contents", list)
  }

  // Remove glyphs for real. The fallback's thin band through the middle of each letter keeps close neighbours safe.
  erase(i, l, insert, stencil) {
    const [ux, uy] = l.u, recs = l.recs.filter(r => r.g)
    const band = tight => r => {
      const w = Math.max(0.2, (r.quad[2] - r.quad[0]) * ux + (r.quad[3] - r.quad[1]) * uy), side = Math.min(w * 0.2, 1)
      const [ox, oy] = tight ? r.o : [(r.quad[0] + r.quad[4]) / 2, (r.quad[1] + r.quad[5]) / 2]
      const up = tight ? r.size * 0.3 : 0.05, dn = tight ? r.size * 0.15 : 0.05
      const p = (t, v) => [ox + ux * t + uy * v, oy + uy * t - ux * v]
      return [...p(side, up), ...p(w - side, up), ...p(side, dn * -1), ...p(w - side, dn * -1)]
    }
    const redact = quads => {
      const page = this.doc.loadPage(i)
      // Marks somebody else left for redaction must not be applied by this edit.
      const held = page.getAnnotations().filter(a => a.getType() === "Redact").map(a => a.getObject())
      held.forEach(o => o.put("Subtype", this.doc.newName("Square")))
      page.createAnnotation("Redact").setQuadPoints(quads)
      const before = page.getObject().getInheritable("Resources"), entries = []
      const each = (res, fn) => { if (res.isDictionary()) res.forEach((d, kind) => { if (d.isDictionary()) d.forEach((v, k) => fn(kind, k, v)) }) }
      each(before, (kind, k, v) => entries.push([kind, k, v]))
      page.applyRedactions(false, 0, 0, 0)
      // MuPDF drops resources it thinks are unused, but reused page parts can still rely on them.
      const after = page.getObject().get("Resources")
      for (const [kind, k, v] of entries) {
        if (!after.get(kind).isDictionary()) after.put(kind, this.doc.newDictionary())
        if (after.get(kind).get(k).isNull()) after.get(kind).put(k, v)
      }
      held.forEach(o => o.put("Subtype", this.doc.newName("Redact")))
    }
    if (!recs.length) return
    const drawn = [], spots = new Set(recs.flatMap(r => r.all ?? [r.g]).map(spot))
    const target = this.doc.loadPage(i)
    this.glyphs(target, g => drawn.push(g))
    try {
      return strip(this.doc, target, drawn, new Set(drawn.flatMap((g, n) => spots.has(spot(g)) ? [n] : [])), f => this.fontInfo(f), insert || null)
    } catch (e) {
      if (stencil) throw new EditError("stuck", "This text is a stencil for a picture or gradient in a way that cannot be changed safely, so it was left as it was.")
      globalThis.onFallback?.(e) // unusual content: use MuPDF's own remover below; the corpus runner counts these
    }
    const left = () => { const now = this.present(i); return recs.filter(r => now.has(spot(r.g))) }
    redact(recs.map(band(true)))
    // Some fonts declare a box that is nowhere near their letters, and MuPDF goes by that box.
    const missed = left()
    if (missed.length) {
      redact(missed.map(band(false)))
      if (left().length) throw new EditError("stuck", "This text is drawn in a way that cannot be removed, so it was left as it was.")
    }
  }
  present(i) {
    const now = new Set()
    this.glyphs(this.doc.loadPage(i), g => now.add(spot(g)))
    return now
  }
  // Letters of other lines that went out with the erased ones (slanted or oversized boxes) are put back.
  async restore(model, erased, inv, out) {
    const now = this.present(model.page), page = this.doc.loadPage(model.page)
    for (const l of model.lines) {
      const lost = l.recs.filter(r => r.g && !erased.has(r) && !now.has(spot(r.g)))
      if (!lost.length) continue
      this.bind(l, this.pageFonts(page))
      if (lost.some(r => !r.code)) throw new EditError("stuck", "This text overlaps other text and cannot be changed safely, so it was left as it was.")
      for (const r of lost) this.text(page, [{ it: await this.keep(r, l), x: r.g.m[4], y: r.g.m[5], pen: 0 }], inv, out)
    }
  }

  async move({ page: i, line: id, dx, dy }) {
    const model = this.model(i), l = model.lines[id], page = this.doc.loadPage(i)
    if (!l) throw new EditError("gone", "That line is no longer there.")
    this.bind(l, this.pageFonts(page))
    const items = []
    for (const r of l.recs) { const it = await this.keep(r, l); items.push(it, ...(it.more ?? [])) }
    await this.write(page, model, [{ line: l, origin: [l.o[0] + dx, l.o[1] + dy], items, ink: 0, start: 0 }], [l])
  }

  async add({ page: i, x, y, text, style }) {
    const page = this.doc.loadPage(i), { size } = style, rows = []
    const like = { size, color: style.color, info: null, g: null }
    let n = 0
    for (const part of text.normalize("NFC").replace(/\s+$/, "").split("\n"))
      rows.push({ line: null, origin: [x, y + size * 1.2 * n++], items: await this.items(part, like, { ...style, size: undefined }), ink: 0, start: 0 })
    const inv = M.invert(page.getTransform()), out = []
    for (const r of rows) {
      let pen = 0
      this.text(page, r.items.map(it => { const pl = { it, x: x + pen, y: r.origin[1], pen }; pen += it.adv; return pl }), inv, out)
    }
    this.append(page, out.join("\n"))
  }

  // A picture of the page for text recognition, and its scale.
  picture(i) {
    const scale = 3000 / Math.max(...this.size(i))
    return { ...this.render(i, scale), scale }
  }
  // Recognition result -> operation. Text the page already has is skipped.
  ocrOp(i, found, scale) {
    const { bounds: [bx, by], lines } = this.model(i)
    const known = lines.map(l => l.box)
    const hit = (x, y) => known.some(b => x > b[0] && x < b[2] && y > b[1] && y < b[3])
    return { type: "ocr", page: i, lines: found.map(l => ({
      o: [l.x / scale + bx, l.y / scale + by], angle: l.angle, size: l.size / scale,
      words: l.words.map(w => ({ text: w.text, x0: w.x0 / scale, x1: w.x1 / scale })),
    })).filter(l => {
      const c = Math.cos(l.angle), s = Math.sin(l.angle), v = l.size * 0.3
      const over = l.words.filter(w => { const u = (w.x0 + w.x1) / 2; return hit(l.o[0] + c * u + s * v, l.o[1] + s * u - c * v) })
      return over.length <= l.words.length / 2
    }) }
  }

  // Recognised text goes in as invisible text over the scan: searchable, and editable like any other line.
  async ocr({ page: i, lines }) {
    const page = this.doc.loadPage(i), inv = M.invert(page.getTransform()), out = []
    for (let l of lines) {
      // Ink height misleads when lines nearly touch; the width of the words is a steadier guide to the size.
      const drawn = l.words.reduce((t, w) => t + w.x1 - w.x0, 0)
      let natural = 0
      for (const w of l.words) for (const g of shape(await need(fontFile(isDevanagari(w.text) ? "nepali" : "sans")), w.text)) natural += g.adv
      const bySize = drawn / (natural || 1)
      if (l.words.map(w => w.text).join("").length > 3 && (l.size > bySize * 1.25 || l.size < bySize * 0.75)) l = { ...l, size: bySize }
      // Words need a visible gap between them, or they read back as one.
      l = { ...l, words: l.words.map(w => ({ ...w })) }
      l.words.forEach((w, n) => {
        const next = l.words[n + 1], short = next && l.size * 0.2 - (next.x0 - w.x1)
        if (short > 0) { w.x1 = Math.max(w.x0 + 0.1, w.x1 - short / 2); next.x0 = Math.min(next.x1 - 0.1, next.x0 + short / 2) }
      })
      const [ux, uy] = [Math.cos(l.angle), Math.sin(l.angle)]
      for (let n = 0; n < l.words.length; n++) {
        const w = l.words[n], after = l.words[n + 1]
        const like = { size: l.size, color: [0, 0, 0], info: null, g: null }
        let items
        try { items = await this.items(w.text, like, { family: isDevanagari(w.text) ? "nepali" : "sans", bold: false, italic: false }) } catch (e) { continue }
        const natural = items.reduce((t, x) => t + x.adv, 0), k = (w.x1 - w.x0) / natural
        let pen = w.x0
        const placed = items.map(it => {
          const m = [l.size * k * ux, l.size * k * uy, l.size * uy, -l.size * ux]
          const pl = { it: { ...it, m, adv: it.adv * k, visible: false }, x: l.o[0] + ux * pen, y: l.o[1] + uy * pen, pen }
          pen += it.adv * k
          return pl
        })
        if (after) {
          const [sp] = await this.items(" ", like, { family: "sans", bold: false, italic: false }), s = (after.x0 - w.x1) / sp.adv
          if (s > 0) placed.push({ it: { ...sp, m: [l.size * s * ux, l.size * s * uy, l.size * uy, -l.size * ux], visible: false }, x: l.o[0] + ux * w.x1, y: l.o[1] + uy * w.x1, pen: w.x1 })
        }
        this.text(page, placed, inv, out)
      }
    }
    this.append(page, out.join("\n"))
  }

  // ---- form fields ----

  fields(i) {
    return this.look(() => this.doc.loadPage(i).getWidgets().map((w, id) => ({
      id, box: w.getBounds(), kind: w.getFieldType(), value: w.getValue(), readOnly: w.isReadOnly(),
      options: w.isChoice() ? w.getOptions() : undefined,
    })).filter(f => !f.readOnly && ["text", "checkbox", "radiobutton", "combobox", "listbox"].includes(f.kind)))
  }
  field({ page: i, id, value }) {
    const page = this.doc.loadPage(i), w = page.getWidgets()[id]
    if (w.isCheckbox() || w.isRadioButton()) w.toggle()
    else if (w.isChoice()) w.setChoiceValue(value)
    else w.setTextValue(value)
    page.update()
  }
}
export { FAMILIES }
