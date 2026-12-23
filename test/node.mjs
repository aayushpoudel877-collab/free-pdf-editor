import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
const root = fileURLToPath(new URL("..", import.meta.url))
export const loader = async p => new Uint8Array(readFileSync(root + p))
