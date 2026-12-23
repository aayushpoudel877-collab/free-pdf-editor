// Edit real PDFs and check that nothing but the edited line changed.
// node test/corpus.mjs <folder or file>... [--max=N] [--fails]
import { fork } from "node:child_process"
import { readdirSync, readFileSync, statSync } from "node:fs"
import { cpus } from "node:os"
import { join, basename } from "node:path"
import { fileURLToPath } from "node:url"
import { open } from "../lib/engine.mjs"
import { loader } from "./node.mjs"

const squash = s => s.replace(/\s+/g, "")
const bag = lines => { const m = new Map(); for (const c of squash(lines.join(""))) m.set(c, (m.get(c) ?? 0) + 1); return m }

async function check(file) {
  const fell = []
  globalThis.onFallback = e => fell.push(e.message)
  const ed = await open([new Uint8Array(readFileSync(file))], { loader })
  if (ed.locked) return { skip: "locked" }
  let page = 0, lines = []
  for (; page < Math.min(ed.pageCount, 8); page++) {
    lines = ed.lines(page).filter(l => !l.fixed && !l.scan && /[A-Za-z]{3}/.test(l.text))
    if (lines.length) break
  }
  if (!lines.length) return { skip: "no editable text" }
  const picks = [...new Set([0, lines.length >> 1, lines.length - 1])].map(n => lines[n]), out = []
  const before = ed.lines(page), k = 2, img = ed.render(page, k)
  for (const [n, l] of picks.entries()) {
    const word = l.text.match(/[A-Za-z]{3,}/)[0], kind = ["replace", "insert", "delete"][n]
    const text = kind === "replace" ? l.text.replace(word, "Edited") : kind === "insert" ? l.text.replace(word, word + " new") : l.text.replace(word, "").trim()
    const r = { kind, line: l.text.slice(0, 40), problems: [] }
    out.push(r)
    const t = Date.now()
    try { r.note = await ed.apply({ type: "edit", page, line: l.id, text }) } catch (e) { r.problems.push("error: " + e.message); continue }
    r.ms = Date.now() - t
    const after = ed.lines(page)
    // Every letter on the page is accounted for: old page - old line + new line.
    const want = bag(before.map(x => x.id === l.id ? text : x.text)), got = bag(after.map(x => x.text))
    const off = [...new Set([...want.keys(), ...got.keys()])].filter(c => want.get(c) !== got.get(c))
    if (off.length) r.problems.push("letters differ: " + off.slice(0, 6).map(c => `${c}${(got.get(c) ?? 0) - (want.get(c) ?? 0)}`).join(" "))
    if (text && !squash(after.map(x => x.text).join("")).includes(squash(kind === "replace" ? "Edited" : ""))) r.problems.push("new text missing")
    const img2 = ed.render(page, k)
    const boxes = [...before.filter(b => r.note || b.block === l.block || b.id === l.id), ...after.filter(a => !before.some(b => b.text === a.text && Math.abs(b.box[0] - a.box[0]) < 0.5 && Math.abs(b.box[1] - a.box[1]) < 0.5))].map(b => b.box)
    const [ox, oy] = ed.model(page).bounds
    let changed = 0
    for (let y = 0; y < img.height; y++) for (let x = 0; x < img.width; x++) {
      const i = (y * img.width + x) * 4
      if (Math.abs(img.data[i] - img2.data[i]) + Math.abs(img.data[i + 1] - img2.data[i + 1]) + Math.abs(img.data[i + 2] - img2.data[i + 2]) < 96) continue
      const px = x / k + ox, py = y / k + oy
      if (!boxes.some(b => px > b[0] - 4 && px < b[2] + 4 && py > b[1] - 4 && py < b[3] + 4)) changed++
    }
    r.changed = changed / (img.width * img.height)
    if (r.changed > 0.001) r.problems.push(`pixels changed outside: ${(r.changed * 100).toFixed(2)}%`)
    if (n === 0) {
      const again = await open([await ed.save()], { loader })
      if (squash(again.lines(page).map(x => x.text).join("")) !== squash(after.map(x => x.text).join(""))) r.problems.push("saved file differs")
    }
    ed.undo()
    if (n === picks.length - 1 && ed.lines(page).map(x => x.text).join("\n") !== before.map(x => x.text).join("\n")) r.problems.push("undo differs")
  }
  return { edits: out, fell }
}

if (process.send) {
  console.log = console.warn = console.error = () => {}
  process.on("message", async file => {
    let r
    try { r = await check(file) } catch (e) { r = { skip: e.code ?? "crash: " + e.message } }
    process.send(r)
  })
} else {
  const args = process.argv.slice(2), max = +(args.find(a => a.startsWith("--max="))?.slice(6) ?? 1e9)
  const all = args.filter(a => !a.startsWith("--")).flatMap(a => statSync(a).isDirectory() ? readdirSync(a).filter(f => /\.pdf$/i.test(f)).map(f => join(a, f)) : [a])
  const step = Math.max(1, all.length / max), files = []
  for (let i = 0; i < all.length; i += step) files.push(all[Math.floor(i)])
  const results = [], total = files.length
  const run = () => new Promise(done => {
    let child, timer, file
    const next = () => {
      file = files.shift()
      if (!file) { child?.kill(); return done() }
      child ??= start()
      timer = setTimeout(() => { results.push([file, { skip: "timeout" }]); child.removeAllListeners(); child.kill("SIGKILL"); child = null; next() }, 30000)
      child.send(file)
    }
    const start = () => {
      const c = fork(fileURLToPath(import.meta.url), { stdio: "ignore" })
      c.on("message", r => { clearTimeout(timer); results.push([file, r]); next() })
      c.on("exit", () => { if (!file) return; clearTimeout(timer); results.push([file, { skip: "crash" }]); child = null; next() })
      return c
    }
    next()
  })
  await Promise.all(Array.from({ length: Math.min(total, Math.max(1, cpus().length - 6)) }, run))
  const fell = {}, skips = {}, why = {}
  let edits = 0, good = 0, tested = 0, slow = []
  for (const [f, r] of results) {
    if (r.skip) { const s = r.skip.slice(0, 60); (skips[s] ??= []).push(basename(f)); continue }
    tested++
    for (const w of r.fell) fell[w] = (fell[w] ?? 0) + 1
    for (const e of r.edits) {
      edits++
      if (e.ms) slow.push(e.ms)
      if (!e.problems.length) good++
      else for (const p of e.problems) (why[p.split(":")[0]] ??= []).push(`${basename(f)} [${e.kind}] “${e.line}” ${p}`)
    }
  }
  slow.sort((a, b) => a - b)
  console.log(`${total} files, ${tested} tested, ${edits} edits, ${good} passed (${(good / edits * 100).toFixed(1)}%)`)
  console.log(`edit time: median ${slow[slow.length >> 1]} ms, 95% under ${slow[slow.length * 0.95 | 0]} ms`)
  console.log(`fell back to MuPDF's remover:`, JSON.stringify(fell))
  for (const [k, v] of Object.entries(skips)) console.log(`not tested, ${k}: ${v.length}${args.includes("--fails") ? " " + v.slice(0, 12).join(", ") : ""}`)
  for (const [k, v] of Object.entries(why)) { console.log(`failed, ${k}: ${v.length}`); if (args.includes("--fails")) for (const x of v.slice(0, 14)) console.log("   " + x) }
}
