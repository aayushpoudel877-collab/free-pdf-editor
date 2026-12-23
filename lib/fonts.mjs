// Fonts: what a document's own fonts can write, and bundled free fonts for everything else.
import * as mupdf from "../vendor/mupdf/mupdf.js"
import * as hb from "../vendor/harfbuzz/index.mjs"

export const FAMILIES = {
  sans: "LiberationSans", serif: "LiberationSerif", mono: "LiberationMono",
  calibri: "Carlito", cambria: "Caladea", nepali: "NotoSansDevanagari",
}
export const isDevanagari = s => /[\u0900-\u097f\u200c\u200d]/.test(s)

export function fontFile(family, bold, italic) {
  const style = (bold ? "Bold" : "") + (italic && family !== "nepali" ? "Italic" : "") || "Regular"
  return `${FAMILIES[family]}-${style}`
}

export function describe(font) {
  const n = font.getName().replace(/^[A-Z]{6}\+/, "")
  // The font's own serif flag is often wrong, so it only decides for fonts without a real name.
  const family = /calibri|carlito/i.test(n) ? "calibri"
    : /cambria|caladea/i.test(n) ? "cambria"
    : font.isMono() || /cour|mono|consol|typewriter|cmtt/i.test(n) ? "mono"
    : /sans|arial|helvet|gothic|grotesk|univers|frutiger|avenir|futura|myriad/i.test(n) ? "sans"
    : /times|serif|roman|nimbusrom|garamond|georgia|palat|pagella|bookman|antiqua|minion|baskerville|bodoni|caslon|didot|century|playfair|merriweather|lora|charter|utopia|termes|libertin|crimson|slab|^cm[bcrst]|^sfr/i.test(n) ? "serif"
    : /^(F|T|C)?\d|type3/i.test(n) && font.isSerif() ? "serif" : "sans"
  return {
    name: n, family,
    bold: font.isBold() || /bold|black|heavy|demi|[-,]bd|^cmbx/i.test(n),
    italic: font.isItalic() || /ital|obli|^cmti/i.test(n),
  }
}

// Bundled fonts are loaded once and shared by every open document.
const bundled = new Map()
let load
export const setLoader = fn => { load = fn }
export async function need(file) {
  if (!bundled.has(file)) {
    const data = await load(`fonts/${file}.ttf`)
    if (!bundled.has(file)) bundled.set(file, { file, data, font: new mupdf.Font(file, data), advances: new Map() })
  }
  return bundled.get(file)
}
export const get = file => bundled.get(file)

// Marks a shape whose letters are already spoken for by the shape before it (Nepali letter groups).
export const SILENT = "\u2060"

// -> [{gid, x, y, adv}] in em units. Devanagari needs real shaping; other text maps one to one.
export function shape(b, text) {
  if (!isDevanagari(text)) {
    return [...text].map(c => {
      const gid = b.font.encodeCharacter(c.codePointAt(0))
      return { c, gid, x: 0, y: 0, adv: b.font.advanceGlyph(gid) }
    })
  }
  if (!b.hb) {
    const face = new hb.Face(new hb.Blob(b.data.slice().buffer))
    b.hb = new hb.Font(face)
    b.upem = face.upem
  }
  const buf = new hb.Buffer()
  buf.addText(text)
  buf.guessSegmentProperties()
  hb.shape(b.hb, buf)
  const pos = buf.getGlyphPositions()
  const infos = buf.getGlyphInfos(), starts = [...new Set(infos.map(g => g.cluster))].sort((a, b) => a - b)
  // `text` is what a letter group stands for; its first glyph carries all of it.
  return infos.map((g, i) => ({
    text: i && infos[i - 1].cluster === g.cluster ? SILENT : text.slice(g.cluster, starts[starts.indexOf(g.cluster) + 1]),
    gid: g.codepoint, x: pos[i].xOffset / b.upem, y: pos[i].yOffset / b.upem, adv: pos[i].xAdvance / b.upem,
  }))
}

const hex = (n, bytes) => n.toString(16).padStart(bytes * 2, "0")

function toUnicodeCodes(fontObj) {
  const tu = fontObj.get("ToUnicode")
  const codes = new Map()
  if (!tu.isStream()) return codes
  const src = tu.readStream().asString()
  for (const [, body] of src.matchAll(/beginbfchar([\s\S]*?)endbfchar/g))
    for (const [, a] of body.matchAll(/<([0-9a-f]+)>\s*<[^>]*>/gi)) codes.set(a.toLowerCase(), 1)
  for (const [, body] of src.matchAll(/beginbfrange([\s\S]*?)endbfrange/g))
    for (const [, a, z] of body.matchAll(/<([0-9a-f]+)>\s*<([0-9a-f]+)>\s*(?:<[^>]*>|\[[^\]]*\])/gi)) {
      const from = parseInt(a, 16), to = Math.min(parseInt(z, 16), from + 65535)
      for (let c = from; c <= to; c++) codes.set(hex(c, a.length / 2), 1)
    }
  return codes
}

// Learn what a document font can write by drawing its codes on a scratch page and reading back
// the glyph, character and width MuPDF gives each one. No encoding tables to parse.
export function probe(fontObj) {
  const composite = fontObj.get("Subtype").asName() === "Type0"
  let codes = []
  if (composite) {
    codes = [...toUnicodeCodes(fontObj).keys()]
    // shortcut: without ToUnicode only the first 4096 two-byte codes are tried; raise it if CJK fonts need more
    if (!codes.length) codes = Array.from({ length: 4096 }, (_, i) => hex(i, 2))
  } else codes = Array.from({ length: 256 }, (_, i) => hex(i, 1))

  const doc = new mupdf.PDFDocument()
  const res = doc.newDictionary(), fonts = doc.newDictionary()
  fonts.put("F", doc.graftObject(fontObj))
  res.put("Font", fonts)
  // Each code is drawn twice on its own row, so the gap between the two is its width.
  const body = "BT /F 1 Tf\n" + codes.map((c, i) => `1 0 0 1 0 ${i} Tm <${c}${c}> Tj`).join("\n") + "\nET"
  doc.insertPage(-1, doc.addPage([0, 0, 100, 100], 0, res, body))
  const page = doc.loadPage(0)
  const inv = mupdf.Matrix.invert(page.getTransform())
  const rows = []
  let font = null, last = null
  const read = (text, ctm) => text.walk({
    showGlyph(f, trm, gid, u) {
      // One code can stand for several characters (a ligature); the extras arrive with no glyph.
      if (gid < 0) { if (last) last.text += String.fromCodePoint(u); return }
      const m = mupdf.Matrix.concat(mupdf.Matrix.concat(trm, ctm), inv)
      const i = Math.round(m[5])
      last = { gid, u, x: m[4], text: String.fromCodePoint(Math.max(0, u)) }
      ;(rows[i] ??= []).push(last)
      font ??= f
    },
  })
  const dev = new mupdf.Device({ fillText: read, strokeText: read, ignoreText: read, clipText: read })
  page.run(dev, mupdf.Matrix.identity)
  dev.close()
  const byChar = new Map(), byGlyph = new Map(), byCode = new Map()
  codes.forEach((code, i) => {
    const r = rows[i]
    if (!r || r.length < 2) return
    const g = { code, gid: r[0].gid, u: r[0].u, adv: r[1].x - r[0].x, text: r[0].text }
    // Some files declare no widths (every letter counts as 1 em). The font program knows better.
    const real = g.gid > 0 ? font.advanceGlyph(g.gid) : 0
    g.width = real > 0.05 && real < 3 && Math.abs(real - g.adv) > 0.05 ? real : g.adv
    byCode.set(code.replace(/../g, x => String.fromCharCode(parseInt(x, 16))), g)
    if (!byGlyph.has(g.gid + ":" + g.text)) byGlyph.set(g.gid + ":" + g.text, g)
    if (g.text === String.fromCodePoint(Math.max(0, g.u)) && g.gid > 0 && g.u > 0 && g.u !== 0xfffd && !byChar.has(g.u)) byChar.set(g.u, g)
  })
  return { obj: fontObj, font, name: font?.getName(), byChar, byGlyph, byCode, step: (codes[0]?.length ?? 4) / 2, ink: new Map() }
}

// Subset fonts often keep a code and width for letters whose outline was removed.
export function hasInk(info, g) {
  if (!info.ink.has(g.gid)) {
    const pix = new mupdf.Pixmap(mupdf.ColorSpace.DeviceGray, [0, 0, 60, 60], false)
    pix.clear(255)
    const dev = new mupdf.DrawDevice(mupdf.Matrix.identity, pix)
    const text = new mupdf.Text()
    text.showGlyph(info.font, [30, 0, 0, -30, 15, 40], g.gid, g.u)
    dev.fillText(text, mupdf.Matrix.identity, mupdf.ColorSpace.DeviceGray, [0], 1)
    dev.close()
    info.ink.set(g.gid, pix.getPixels().some(v => v < 200))
    text.destroy(); dev.destroy(); pix.destroy()
  }
  return info.ink.get(g.gid)
}

// A copy of a bundled font whose codes stand for whole letter groups, so that copied and searched text is right.
// glyphs: [{gid, text, adv}], code = index + 1. Made fresh for every edit: MuPDF remembers a font once it has drawn with it.
export function groupFont(doc, whole, glyphs) {
  const hex4 = n => n.toString(16).padStart(4, "0"), map = new Uint8Array(glyphs.length * 2 + 2), widths = doc.newArray()
  glyphs.forEach((g, i) => { map[i * 2 + 2] = g.gid >> 8; map[i * 2 + 3] = g.gid & 255; widths.push(+(g.adv * 1000).toFixed(2)) })
  const lines = glyphs.map((g, i) => `<${hex4(i + 1)}> <${Array.from({ length: g.text.length }, (_, n) => hex4(g.text.charCodeAt(n))).join("")}>`)
  let cmap = "/CIDInit /ProcSet findresource begin\n12 dict begin\nbegincmap\n/CMapName /Adobe-Identity-UCS def\n/CMapType 2 def\n1 begincodespacerange\n<0000> <ffff>\nendcodespacerange\n"
  for (let i = 0; i < lines.length; i += 100) cmap += `${Math.min(100, lines.length - i)} beginbfchar\n${lines.slice(i, i + 100).join("\n")}\nendbfchar\n`
  cmap += "endcmap\nCMapName currentdict /CMap defineresource pop\nend\nend"
  const copy = o => { const d = doc.newDictionary(); o.forEach((v, k) => d.put(k, v)); return d }
  const font = copy(whole), inner = copy(whole.get("DescendantFonts").get(0)), w = doc.newArray(), list = doc.newArray()
  w.push(1); w.push(widths)
  inner.put("W", w)
  inner.put("CIDToGIDMap", doc.addStream(map, {}))
  list.push(doc.addObject(inner))
  font.put("DescendantFonts", list)
  font.put("ToUnicode", doc.addStream(cmap, {}))
  return font
}
