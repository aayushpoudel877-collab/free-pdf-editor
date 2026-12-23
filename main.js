const $ = id => document.getElementById(id)
const el = (tag, props) => Object.assign(document.createElement(tag), props)
const desk = $("desk"), pagesBox = $("pages")
let files = null, name = "", pages = [], tool = "edit", zoom = 1, active = null, dirty = false, reading = null
let opened = false, ops = [], undone = [] // mirrored here so a crashed engine can be rebuilt

// ---- engine and OCR workers ----

function connect(url) {
  let n = 0
  const waiting = new Map(), w = new Worker(url, { type: "module" })
  // Messages sent while a worker is still loading its libraries are lost, so everything waits for its "ready".
  let up
  const ready = new Promise(yes => { up = yes })
  w.onmessage = ({ data: { id, result, error, progress } }) => {
    if (id === 0) return up()
    const p = waiting.get(id)
    if (!p) return
    if (progress !== undefined) return p.progress?.(progress)
    waiting.delete(id)
    error ? p.no(Object.assign(new Error(error.message), { code: error.code })) : p.yes(result)
  }
  w.onerror = () => { for (const p of waiting.values()) p.no(new Error("Part of the editor could not load. Reload the page and try again.")); waiting.clear() }
  return {
    send: (msg, progress, move = []) => new Promise((yes, no) => { const id = ++n; waiting.set(id, { yes, no, progress }); ready.then(() => w.postMessage({ id, ...msg }, move)) }),
    stop() { w.terminate(); for (const p of waiting.values()) p.no(Object.assign(new Error("Stopped."), { code: "stopped" })) },
  }
}
let engine = connect("worker.js"), ocr = null, password
const bytes = () => Promise.all(files.map(async f => new Uint8Array(await f.arrayBuffer())))
async function call(what, ...args) {
  try { return await engine.send({ call: what, args }) } catch (e) {
    if (e.code !== "crash") throw e
    // The engine hit a fault inside the PDF library. Start a new one and repeat the edits made so far.
    engine.stop()
    engine = connect("worker.js")
    await engine.send({ call: "open", args: [await bytes(), password] })
    for (const op of ops) await engine.send({ call: "apply", args: [op] })
    throw new Error("This part of the PDF could not be processed. Your earlier edits are safe.")
  }
}

// ---- messages ----

let hide
function say(text, { progress, stop, stay } = {}) {
  const [label, bar, button] = $("toast").children
  clearTimeout(hide)
  $("toast").hidden = !text
  label.textContent = text
  bar.hidden = progress === undefined
  if (progress !== undefined) bar.value = progress
  button.hidden = !stop
  button.onclick = stop
  if (!stay && progress === undefined) hide = setTimeout(() => { $("toast").hidden = true }, 6000)
}
const guard = fn => async (...a) => { try { return await fn(...a) } catch (e) { if (e.code !== "stopped") say(e.message) } }

// ---- opening ----

async function askPassword(why) {
  $("why").textContent = why
  $("password").value = ""
  $("ask").returnValue = "no"
  $("ask").showModal()
  await new Promise(done => $("ask").addEventListener("close", done, { once: true }))
  return $("ask").returnValue === "yes" ? $("password").value : null
}
const openFiles = guard(async list => {
  list = [...list]
  if (!list.length) return
  if (dirty && !confirm("Open another file? Your unsaved edits will be lost.")) return
  const pdfs = list.filter(f => /\.pdf$/i.test(f.name) || f.type === "application/pdf")
  if (pdfs.length && list.length > 1) return say("Open one PDF at a time, or several pictures together.")
  reading?.stop()
  const before = [files, password]
  files = list
  password = undefined
  say(opened ? "Opening…" : "Loading the editor. The first time takes a little longer.", { stay: true })
  let info
  try {
    for (;;) {
      try { info = await engine.send({ call: "open", args: [await bytes(), password] }); break } catch (e) {
        if (e.code !== "password") throw e
        say("")
        password = await askPassword(e.message) ?? undefined
        if (password === undefined) { [files, password] = before; if (files) await engine.send({ call: "open", args: [await bytes(), password] }).then(() => ops.reduce((p, op) => p.then(() => engine.send({ call: "apply", args: [op] })), Promise.resolve())); return }
      }
    }
  } catch (e) {
    [files, password] = before
    throw e
  }
  say("")
  closeEditor()
  name = list[0].name.replace(/\.[^.]+$/, "")
  document.title = `${name} – Free PDF Editor`
  ops = []; undone = []; dirty = info.fresh
  opened = true
  $("start").hidden = $("about").hidden = true
  for (const id of ["tools", "view", "scan"]) $(id).hidden = false
  $("save").disabled = false
  $("readall").hidden = info.sizes.length < 2
  watcher.disconnect()
  pages = info.sizes.map(([w, h], i) => {
    const box = el("div", { className: "page" }), canvas = el("canvas"), layer = el("div")
    box.setAttribute("aria-label", `Page ${i + 1}`)
    box.append(canvas, layer)
    return { i, w, h, box, canvas, layer, shown: false, data: null }
  })
  pagesBox.replaceChildren(...pages.map(p => p.box))
  zoom = Math.min(1.5, Math.max(0.4, (desk.clientWidth - 64) / Math.max(...pages.map(p => p.w))))
  layout()
  pages.forEach(p => watcher.observe(p.box))
  desk.scrollTop = 0
  refresh()
  if (info.locked) say("The owner of this PDF does not allow editing. Open it with the owner password to edit it.")
  else if (info.fresh) await read(pages)
})

// ---- showing pages ----

const watcher = new IntersectionObserver(list => {
  for (const e of list) {
    const p = pages.find(p => p.box === e.target)
    if (!p) continue
    p.shown = e.isIntersecting
    if (p.shown) draw(p)
    else { p.canvas.width = 0; p.drawn = null } // give the memory back
  }
}, { root: desk, rootMargin: "600px" })

function layout() {
  $("zoom").textContent = Math.round(zoom * 100) + "%"
  for (const p of pages) { p.box.style.width = p.w * zoom + "px"; p.box.style.height = p.h * zoom + "px" }
}
const draw = guard(async p => {
  const want = p.wanted = {}
  // Very large pages are drawn a little softer instead of failing.
  const scale = Math.min(zoom * devicePixelRatio, 8000 / Math.max(p.w, p.h))
  if (!p.data) { p.data = await call("page", p.i); if (p.wanted !== want) return }
  const key = scale + ":" + ops.length + ":" + undone.length
  if (p.drawn !== key) {
    const img = await call("render", p.i, scale)
    if (p.wanted !== want || !p.shown) return
    p.canvas.width = img.width; p.canvas.height = img.height
    p.canvas.getContext("2d", { willReadFrequently: true }).putImageData(new ImageData(img.data, img.width, img.height), 0, 0)
    p.drawn = key
  }
  marks(p)
})
function redraw(p) { p.data = null; p.drawn = null; if (p.shown) return draw(p) }

function marks(p) {
  if (active?.p === p) return
  const [ox, oy] = p.data.origin
  p.layer.replaceChildren(...p.data.lines.map(l => {
    const b = el("button", { className: "line", type: "button" }), s = l.style.size
    b.setAttribute("aria-label", `Edit: ${l.text}`)
    b.style.cssText = `left:${(l.origin[0] - ox) * zoom}px;top:${(l.origin[1] - oy) * zoom}px;width:${l.width * zoom}px;height:${s * 1.2 * zoom}px;transform:rotate(${l.angle}rad) translateY(${-s * 0.93 * zoom}px)`
    b.onpointerdown = e => drag(e, p, l, b)
    b.onclick = () => { if (!b.moved) edit(p, l) }
    return b
  }), ...p.data.fields.map(f => field(p, f, ox, oy)))
  if (currentPage() === p) refresh()
}

function field(p, f, ox, oy) {
  const [x0, y0, x1, y1] = f.box, tick = f.kind === "checkbox" || f.kind === "radiobutton"
  const n = el(f.options ? "select" : tick ? "button" : "input", { className: "field" })
  if (f.options) n.append(...["", ...f.options].map(o => el("option", { textContent: o, selected: o === f.value })))
  else if (!tick) n.value = f.value
  n.setAttribute("aria-label", tick ? "Tick box" : "Form field")
  n.style.cssText = `left:${(x0 - ox) * zoom}px;top:${(y0 - oy) * zoom}px;width:${(x1 - x0) * zoom}px;height:${(y1 - y0) * zoom}px;font-size:${Math.min(12, (y1 - y0) * 0.7) * zoom}px`
  // Shown only while being filled; otherwise the page itself shows the value.
  if (!tick) { n.style.color = "transparent"; n.onfocus = () => { n.style.color = ""; n.style.background = "#fff" }; n.onblur = () => { n.style.color = "transparent"; n.style.background = "" } }
  const send = value => apply({ type: "field", page: p.i, id: f.id, value })
  if (tick) n.onclick = () => send(true)
  else n.onchange = () => send(n.value)
  return n
}
const currentPage = () => {
  const mid = desk.getBoundingClientRect().top + desk.clientHeight / 2
  return pages.find(p => { const r = p.box.getBoundingClientRect(); return r.top <= mid + 12 && r.bottom >= mid - 12 }) ?? pages[0]
}

// ---- changing the document ----

async function apply(op) {
  try {
    const note = await call("apply", op)
    changed(op)
    if (note) say(note)
    return true
  } catch (e) { say(e.message); return false } finally { const p = pages[op.page]; if (p) redraw(p) }
}
function changed(op) { ops.push(op); undone = []; dirty = true; refresh() }
const step = back => guard(async () => {
  if (active) return
  const from = back ? ops : undone, to = back ? undone : ops
  if (!from.length) return
  const op = from.pop()
  to.push(op)
  await call(back ? "undo" : "redo")
  dirty = true
  refresh()
  pages[op.page].box.scrollIntoView({ block: "nearest" })
  // A form field can be repeated on other pages.
  for (const p of op.type === "field" ? pages : [pages[op.page]]) redraw(p)
})()

function refresh() {
  $("undo").disabled = !ops.length
  $("redo").disabled = !undone.length
  const p = currentPage()
  $("read").disabled = $("readall").disabled = !!reading
  const bare = p?.data && !p.data.lines.length
  $("read").textContent = bare ? "Read this scan" : "Read pictures"
}

function drag(e, p, l, b) {
  if (e.button) return
  b.moved = false
  const from = [e.clientX, e.clientY], base = b.style.transform
  let d = [0, 0]
  b.setPointerCapture(e.pointerId)
  b.onpointermove = m => {
    d = [m.clientX - from[0], m.clientY - from[1]]
    if (!b.moved && Math.hypot(...d) < 5) return
    b.moved = true
    b.classList.add("drag")
    b.style.transform = `translate(${d[0]}px,${d[1]}px) ${base}`
  }
  b.onpointerup = b.onpointercancel = u => {
    b.onpointermove = b.onpointerup = b.onpointercancel = null
    if (b.moved && u.type === "pointerup") apply({ type: "move", page: p.i, line: l.id, dx: d[0] / zoom, dy: d[1] / zoom })
    else if (b.moved) marks(p)
  }
}

// ---- the text box ----

const hex = c => "#" + c.map(v => Math.round(v * 255).toString(16).padStart(2, "0")).join("")
const unhex = h => [1, 3, 5].map(i => parseInt(h.slice(i, i + 2), 16) / 255)

// The first look at a scan's lettering downloads the fonts to compare it with.
async function scanStyle(p, l) {
  const slow = setTimeout(() => say("Matching the lettering…", { stay: true }), 300)
  try { return await call("style", p.i, l.id) } finally { clearTimeout(slow); if ($("toast").innerText.startsWith("Matching")) say("") }
}
const edit = guard(async (p, l) => {
  await commit()
  const style = l.scan ? await scanStyle(p, l) : l.style
  show(p, { line: l, text: l.text, at: l.origin, angle: l.angle, style, width: l.width })
})
function show(p, spot) {
  const box = el("textarea", { className: "edit", value: spot.text, rows: 1, spellcheck: false })
  box.setAttribute("aria-label", spot.line ? "Edit line. Enter to apply, Escape to cancel." : "New text. Enter to apply, Shift Enter for a new line, Escape to cancel.")
  active = { p, ...spot, style: { ...spot.style }, first: { ...spot.style }, box }
  $("style").hidden = false
  $("style").disabled = false
  $("remove").hidden = !spot.line
  $("family").options[0].hidden = !spot.line
  $("family").value = spot.line ? "" : spot.style.family
  p.layer.append(box)
  dress()
  box.oninput = fit
  box.onkeydown = e => {
    if (e.key === "Enter" && !(e.shiftKey && !spot.line)) { e.preventDefault(); commit() }
    if (e.key === "Escape") { closeEditor(); marks(p) }
    e.stopPropagation()
  }
  box.focus()
  fit()
}
function fit() {
  const { box } = active
  box.style.width = "0"
  box.style.width = box.scrollWidth + active.style.size * zoom * 0.3 + "px"
  box.style.height = "0"
  box.style.height = box.scrollHeight + "px"
}
function dress() {
  const { p, box, style: s, at, angle } = active, [ox, oy] = p.data?.origin ?? [0, 0]
  const x = (at[0] - ox) * zoom, y = (at[1] - oy) * zoom
  // Cover the old line with the paper colour found beside it.
  const k = p.canvas.width / (p.w * zoom)
  const px = p.canvas.width ? p.canvas.getContext("2d", { willReadFrequently: true }).getImageData(Math.max(0, (x - 3) * k), Math.max(0, Math.min(p.canvas.height - 1, (y - s.size * zoom * 0.3) * k)), 1, 1).data : [255, 255, 255]
  box.style.cssText = `left:${x}px;top:${y}px;font:${s.italic ? "italic" : "normal"} ${s.bold ? 700 : 400} ${s.size * zoom}px/1.3 doc-${s.family}, doc-nepali, sans-serif;color:${hex(s.color)};background:rgb(${px[0]},${px[1]},${px[2]});transform:rotate(${angle ?? 0}rad) translateY(${-s.size * zoom}px)`
  $("size").value = Math.round(s.size * 10) / 10
  $("bold").setAttribute("aria-pressed", s.bold)
  $("italic").setAttribute("aria-pressed", s.italic)
  $("color").value = hex(s.color)
  fit()
}
function closeEditor() {
  if (!active) return
  const { box } = active
  active = null
  box.remove()
  $("style").hidden = true
}
async function commit(text = active?.box.value) {
  if (!active) return
  const { p, line, style: s, first, at, picked } = active
  closeEditor()
  if (line) {
    const style = {}
    for (const k of ["size", "bold", "italic"]) if (s[k] !== first[k]) style[k] = s[k]
    if (hex(s.color) !== hex(first.color)) style.color = s.color
    if (picked) style.family = s.family
    const restyled = Object.keys(style).length > 0
    if (text === line.text && !restyled) return marks(p)
    await apply({ type: "edit", page: p.i, line: line.id, text, style: restyled ? style : undefined })
  } else if (text.trim()) await apply({ type: "add", page: p.i, x: at[0], y: at[1], text, style: { family: s.family, size: s.size, bold: s.bold, italic: s.italic, color: s.color } })
  else marks(p)
}
const restyle = change => { if (active) { Object.assign(active.style, change); dress(); active.box.focus() } }
$("family").onchange = e => { if (active) { active.picked = !!e.target.value; restyle({ family: e.target.value || active.first.family }) } }
$("size").onchange = e => { const v = +e.target.value; if (v >= 2 && v <= 400) restyle({ size: v }) }
$("bold").onclick = () => restyle({ bold: !active.style.bold })
$("italic").onclick = () => restyle({ italic: !active.style.italic })
$("color").onchange = e => restyle({ color: unhex(e.target.value) })
$("remove").onclick = () => commit("")

pagesBox.addEventListener("pointerdown", async e => {
  if (e.target.closest(".edit")) return
  const p = pages.find(p => p.box === e.target.closest(".page"))
  if (active) { await commit(); if (tool === "add") return }
  if (tool !== "add" || !p?.data || e.button) return
  e.preventDefault()
  const r = p.box.getBoundingClientRect(), [ox, oy] = p.data.origin
  const x = (e.clientX - r.left) / zoom + ox, y = (e.clientY - r.top) / zoom + oy
  // New text starts out looking like the nearest line.
  const near = p.data.lines.filter(l => Math.abs(l.angle) < 0.1).map(l => [Math.hypot(Math.max(l.box[0] - x, 0, x - l.box[2]), Math.max(l.box[1] - y, 0, y - l.box[3])), l]).sort((a, b) => a[0] - b[0])[0]?.[1]
  const s = near ? near.scan ? await scanStyle(p, near) : near.style : { family: "sans", size: 12, bold: false, italic: false, color: [0, 0, 0] }
  show(p, { text: "", at: [x, y + s.size * 0.3], style: s })
})

// ---- reading scans ----

async function read(list) {
  if (reading) return
  await commit()
  const lang = $("lang").value
  let stopped = false, found = 0
  const stop = () => { stopped = true; ocr?.stop(); ocr = null }
  reading = { stop }
  refresh()
  try {
    // Reading again in another language replaces the first reading.
    while (ops.at(-1)?.type === "ocr" && ops.at(-1).lang !== lang) { await call("undo"); await redraw(pages[ops.pop().page]) }
    ocr ??= connect("ocr-worker.js")
    for (const [n, p] of list.entries()) {
      const label = list.length > 1 ? `Reading page ${n + 1} of ${list.length}` : "Reading the text"
      say(n ? label : label + ". The first time takes longer.", { progress: n / list.length, stop })
      const image = await call("picture", p.i), scale = image.scale
      const lines = await ocr.send({ image, lang }, v => say(label, { progress: (n + v) / list.length, stop }), [image.data.buffer])
      if (stopped) break
      const op = await call("recognised", p.i, lines, scale)
      if (op.lines.length) { found += op.lines.length; changed(Object.assign(op, { lang })); await redraw(p) }
    }
    const ready = found && list.find(p => p.data?.lines.some(l => l.scan))
    if (ready) call("style", ready.i, ready.data.lines.find(l => l.scan).id).catch(() => {}) // fetch the fonts before the first click
    if (!stopped) say(found ? "Done. Click any line to edit it. If the letters look wrong, choose the language above and read again." : "No new text was found.")
  } catch (e) {
    say(stopped ? "Stopped. Pages already read can be edited." : e.message)
  } finally { reading = null; refresh() }
}
$("read").onclick = () => read([currentPage()])
$("readall").onclick = () => read(pages)

// ---- saving ----

const save = guard(async () => {
  if (!files) return
  await commit()
  say("Saving…", { stay: true })
  const out = await call("save")
  const url = URL.createObjectURL(new Blob([out], { type: "application/pdf" }))
  el("a", { href: url, download: `${name}-edited.pdf` }).click()
  setTimeout(() => URL.revokeObjectURL(url), 60000)
  dirty = false
  say(`Saved as ${name}-edited.pdf`)
})

// ---- controls ----

function setZoom(z) {
  if (active) return
  const k = desk.scrollTop / Math.max(1, desk.scrollHeight)
  zoom = Math.min(5, Math.max(0.2, z))
  layout()
  desk.scrollTop = k * desk.scrollHeight
  for (const p of pages) if (p.shown) draw(p)
}
$("in").onclick = () => setZoom(zoom * 1.25)
$("out").onclick = () => setZoom(zoom / 1.25)
$("undo").onclick = () => step(true)
$("redo").onclick = () => step(false)
$("save").onclick = save
$("open").onclick = $("choose").onclick = () => $("file").click()
$("file").onchange = e => { openFiles(e.target.files); e.target.value = "" }
function pick(next) {
  tool = next
  document.body.classList.toggle("adding", tool === "add")
  for (const b of $("tools").children) { const on = b.dataset.tool === tool; b.setAttribute("aria-checked", on); b.tabIndex = on ? 0 : -1 }
}
$("tools").onclick = async e => { const t = e.target.closest("[data-tool]"); if (t) { await commit(); pick(t.dataset.tool) } }
$("tools").onkeydown = e => { if (/^Arrow/.test(e.key)) { pick(tool === "edit" ? "add" : "edit"); $("tools").querySelector("[aria-checked=true]").focus() } }
$("bar").addEventListener("mousedown", e => { if (active && e.target.closest("button")) e.preventDefault() }) // keep the text box focused
desk.addEventListener("scroll", () => requestAnimationFrame(refresh), { passive: true })
$("demo").onkeydown = e => { if (e.key === "Enter") { e.preventDefault(); e.target.blur() } }

addEventListener("keydown", e => {
  if (!(e.ctrlKey || e.metaKey)) return
  const k = e.key.toLowerCase()
  if (k === "s") { e.preventDefault(); save() }
  else if (k === "o") { e.preventDefault(); $("file").click() }
  else if (files && !/^(INPUT|TEXTAREA|SELECT)$/.test(e.target.tagName) && (k === "z" || k === "y")) { e.preventDefault(); step(k === "z" && !e.shiftKey) }
})
addEventListener("beforeunload", e => { if (dirty) e.preventDefault() })
addEventListener("dragover", e => { e.preventDefault(); document.body.classList.add("drop") })
addEventListener("dragleave", e => { if (!e.relatedTarget) document.body.classList.remove("drop") })
addEventListener("drop", e => { e.preventDefault(); document.body.classList.remove("drop"); openFiles(e.dataTransfer.files) })
