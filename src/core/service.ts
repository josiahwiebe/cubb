import { Effect, Schema as S } from "effect"
import {
  contracts,
  parseCommand,
  argumentError,
  Problem,
  type Asset,
  type Command,
  type InputFile,
} from "./contracts"
import { isText, maxUpload, problem, sha256, siteLabel, siteUrl, validateFiles } from "./files"
import { Blobs, Registry, versionConflict, type Site } from "./store"

export type Guides = Record<string, { description: string; markdown: string }>
export type Installation = { domain: string; guides: Guides }
const invalid = (message: string) => problem("invalid", message)
const missing = problem("not_found", "Site or revision not found.")
const lookup = (domain: string, raw: string) =>
  Effect.try({
    try: () => siteLabel(new URL(raw), domain),
    catch: () => invalid("Invalid URL."),
  })
const summarize = ({ actor: _, ...site }: Site, domain: string) => ({
  ...site,
  url: siteUrl(domain, site.id),
})
const nextOffset = (rows: readonly unknown[], offset: number) => (rows.length > 20 ? offset + 20 : null)

const readText = Effect.fn("readText")(function* (manifest: readonly Asset[], path: string) {
  const file = manifest.find((f) => f.path === path)
  if (!file || !isText(file.type)) return yield* Effect.fail(invalid("Choose an existing text file."))
  const blobs = yield* Blobs
  return yield* blobs.text(file.key)
})

const buildRevision = Effect.fn("buildRevision")(function* (
  site: string,
  previous: readonly Asset[],
  input: readonly InputFile[],
  patch: boolean,
) {
  const entries = yield* Effect.try({
    try: () => validateFiles(input),
    catch: (e) => (S.is(Problem)(e) ? e : invalid("Invalid files.")),
  })
  const manifest = new Map((patch ? previous : []).map((f) => [f.path, f]))
  const prefix = site + "/" + crypto.randomUUID() + "/"
  const pending = new Map<string, Uint8Array<ArrayBuffer>>()
  for (const { path, type, bytes } of entries) {
    const hash = yield* Effect.promise(() => sha256(bytes))
    const existing = previous.find((f) => f.hash === hash)
    if (!existing) pending.set(hash, bytes)
    manifest.set(path, { path, type, hash, key: existing?.key ?? prefix + hash, size: bytes.length })
  }
  const files = [...manifest.values()]
  if (!manifest.get("index.html")?.size)
    return yield* Effect.fail(invalid("A non-empty index.html is required."))
  if (files.length > 64 || files.reduce((n, f) => n + f.size, 0) > maxUpload)
    return yield* Effect.fail(problem("too_large", "Site exceeds 64 files or 8 MiB."))
  if (!pending.size) return { manifest: files }
  const blobs = yield* Blobs
  yield* blobs.stage(
    prefix,
    Array.from(pending, ([hash, bytes]) => ({ hash, bytes })),
  )
  return { manifest: files, prefix }
})

const execute = Effect.fn("execute")(function* (
  cmd: Command,
  actor: string,
  { domain, guides }: Installation,
) {
  const db = yield* Registry
  if (cmd.action === "get_style_guide") {
    const id = cmd.input.id ?? "base"
    const guide = Object.hasOwn(guides, id) ? guides[id] : undefined
    if (!guide) return yield* Effect.fail(problem("not_found", "Guide not found."))
    return {
      id,
      markdown: guide.markdown,
      guides: cmd.input.id
        ? []
        : Object.entries(guides).map(([id, g]) => ({ id, description: g.description })),
    }
  }
  if (cmd.action === "list_sites") {
    const { query = "", offset = 0 } = cmd.input
    const rows = yield* db.list(actor, query, offset)
    return {
      sites: rows.slice(0, 20).map((s) => summarize(s, domain)),
      nextOffset: nextOffset(rows, offset),
    }
  }
  if (cmd.action === "get_site") {
    const { url, path, offset = 0, historyOffset = 0 } = cmd.input
    const id = yield* lookup(domain, url)
    if (!id) return yield* Effect.fail(invalid("Use a site URL from this installation."))
    const site = yield* db.current(actor, id)
    if (!site) return yield* Effect.fail(missing)
    const manifest = yield* db.manifest(id, site.revision)
    if (!manifest) return yield* Effect.fail(missing)
    const history = yield* db.history(id, site.revision, historyOffset)
    const text = path ? yield* readText(manifest, path) : undefined
    // Offsets use JS string indices. Never give an agent half of a surrogate pair.
    let end = offset + 16000
    if (text !== undefined) {
      if (/[\uDC00-\uDFFF]/.test(text.charAt(offset)))
        return yield* Effect.fail(
          invalid("Offset splits a Unicode character. Use the returned nextOffset."),
        )
      if (/[\uDC00-\uDFFF]/.test(text.charAt(end))) end--
    }
    return {
      ...summarize(site, domain),
      files: manifest.map(({ key: _, ...f }) => f),
      history: history.slice(0, 20),
      nextHistoryOffset: nextOffset(history, historyOffset),
      ...(text === undefined
        ? {}
        : {
            excerpt: {
              text: text.slice(offset, end),
              nextOffset: text.length > end ? end : null,
            },
          }),
    }
  }
  const digest = yield* Effect.promise(() => sha256(new TextEncoder().encode(JSON.stringify(cmd))))
  const op = { actor, requestId: cmd.input.requestId, digest }
  const prior = yield* db.replay(op)
  if (prior) return { ...prior, url: siteUrl(domain, prior.id) }
  const commit = (site: Site, content?: { manifest: readonly Asset[]; prefix?: string }) =>
    db.commit({
      ...op,
      site,
      action: cmd.action,
      receipt: { ...summarize(site, domain), requestId: op.requestId },
      ...content,
    })
  if (cmd.action === "publish_site") {
    const { content, opaque } = cmd.input
    const title = cmd.input.title.trim()
    if (!title) return yield* Effect.fail(invalid("Title required."))
    const slug = opaque
      ? ""
      : title
          .toLowerCase()
          .slice(0, 34)
          .replace(/[^a-z0-9]+/g, "-")
          .replace(/^-|-$/g, "")
    const id = (slug ? slug + "-" : "") + crypto.randomUUID().replaceAll("-", "").slice(0, 24)
    const files = typeof content === "string" ? [{ path: "index.html", text: content }] : content
    const staged = yield* buildRevision(id, [], files, false)
    return yield* commit(
      { actor, id, title, version: 1, revision: "r1", visibility: "private", archived: false },
      staged,
    )
  }
  const id = yield* lookup(domain, cmd.input.url)
  if (!id) return yield* Effect.fail(invalid("Use a site URL from this installation."))
  const current = yield* db.current(actor, id)
  if (!current) return yield* Effect.fail(missing)
  if (current.version !== cmd.input.ifVersion) {
    const raced = yield* db.replay(op)
    if (raced) return { ...raced, url: siteUrl(domain, raced.id) }
    return yield* Effect.fail(versionConflict(current))
  }
  const site = { ...current, version: current.version + 1 }
  if (cmd.action === "restore_site") {
    const manifest = yield* db.manifest(id, cmd.input.revision)
    if (!manifest) return yield* Effect.fail(missing)
    return yield* commit({ ...site, revision: "r" + site.version, archived: false }, { manifest })
  }
  if (site.archived) return yield* Effect.fail(problem("conflict", "Restore the archived site first."))
  if (cmd.action === "archive_site")
    return yield* commit({ ...site, archived: true, visibility: "private" })
  if (cmd.action === "set_visibility")
    return yield* commit({ ...site, visibility: cmd.input.visibility })
  const manifest = yield* db.manifest(id, site.revision)
  if (!manifest) return yield* Effect.fail(missing)
  const { change } = cmd.input
  let files: readonly InputFile[]
  if (change.kind === "edit") {
    if (!change.find.isWellFormed() || !change.replace.isWellFormed())
      return yield* Effect.fail(invalid("Malformed Unicode edit."))
    const text = yield* readText(manifest, change.path)
    const index = text.indexOf(change.find)
    if (index < 0 || text.lastIndexOf(change.find) !== index)
      return yield* Effect.fail(problem("conflict", "Expected exactly one match. Read the file again."))
    files = [{ path: change.path, text: text.replace(change.find, () => change.replace) }]
  } else files = change.files
  const staged = yield* buildRevision(id, manifest, files, change.kind !== "replace")
  return yield* commit({ ...site, revision: "r" + site.version }, staged)
})

export const invoke = Effect.fn("invoke")(function* (
  name: string,
  raw: unknown,
  actor: string,
  installation: Installation,
) {
  const cmd = yield* Effect.try({
    try: () => parseCommand(name, raw),
    catch: argumentError,
  })
  const result = yield* execute(cmd, actor, installation)
  return yield* S.decodeEffect(contracts[cmd.action].output, { onExcessProperty: "error" })(result).pipe(
    Effect.mapError(() => problem("unavailable", "Invalid stored result.")),
  )
})
