import { open } from "./lib/engine.mjs"

const loader = async path => {
  const r = await fetch(new URL(path, import.meta.url))
  if (!r.ok) throw new Error(`Could not load ${path}.`)
  return new Uint8Array(await r.arrayBuffer())
}
let ed, queue = Promise.resolve()
const calls = {
  async open(files, password) {
    ed = await open(files, { loader, password })
    return { sizes: Array.from({ length: ed.pageCount }, (_, i) => ed.size(i)), locked: ed.locked, fresh: ed.fresh }
  },
  page: i => ({ lines: ed.lines(i), fields: ed.fields(i), origin: ed.model(i).bounds.slice(0, 2) }),
  render: (i, scale) => ed.render(i, scale),
  picture: i => ed.picture(i),
  style: (i, id) => ed.style(i, id),
  apply: op => ed.apply(op),
  async recognised(i, lines, scale) {
    const op = ed.ocrOp(i, lines, scale)
    if (op.lines.length) await ed.apply(op)
    return op
  },
  undo: () => ed.undo(),
  redo: () => ed.redo(),
  save: () => ed.save(),
}
// One call at a time: the document must never be read halfway through a change.
onmessage = ({ data: { id, call, args } }) => {
  queue = queue.then(async () => {
    try {
      const result = await calls[call](...args)
      const move = result?.data ? [result.data.buffer] : result instanceof Uint8Array ? [result.buffer] : []
      postMessage({ id, result }, move)
    } catch (e) {
      postMessage({ id, error: { message: e.message, code: e instanceof WebAssembly.RuntimeError ? "crash" : e.code } })
    }
  })
}
postMessage({ id: 0 }) // ready
