import { vote } from "../lib/nepali.mjs"
import test from "node:test"
import assert from "node:assert/strict"
import * as runtime from "onnxruntime-web"
import * as mupdf from "../vendor/mupdf/mupdf.js"
import { core, loader } from "./node.mjs"
import { open } from "../lib/engine.mjs"
import { setup, recognise } from "../lib/ocr.mjs"

const black = [0, 0, 0]
const PARAGRAPH = ["The quick brown fox jumps over the lazy dog while the", "patient farmer watches from the wooden gate and wonders", "whether the rain will hold until the evening train."]
const NEPALI = "नेपाल एक सुन्दर देश हो"

function blank(pages = 1) {
  const doc = new mupdf.PDFDocument()
  for (let i = 0; i < pages; i++) doc.insertPage(-1, doc.addPage([0, 0, 595, 842], 0, {}, ""))
  return doc
}
const bytes = doc => doc.saveToBuffer("").asUint8Array().slice()
const reopen = async ed => open([await ed.save()], { loader })
const texts = ed => ed.lines(0).map(l => l.text)
const find = (ed, s) => { const l = ed.lines(0).find(l => l.text.includes(s)); assert.ok(l, `“${s}” is not among ${JSON.stringify(texts(ed))}`); return l }

async function sample() {
  const ed = await open([bytes(blank())], { loader })
  await ed.apply({ type: "add", page: 0, x: 72, y: 120, text: "Annual report", style: { family: "serif", bold: true, italic: false, size: 24, color: [0.8, 0, 0] } })
  await ed.apply({ type: "add", page: 0, x: 72, y: 180, text: PARAGRAPH.join("\n"), style: { family: "sans", bold: false, italic: false, size: 12, color: black } })
  await ed.apply({ type: "add", page: 0, x: 72, y: 300, text: NEPALI, style: { family: "nepali", bold: false, italic: false, size: 16, color: black } })
  return reopen(ed)
}

test("changing a word keeps the font, size, colour and everything else", async () => {
  const ed = await sample(), before = find(ed, "Annual"), rest = ed.lines(0).filter(l => l.id !== before.id)
  await ed.apply({ type: "edit", page: 0, line: before.id, text: "Yearly report" })
  const again = await reopen(ed), after = find(again, "Yearly report")
  assert.equal(after.style.family, "serif"); assert.equal(after.style.bold, true)
  assert.ok(Math.abs(after.style.size - 24) < 0.1 && Math.abs(after.style.color[0] - 0.8) < 0.02)
  assert.ok(!texts(again).join().includes("Annual"))
  for (const l of rest) assert.deepEqual(find(again, l.text).origin.map(Math.round), l.origin.map(Math.round))
})

test("a longer line flows into the next lines of its paragraph", async () => {
  const ed = await sample(), l = find(ed, "quick")
  await ed.apply({ type: "edit", page: 0, line: l.id, text: l.text.replace("quick", "quick and remarkably clever") })
  const again = await reopen(ed), all = texts(again).join(" ")
  assert.ok(all.includes(PARAGRAPH.join(" ").replace("quick", "quick and remarkably clever")), all)
  for (const k of again.lines(0)) assert.ok(k.box[2] < 595)
})

test("text can be added above a heading, moved and deleted", async () => {
  const ed = await sample(), head = find(ed, "Annual")
  await ed.apply({ type: "add", page: 0, x: head.origin[0], y: head.box[1] - 6, text: "Added above", style: { family: "sans", bold: false, italic: false, size: 11, color: black } })
  assert.ok(find(ed, "Added above").box[3] <= find(ed, "Annual").box[3] - 20)
  await ed.apply({ type: "move", page: 0, line: find(ed, "Added above").id, dx: 100, dy: -30 })
  assert.equal(Math.round(find(ed, "Added above").origin[0] - head.origin[0]), 100)
  await ed.apply({ type: "edit", page: 0, line: find(ed, "Annual").id, text: "" })
  const again = await reopen(ed)
  assert.ok(find(again, "Added above")); assert.ok(!texts(again).join().includes("Annual"))
})

test("Nepali text can be edited", async () => {
  const ed = await sample(), l = find(ed, "नेपाल")
  assert.equal(l.text, NEPALI)
  await ed.apply({ type: "edit", page: 0, line: l.id, text: NEPALI.replace("सुन्दर", "विशाल") })
  assert.equal(find(await reopen(ed), "नेपाल").text, NEPALI.replace("सुन्दर", "विशाल"))
})

test("Nepali letters with marks below them read back without extra spaces", async () => {
  const text = "कृष्ण उत्कृष्ठ कृषि पृथ्वी हृदय राष्ट्रिय गर्छन् विद्यार्थीहरूले वनजङ्गल"
  const ed = await open([bytes(blank())], { loader })
  await ed.apply({ type: "add", page: 0, x: 40, y: 500, text, style: { family: "nepali", bold: false, italic: false, size: 11, color: black } })
  assert.ok(ed.lines(0).some(l => l.text === text))
})

test("undo and redo, and the saved file matches the screen", async () => {
  const ed = await sample(), start = texts(ed)
  await ed.apply({ type: "edit", page: 0, line: find(ed, "Annual").id, text: "Changed title" })
  const changed = texts(ed)
  ed.undo(); assert.deepEqual(texts(ed), start)
  assert.deepEqual(texts(await reopen(ed)), start)
  ed.redo(); assert.deepEqual(texts(ed), changed)
  const again = await reopen(ed), a = ed.render(0, 1).data, b = again.render(0, 1).data
  let off = 0
  for (let i = 0; i < a.length; i += 4) if (Math.abs(a[i] - b[i]) > 40) off++
  assert.ok(off < 20, `${off} pixels differ`)
})

test("a letter no font can draw leaves the line as it was", async () => {
  const ed = await sample(), start = texts(ed)
  await assert.rejects(ed.apply({ type: "edit", page: 0, line: find(ed, "Annual").id, text: "Annual 好" }), { code: "letter" })
  assert.deepEqual(texts(ed), start)
})

test("form fields can be filled", async () => {
  const doc = blank(), page = doc.loadPage(0)
  const field = doc.addObject({ Type: doc.newName("Annot"), Subtype: doc.newName("Widget"), FT: doc.newName("Tx"), T: "name", Rect: [72, 700, 300, 720], F: 4, DA: "/Helv 12 Tf 0 g" })
  page.getObject().put("Annots", [field])
  doc.getTrailer().get("Root").put("AcroForm", { Fields: [field], DA: "/Helv 12 Tf 0 g" })
  const ed = await open([bytes(doc)], { loader })
  await ed.apply({ type: "field", page: 0, id: ed.fields(0)[0].id, value: "Sita" })
  assert.equal((await reopen(ed)).fields(0)[0].value, "Sita")
})

test("bad files are refused with a reason", async () => {
  await assert.rejects(open([new TextEncoder().encode("%PDF-1.7 nothing here")], { loader }), { code: "damaged" })
  await assert.rejects(open([new TextEncoder().encode("hello")], { loader }), { code: "type" })
})

for (const { lang, find1, swap, family, gone, kept } of [
  { lang: "latin", find1: "Annual", swap: "Yearly report", family: "serif", gone: ["Annual"], kept: ["Yearly report", ...PARAGRAPH] },
  { lang: "nepali", find1: "नेपाल", swap: "नेपाल एक राम्रो देश हो", family: "nepali", gone: ["सुन्दर"], kept: ["नेपाल एक", "देश हो"] },
])
  test(`a picture becomes an editable PDF (${lang})`, async () => {
    setup({ runtime, loader, core, threads: 2 })
    const png = (await sample()).doc.loadPage(0).toPixmap(mupdf.Matrix.scale(2.5, 2.5), mupdf.ColorSpace.DeviceRGB, false).asPNG().slice()
    const ed = await open([png], { loader }), pic = ed.picture(0)
    assert.equal(ed.lines(0).length, 0)
    await ed.apply(ed.ocrOp(0, await recognise(pic, lang), pic.scale))
    if (lang === "latin") for (const l of PARAGRAPH) find(ed, l); else assert.equal(find(ed, find1).text, NEPALI)
    const l = find(ed, find1), style = await ed.style(0, l.id)
    assert.equal(style.family, family)
    await ed.apply({ type: "edit", page: 0, line: l.id, text: swap })
    if (process.env.SHOW) (await import("node:fs")).writeFileSync(`${process.env.SHOW}/t-${lang}.png`, ed.doc.loadPage(0).toPixmap(mupdf.Matrix.scale(1.5, 1.5), mupdf.ColorSpace.DeviceRGB, false).asPNG())
    assert.equal(find(ed, swap).text, swap)
    // Read the result again from its pixels alone: the old word must be gone and its neighbours still there.
    const now = (await recognise(ed.picture(0), lang)).map(l => l.words.map(w => w.text).join(" ")).join("\n")
    for (const w of gone) assert.ok(!now.includes(w), now)
    for (const w of kept) assert.ok(now.includes(w), now)
  })

test("the Nepali readers outvote a misread joined letter", () => {
  const known = new Set(["क्षेत्र", "राष्ट्र", "हो"])
  assert.deepEqual(vote([["क्षेत", "राष्ट", "हो।"], ["क्षेत्र", "राष्ट्र", "हो", "।"], ["क्षेत्र", "राष्ट", "हो"]], known), ["क्षेत्र", "राष्ट्र", "हो।"])
  // A word only one reader saw, or a reader that saw nothing, must not shift the others.
  assert.deepEqual(vote([["हो", "राष्ट्र"], ["हो", "क", "राष्ट्र"], []], known), ["हो", "राष्ट्र"])
})
