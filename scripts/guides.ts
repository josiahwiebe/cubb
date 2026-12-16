import { readFileSync, readdirSync } from "node:fs"
import { join } from "node:path"
import type { Guides } from "../src/core/service"

/** Only trusted Markdown from the installation build is available to the tool. */
export function readGuides(custom?: string) {
  const guides: Guides = {}
  for (const dir of custom ? ["styles", custom] : ["styles"]) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const id = entry.name.match(/^([a-z][a-z0-9-]{0,39})\.md$/)?.[1]
      if (!/\.md$/i.test(entry.name)) continue
      if (!id || !entry.isFile()) throw new Error("Invalid guide file: " + entry.name)
      if (Object.hasOwn(guides, id)) throw new Error("Duplicate style guide: " + id)
      const markdown = readFileSync(join(dir, entry.name), "utf8").trim()
      const description = markdown.match(/^# (.{1,120})$/m)?.[1]?.trim()
      if (!description || Buffer.byteLength(markdown) > 16000)
        throw new Error("Guide needs a short heading and at most 16 KB: " + id)
      guides[id] = { description, markdown }
    }
  }
  if (!guides.base) throw new Error("Missing base guide")
  return guides
}

/** Assemble in memory after Varlock resolves the installation's private guide directory. */
export function workerScript(guides: Guides) {
  const bundle = readFileSync("dist/worker.js", "utf8")
  return `const CUBB_GUIDES = ${JSON.stringify(guides)};\n${bundle}`
}
