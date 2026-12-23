import * as mupdf from "../vendor/mupdf/mupdf.js"

// Cut single glyphs out of a page's drawing instructions and leave every other byte as it is.
// Each removed glyph becomes an equal empty advance, so nothing after it moves.
// `insert(res, ctm)` can supply text to write inside the same text object. Letters used as a stencil
// (gradient or picture-filled text) need that: written anywhere else they would lose their fill.
const TOKEN = /[\0\t\n\f\r ]+|%[^\r\n]*|\((?:[^()\\]|\\[\s\S])*\)|\((?=[\s\S])|<<|>>|<[0-9A-Fa-f\s]*>|\/[^\0\t\n\f\r ()<>[\]{}\/%]*|[[\]{}]|[^\0\t\n\f\r ()<>[\]{}\/%]+|[\s\S]/y
const latin = b => { let s = ""; for (let i = 0; i < b.length; i += 32768) s += String.fromCharCode.apply(null, b.subarray(i, i + 32768)); return s }
const bytes = s => Uint8Array.from(s, c => c.charCodeAt(0))
export class Mismatch extends Error {}

function literal(s) {
  const esc = { n: "\n", r: "\r", t: "\t", b: "\b", f: "\f" }
  return s.slice(1, -1).replace(/\\(\r\n|[0-7]{1,3}|[\s\S])|\r\n?/g, (m, e) => {
    if (e === undefined) return "\n"
    if (/^[0-7]/.test(e)) return String.fromCharCode(parseInt(e, 8) & 255)
    if (/^[\r\n]/.test(e)) return ""
    return esc[e] ?? e
  })
}
const unhex = s => { let h = s.slice(1, -1).replace(/\s/g, ""); if (h.length % 2) h += "0"; return h.replace(/../g, x => String.fromCharCode(parseInt(x, 16))) }
const toHex = s => `<${[...s].map(c => c.charCodeAt(0).toString(16).padStart(2, "0")).join("")}>`

export function readContents(obj) {
  if (obj.isArray()) { let s = ""; obj.forEach(c => { if (c.isStream()) s += latin(c.readStream().asUint8Array()) + "\n" }); return s }
  return obj.isStream() ? latin(obj.readStream().asUint8Array()) : ""
}

// glyphs: everything the page draws, in order. gone: Set of indexes to remove. fontInfo(obj): see probe().
export function strip(doc, page, glyphs, gone, fontInfo, insert) {
  let n = 0, inserted = false
  const { concat } = mupdf.Matrix
  const run = (src, res, inherited, depth) => {
    if (depth > 8) throw new Mismatch("nesting")
    const out = [], stack = [], saved = []
    let state = { font: null, size: 0, tc: 0, tw: 0, tz: 100, ts: 0, ...inherited }, changed = false, from = 0, bt = null
    TOKEN.lastIndex = 0
    const put = (start, end, text) => { out.push(src.slice(from, start), text); from = end; changed = true }
    const place = () => {
      if (!insert || inserted) return
      if (!bt) throw new Mismatch("text object")
      inserted = true
      const b = bt.state
      put(bt.end, bt.end, `\n0 Tc 0 Tw 100 Tz 0 Ts ${state.tr ?? 0} Tr\n${insert(res, state.ctm)}\n${b.tc} Tc ${b.tw} Tw ${b.tz} Tz ${b.ts} Ts ${b.tr ?? 0} Tr 1 0 0 1 0 0 Tm ${b.name ? `/${b.name} ${b.size} Tf` : ""}\n`)
    }
    // One shown string -> TJ pieces, or null when nothing in it goes.
    const show = s => {
      const info = state.font
      if (!info) throw new Mismatch("no font")
      const step = info.step
      let hit = false, keep = ""
      const parts = [], flush = () => { if (keep) { parts.push(toHex(keep)); keep = "" } }
      for (let i = 0; i + step <= s.length; i += step) {
        const c = s.slice(i, i + step), g = info.byCode.get(c), seen = glyphs[n]
        if (!seen || g && g.gid !== seen.gid) throw new Mismatch("order")
        if (gone.has(n++)) {
          if (!state.size) throw new Mismatch("width")
          // Letters without a listed character (joined Nepali forms) take their width from the font itself.
          const adv = g ? g.adv : seen.font.advanceGlyph(seen.gid)
          hit = true
          flush()
          parts.push(+(-(adv + (state.tc + (step === 1 && c === " " ? state.tw : 0)) / state.size) * 1000).toFixed(3))
        } else keep += c
      }
      flush()
      return hit ? parts : null
    }
    while (TOKEN.lastIndex < src.length) {
      const start = TOKEN.lastIndex
      let t = TOKEN.exec(src)[0]
      if (t === "(") { // nested brackets
        let d = 1, i = start + 1
        for (; i < src.length && d; i++) { if (src[i] === "\\") i++; else if (src[i] === "(") d++; else if (src[i] === ")") d-- }
        t = src.slice(start, TOKEN.lastIndex = i)
      }
      const c = t.charCodeAt(0)
      if (c <= 32 || c === 37) continue
      if (/^[(</[\]{}+\-.\d>]/.test(t)) { stack.push({ t, start }); continue }
      const at = k => stack.at(-k)?.t, val = k => parseFloat(at(k)) || 0, end = TOKEN.lastIndex
      const begin = stack.length ? stack[0].start : start
      const str = x => x[0] === "(" ? literal(x) : unhex(x)
      if (t === "q") saved.push({ ...state })
      else if (t === "Q") { if (saved.length) state = saved.pop() }
      else if (t === "Tf") { state.font = fontInfo(res.get("Font").get(at(2)?.slice(1) ?? "")); state.name = at(2)?.slice(1); state.size = val(1) }
      else if (t === "Tc") state.tc = val(1)
      else if (t === "Tw") state.tw = val(1)
      else if (t === "Tz") state.tz = val(1)
      else if (t === "Ts") state.ts = val(1)
      else if (t === "Tr") state.tr = val(1)
      else if (t === "BT") bt = { end, state: { ...state } }
      else if (t === "ET") bt = null
      else if (t === "cm") state.ctm = concat([6, 5, 4, 3, 2, 1].map(val), state.ctm)
      else if (t === "gs") {
        const f = res.get("ExtGState").get(at(1)?.slice(1) ?? "").get("Font")
        if (f.isArray()) { state.font = fontInfo(f.get(0)); state.size = f.get(1).asNumber() }
      } else if (t === "Tj" || t === "'" || t === '"') {
        if (t === '"') { state.tw = val(3); state.tc = val(2) }
        const p = show(str(at(1)))
        if (p) place()
        if (p) put(begin, end, (t === '"' ? `${state.tw} Tw ${state.tc} Tc ` : "") + (t === "Tj" ? "" : "T* ") + `[${p.join(" ")}] TJ`)
      } else if (t === "TJ") {
        let hit = false
        const parts = []
        for (const { t: x } of stack) {
          if (x === "[" || x === "]") continue
          if (x[0] !== "(" && x[0] !== "<") { parts.push(x); continue }
          const p = show(str(x))
          if (p) { hit = true; parts.push(...p) } else parts.push(x)
        }
        if (hit) place()
        if (hit) put(begin, end, `[${parts.join(" ")}] TJ`)
      } else if (t === "Do") {
        const name = at(1)?.slice(1), form = res.get("XObject").get(name)
        if (form.get("Subtype").toString() === "/Form") {
          const own = form.get("Resources")
          const inner = run(latin(form.readStream().asUint8Array()), own.isDictionary() ? own : res, { ...state, ctm: concat(form.get("Matrix").isArray() ? form.get("Matrix").asJS() : mupdf.Matrix.identity, state.ctm) }, depth + 1)
          TOKEN.lastIndex = end // the nested run moved it
          if (inner !== null) {
            // The part may be shared with other pages, so this page gets its own copy.
            const dict = doc.newDictionary()
            form.forEach((v, k) => { if (!["Length", "Filter", "DecodeParms"].includes(k)) dict.put(k, v) })
            const copy = doc.addStream(bytes(inner), dict), id = "EdX" + copy.asIndirect()
            res.get("XObject").put(id, copy)
            put(begin, end, `/${id} Do`)
          }
        }
      } else if (t === "BI") {
        const id = /\sID[\s]/g
        id.lastIndex = start
        const m = id.exec(src), ei = /[\s]EI(?=[\s]|$)/g
        ei.lastIndex = m ? m.index + 4 : start
        if (!ei.exec(src)) throw new Mismatch("inline image")
        TOKEN.lastIndex = ei.lastIndex
      }
      stack.length = 0
    }
    return changed ? out.join("") + src.slice(from) : null
  }
  const obj = page.getObject()
  const result = run(readContents(obj.get("Contents")), obj.getInheritable("Resources"), { ctm: page.getTransform() }, 0)
  if (n !== glyphs.length) throw new Mismatch("count")
  if (insert && !inserted) throw new Mismatch("place")
  if (result !== null) obj.put("Contents", doc.addStream(bytes(result), {}))
}
