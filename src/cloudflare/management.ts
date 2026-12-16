import { Server } from "@modelcontextprotocol/sdk/server/index.js"
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js"
import { CfWorkerJsonSchemaValidator } from "@modelcontextprotocol/sdk/validation/cfworker"
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js"
import { Effect, Result } from "effect"
import { actions, contracts, jsonSchema, Problem } from "../core/contracts"
import { maxRequest, problem } from "../core/files"
import { invoke, type Installation } from "../core/service"
import { storage, type Storage } from "./storage"

const tools = actions.map((name) => {
  const c = contracts[name]
  const read = name === "get_site" || name === "list_sites" || name === "get_style_guide"
  return {
    name,
    description: c.description,
    inputSchema: { ...jsonSchema(c.input), type: "object" as const },
    outputSchema: { ...jsonSchema(c.output), type: "object" as const },
    annotations: {
      readOnlyHint: read,
      destructiveHint: !read && name !== "publish_site",
      idempotentHint: true,
      openWorldHint: !read,
    },
  }
})
const openapi = {
  openapi: "3.1.0",
  info: { title: "Cubb", version: "0.1.0" },
  paths: Object.fromEntries(
    tools.map((t) => [
      "/api/" + t.name,
      {
        post: {
          description: t.description,
          operationId: t.name,
          requestBody: { required: true, content: { "application/json": { schema: t.inputSchema } } },
          responses: {
            200: { description: "Success", content: { "application/json": { schema: t.outputSchema } } },
            default: {
              description: "Failure",
              content: { "application/json": { schema: jsonSchema(Problem) } },
            },
          },
        },
      },
    ]),
  ),
}
const status = {
  invalid: 400,
  not_found: 404,
  conflict: 409,
  unavailable: 503,
  unauthorized: 401,
  too_large: 413,
}
const respond = (data: unknown, status = 200) =>
  Response.json(data, { status, headers: { "Cache-Control": "no-store" } })

async function bounded(req: Request) {
  if (Number(req.headers.get("content-length")) > maxRequest) return
  const chunks: Uint8Array<ArrayBuffer>[] = []
  let size = 0
  const reader = req.body?.getReader()
  if (reader)
    while (true) {
      const chunk = await reader.read()
      if (chunk.done) break
      size += chunk.value.byteLength
      if (size > maxRequest) {
        await reader.cancel()
        return
      }
      chunks.push(new Uint8Array(chunk.value))
    }
  return new Request(req.url, { method: req.method, headers: req.headers, body: new Blob(chunks) })
}

async function input(req: Request, name: string) {
  const type = req.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase()
  if (type === "application/json") return req.json()
  if (type !== "multipart/form-data" || !(name === "publish_site" || name === "update_site"))
    throw new Error()
  const form = await req.formData()
  const meta = form.get("input")
  if (typeof meta !== "string") throw new Error()
  const args = JSON.parse(meta)
  const files = []
  for (const [field, file] of form) {
    if (field === "input") continue
    if (!field.startsWith("file:") || typeof file === "string" || files.length >= 64) throw new Error()
    const bytes = new Uint8Array(await file.arrayBuffer())
    files.push({ path: field.slice(5), base64: bytes.toBase64() })
  }
  if (name === "publish_site") return { ...args, content: files }
  const { kind, ...rest } = args
  return { ...rest, change: { kind, files } }
}

export async function manage(
  req: Request,
  path: string,
  env: Storage,
  actor: string,
  installation: Installation,
) {
  if (path === "/api/status" && req.method === "GET")
    return respond({ domain: installation.domain, authenticated: true })
  if (path === "/api/openapi.json" && req.method === "GET") return respond(openapi)
  if (req.method !== "POST") return respond(problem("invalid", "Use POST."), 405)
  const boundedRequest = await bounded(req)
  if (!boundedRequest) return respond(problem("too_large", "Request exceeds 12 MiB."), 413)
  const call = (name: string, args: unknown) =>
    Effect.runPromise(
      invoke(name, args, actor, installation).pipe(
        Effect.provide(storage(env)),
        Effect.tapError(({ code }) =>
          Effect.sync(() => {
            if (Object.hasOwn(contracts, name))
              console.warn("Cubb operation failed", { action: name, code })
          }),
        ),
        Effect.result,
      ),
    )
  if (path === "/mcp") {
    const server = new Server(
      { name: "cubb", version: "0.1.0" },
      {
        capabilities: { tools: {} },
        jsonSchemaValidator: new CfWorkerJsonSchemaValidator(),
        instructions:
          "Create static files under a site path. Use relative links like ./site.css. Bundle private pages into inline or classic scripts with local data. Google Fonts, Bunny Fonts, Fontshare and jsDelivr Fontsource are allowed. External scripts, browser storage, form submissions, eval and web workers are blocked. Optionally request get_style_guide first. For an existing link call get_site then update_site. Never publish a copy on conflict.",
      },
    )
    server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools }))
    server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
      const result = await call(params.name, params.arguments ?? {})
      if (Result.isFailure(result))
        return { isError: true, content: [{ type: "text", text: JSON.stringify(result.failure) }] }
      return {
        structuredContent: result.success,
        content: [{ type: "text", text: JSON.stringify(result.success) }],
      }
    })
    const transport = new WebStandardStreamableHTTPServerTransport({
      maxRequestBodySize: maxRequest,
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    })
    await server.connect(transport)
    const response = await transport.handleRequest(boundedRequest)
    response.headers.set("Cache-Control", "no-store")
    return response
  }
  const name = path.match(/^\/api\/([a-z_]+)$/)?.[1]
  if (!name) return respond(problem("not_found", "Unknown endpoint."), 404)
  let args: unknown
  try {
    args = await input(boundedRequest, name)
  } catch {
    return respond(problem("invalid", "Invalid JSON or multipart body."), 400)
  }
  const result = await call(name, args)
  return Result.isFailure(result)
    ? respond(result.failure, status[result.failure.code])
    : respond(result.success)
}
