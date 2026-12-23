// Local server: node serve.mjs [port]. Sends the same headers as the live site.
import { createServer } from "node:http"
import { readFile } from "node:fs/promises"
import { readFileSync } from "node:fs"
import { extname, join, normalize, sep } from "node:path"
import { fileURLToPath } from "node:url"

const root = fileURLToPath(new URL(".", import.meta.url)), port = +(process.argv[2] ?? 8080)
const headers = Object.fromEntries(JSON.parse(readFileSync(root + "vercel.json", "utf8")).headers[0].headers.map(h => [h.key, h.value]))
const types = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".mjs": "text/javascript", ".css": "text/css", ".wasm": "application/wasm", ".svg": "image/svg+xml", ".woff2": "font/woff2" }
createServer(async (req, res) => {
  try {
    const path = decodeURIComponent(new URL(req.url, "http://x").pathname), file = normalize(join(root, path.endsWith("/") ? path + "index.html" : path))
    if (!file.startsWith(root) || file.slice(root.length).split(sep).some(p => p.startsWith("."))) throw 0
    const body = await readFile(file)
    res.writeHead(200, { ...headers, "Content-Type": types[extname(file)] ?? "application/octet-stream", "Cache-Control": "no-cache" }).end(body)
  } catch { res.writeHead(404, headers).end("Not found") }
}).listen(port, "127.0.0.1", () => console.log(`Free PDF Editor: http://localhost:${port}`))
