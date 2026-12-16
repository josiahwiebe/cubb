import { readdirSync, readFileSync } from "node:fs"
const parser = new Bun.Transpiler({ loader: "ts" })

for (const name of readdirSync("src/core")) {
  const code = readFileSync("src/core/" + name, "utf8")
  for (const ref of parser.scanImports(code)) {
    if (!/^(effect(\/\w+)*|\.\/[a-z-]+)$/.test(ref.path))
      throw new Error("Core cannot import " + ref.path + " in " + name)
  }
}
