#!/usr/bin/env bun
import { parseArgs } from "node:util"
import { basename, join, parse, resolve, sep } from "node:path"
import { lstat, readdir, readFile } from "node:fs/promises"
import { Schema as S } from "effect"
import { contracts, Problem, parseCommand, argumentError, type Action } from "./core/contracts"
import { maxUpload, problem, siteLabel, validateFiles } from "./core/files"

const usage = `cubb publish <page.html|folder> [--title title] [--opaque] [--dry-run]
cubb list [--query text] [--offset n]
cubb info <url> [--path file] [--offset n] [--history-offset n]
cubb update <url> <file.html|folder> --if-version n [--patch] [--dry-run]
cubb edit <url> --path file --find text --replace text --if-version n
cubb visibility <url> public|private --if-version n
cubb archive <url> --if-version n
cubb restore <url> r1 --if-version n
cubb style [id]
cubb auth login|status
cubb doctor

Set --profile <hostname> or CUBB_DOMAIN for all commands except local dry runs.
Use --request-id <id> to repeat an identical write. JSON on stdout.`

function invalid(message: string): never {
  throw problem("invalid", message)
}

async function collect(root: string, patch: boolean) {
  const files: { path: string; bytes: Uint8Array<ArrayBuffer> }[] = []
  let size = 0
  async function visit(name: string, path: string, depth: number) {
    if (depth > 32) invalid("Directory nesting limit exceeded.")
    const stat = await lstat(name)
    if (stat.isSymbolicLink()) invalid("Symlinks cannot be uploaded.")
    if (stat.isDirectory()) {
      for (const entry of (await readdir(name)).sort()) {
        if (entry.startsWith(".") || entry === "node_modules")
          invalid("Upload a clean output directory without hidden files or dependencies.")
        await visit(join(name, entry), path ? path + "/" + entry : entry, depth + 1)
      }
      return
    }
    if (
      !stat.isFile() ||
      (!path && basename(name).startsWith(".")) ||
      (!path && !patch && !/\.html$/i.test(name))
    )
      invalid("Expected a single HTML file or a directory.")
    size += stat.size
    if (size > maxUpload || files.length >= 64)
      throw problem("too_large", "Upload exceeds 64 files or 8 MiB.")
    files.push({ path: path || (patch ? basename(name) : "index.html"), bytes: await readFile(name) })
  }
  // lstat follows links before a slash, including the trailing slash from shell completion.
  let source = parse(root).root
  for (const part of root.slice(source.length).split(sep).slice(0, -1)) {
    source = join(source, part)
    if ((await lstat(source)).isSymbolicLink()) invalid("Symlinks cannot be uploaded.")
  }
  await visit(root, "", 0)
  const entries = validateFiles(files)
  if (!patch && !entries.some((f) => f.path === "index.html" && f.bytes.length))
    invalid("Upload must include a non-empty index.html.")
  return entries
}

type Fetch = (request: Request) => Promise<Response>
async function credential(origin: string) {
  const configured = process.env.CUBB_ACCESS_TOKEN
  if (configured && origin === "https://manage." + process.env.CUBB_DOMAIN) return configured
  if (Bun.which("cloudflared")) {
    const proc = Bun.spawn(["cloudflared", "access", "token", "--app=" + origin], {
      stdout: "pipe",
      stderr: "ignore",
      stdin: "ignore",
      timeout: 10000,
    })
    const value = (await new Response(proc.stdout).text()).trim()
    if ((await proc.exited) === 0 && value) return value
  }
  throw problem(
    "unauthorized",
    "Run cubb auth login with cloudflared, or set CUBB_DOMAIN and CUBB_ACCESS_TOKEN together.",
  )
}

function parseOptions(args: string[]) {
  const str = { type: "string" } as const
  const bool = { type: "boolean" } as const
  try {
    return parseArgs({
      args,
      allowPositionals: true,
      options: {
        profile: str,
        title: str,
        opaque: bool,
        "dry-run": bool,
        "if-version": str,
        "request-id": str,
        patch: bool,
        path: str,
        find: str,
        replace: str,
        query: str,
        offset: str,
        "history-offset": str,
        help: bool,
      },
    })
  } catch {
    invalid("Unknown option or missing value. See cubb --help.")
  }
}

export async function run(args: string[], send: Fetch = (req) => fetch(req)) {
  const { positionals, values: v } = parseOptions(args)
  const [command, a, b] = positionals
  if (v.help || !command) return { usage }
  const change = ["if-version", "request-id"]
  const commands: Record<string, [number, ...string[]]> = {
    auth: [1],
    doctor: [0],
    style: [a === undefined ? 0 : 1],
    list: [0, "query", "offset"],
    publish: [1, "title", "opaque", "dry-run", "request-id"],
    info: [1, "path", "offset", "history-offset"],
    update: [2, ...change, "patch", "dry-run"],
    edit: [1, ...change, "path", "find", "replace"],
    archive: [1, ...change],
    restore: [2, ...change],
    visibility: [2, ...change],
  }
  if (!Object.hasOwn(commands, command)) invalid(usage)
  const [arity, ...allowed] = commands[command]!
  if (positionals.length - 1 !== arity) invalid(usage)
  for (const key of Object.keys(v)) {
    if (key !== "profile" && !allowed.includes(key)) invalid(`--${key} is not valid for ${command}.`)
  }
  const domain = v.profile ?? process.env.CUBB_DOMAIN ?? ""
  if (!domain && !v["dry-run"]) invalid("Select a deployment with --profile <hostname> or CUBB_DOMAIN.")
  if (domain && !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(domain))
    invalid("Use the deployment hostname without a scheme or path.")
  const origin = domain && "https://manage." + domain
  if (command === "auth" && a === "login") {
    if (!Bun.which("cloudflared")) invalid("Install cloudflared to authenticate interactively.")
    const login = Bun.spawn(["cloudflared", "access", "login", "--quiet", origin], {
      stdout: 2,
      stderr: "inherit",
      stdin: "inherit",
    })
    if ((await login.exited) !== 0) throw problem("unauthorized", "Login failed.")
    return { domain, login: true }
  }
  if (command === "auth" && a !== "status") invalid(usage)
  async function request(path: string, body?: BodyInit) {
    const headers = new Headers({ "cf-access-token": await credential(origin) })
    if (typeof body === "string") headers.set("Content-Type", "application/json")
    const response = await send(
      new Request(origin + "/api/" + path, {
        method: body ? "POST" : "GET",
        headers,
        body,
        redirect: "manual",
        signal: AbortSignal.timeout(60000),
      }),
    )
    if ([301, 302, 303, 307, 308, 401, 403].includes(response.status))
      throw problem("unauthorized", "Access denied. Check the profile and run cubb auth login.")
    const data: unknown = await response.json()
    if (!response.ok) throw S.is(Problem)(data) ? data : problem("unavailable", "Unexpected response.")
    return data
  }
  if (command === "auth" || command === "doctor") {
    const status = S.decodeUnknownSync(
      S.Struct({ domain: S.Literal(domain), authenticated: S.Literal(true) }),
    )(await request("status"))
    if (command === "auth") return status
    await request("list_sites", "{}")
    return { ...status, registry: true, cloudflared: !!Bun.which("cloudflared") }
  }
  if (["info", "update", "edit", "archive", "restore", "visibility"].includes(command)) {
    const site = a && URL.canParse(a) ? new URL(a) : undefined
    if (!site || !siteLabel(site, domain || site.hostname)) invalid("Site and deployment must match.")
  }
  const requestId = v["request-id"] ?? crypto.randomUUID()
  const write = { url: a, requestId, ifVersion: Number(v["if-version"]) }
  const offset = Number(v.offset ?? 0)
  async function call(name: Action, input: unknown, body?: FormData) {
    let cmd
    try {
      cmd = parseCommand(name, input)
    } catch (error) {
      throw argumentError(error)
    }
    if ("requestId" in cmd.input) console.error(JSON.stringify({ requestId: cmd.input.requestId }))
    const data = await request(name, body ?? JSON.stringify(cmd.input))
    return S.decodeUnknownSync(contracts[name].output)(data)
  }
  switch (command) {
    case "style":
      return call("get_style_guide", a ? { id: a } : {})
    case "list":
      return call("list_sites", { offset, ...(v.query ? { query: v.query } : {}) })
    case "info":
      return call("get_site", {
        url: a,
        offset,
        historyOffset: Number(v["history-offset"] ?? 0),
        ...(v.path ? { path: v.path } : {}),
      })
    case "edit":
      return call("update_site", {
        ...write,
        change: { kind: "edit", path: v.path, find: v.find, replace: v.replace },
      })
    case "visibility":
      return call("set_visibility", { ...write, visibility: b })
    case "archive":
      return call("archive_site", write)
    case "restore":
      return call("restore_site", { ...write, revision: b })
    case "publish":
    case "update": {
      const root = command === "publish" ? a : b
      if (!root) invalid(usage)
      const entries = await collect(root, !!v.patch).catch((error: unknown) => {
        if (S.is(Problem)(error)) throw error
        invalid("Cannot read the upload. Check the local path and permissions.")
      })
      const kind = v.patch ? "patch" : "replace"
      if (v["dry-run"])
        return {
          domain: domain || null,
          mode: command === "publish" ? "private" : kind,
          files: entries.map((f) => ({ path: f.path, size: f.bytes.length, type: f.type })),
        }
      const body = new FormData()
      const files = entries.map((f) => {
        body.append("file:" + f.path, new Blob([f.bytes]), basename(f.path))
        return { path: f.path, base64: "" }
      })
      if (command === "publish") {
        const meta = {
          requestId,
          title: v.title ?? basename(resolve(root)).replace(/\.html$/i, ""),
          opaque: !!v.opaque,
        }
        body.append("input", JSON.stringify(meta))
        return call("publish_site", { ...meta, content: files }, body)
      }
      body.append("input", JSON.stringify({ ...write, kind }))
      return call("update_site", { ...write, change: { kind, files } }, body)
    }
    default:
      invalid(usage)
  }
}
if (import.meta.main) {
  try {
    console.log(JSON.stringify(await run(process.argv.slice(2))))
  } catch (error) {
    const result = S.is(Problem)(error)
      ? error
      : problem(
          "unavailable",
          "Check connectivity. If a write was sent, retry with its original request ID.",
        )
    console.log(JSON.stringify({ error: result }))
    process.exitCode = 1
  }
}
