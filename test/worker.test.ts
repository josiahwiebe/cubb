import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync, readFileSync } from "node:fs"
import { beforeAll, afterAll, describe, expect, it, vi } from "vitest"
import { Miniflare, Response as MfResponse } from "miniflare"
import { exportJWK, generateKeyPair, SignJWT } from "jose"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js"
import { execFileSync, spawnSync } from "node:child_process"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { run } from "../src/cli"
import { readGuides, workerScript } from "../scripts/guides"
import { Schema } from "effect"
import { actions, contracts, type Action, type Input, Receipt } from "../src/core/contracts"

const issuer = "https://test.cloudflareaccess.com"
const domain = "cubb.test"
const origin = "https://manage." + domain
const keys = await generateKeyPair("RS256")
const publicKey = { ...(await exportJWK(keys.publicKey)), kid: "key" }
function sign(aud: string, sub = "owner", expires: string | number = "1h", iss = issuer) {
  return new SignJWT({ email: "test@example.org" })
    .setProtectedHeader({ alg: "RS256", kid: "key" })
    .setIssuer(iss)
    .setSubject(sub)
    .setAudience(aud)
    .setExpirationTime(expires)
    .sign(keys.privateKey)
}
const publisher = await sign("publisher")
const viewer = await sign("viewer", "tenant-guest")
const headers = (token: string) => ({
  "Cf-Access-Jwt-Assertion": token,
  "content-type": "application/json",
})
const requestId = () => crypto.randomUUID()
let mf: Miniflare
const privateGuide = "# Internal guide\r\n\r\nExample `code` ${literal} " + "x".repeat(15000)
async function installation(host: string, secret: string) {
  const guides = readGuides()
  if (host === domain) guides.internal = { description: "Internal guide", markdown: privateGuide }
  const worker = new Miniflare({
    modules: true,
    script: workerScript(guides),
    compatibilityDate: "2026-07-30",
    bindings: {
      DOMAIN: host,
      LEGACY_SITE: host === domain ? "demo.previous.test" : "",
      ACCESS_ISSUER: issuer,
      VIEWER_AUD: host === domain ? "viewer" : host + "-view",
      PUBLISHER_AUD: host === domain ? "publisher" : host + "-publish",
      SESSION_SECRET: secret,
    },
    d1Databases: ["DB"],
    r2Buckets: ["FILES"],
    outboundService: async (req: { url: string }) =>
      req.url === issuer + "/cdn-cgi/access/certs"
        ? MfResponse.json({ keys: [publicKey] })
        : new MfResponse(null, { status: 403 }),
  })
  const db = await worker.getD1Database("DB")
  const migration = readFileSync("migrations/0001_tack.sql", "utf8").replace(/^--.*$/gm, "")
  for (const sql of migration.split(";")) if (sql.trim()) await db.prepare(sql).run()
  return worker
}
beforeAll(async () => {
  mf = await installation(domain, requestId())
}, 30000)
afterAll(async () => {
  await mf?.dispose()
})
function api(name: string, args: unknown, token = publisher) {
  return mf.dispatchFetch(origin + "/api/" + name, {
    method: "POST",
    headers: headers(token),
    body: JSON.stringify(args),
    redirect: "manual",
  })
}
async function write(name: string, args: object) {
  const response = await api(name, { requestId: requestId(), ...args })
  const body = await response.text()
  expect(response.status, body).toBe(200)
  return JSON.parse(body) as Receipt
}
const create = (content: unknown = "<p>Before</p>") =>
  write("publish_site", { title: "Report", content })
const show = (s: Receipt, visibility = "public") =>
  write("set_visibility", { url: s.url, ifVersion: s.version, visibility })
describe("Cubb Worker", () => {
  it("checks the signing key, issuer, expiry, role, origin and host", async () => {
    expect((await api("list_sites", {})).status).toBe(200)
    for (const token of [
      "",
      viewer,
      await sign("publisher", "owner", 1),
      await sign("publisher", "owner", "1h", "https://other.test"),
      publisher + "x",
    ]) {
      expect((await api("list_sites", {}, token)).status).toBe(401)
    }
    expect(
      (
        await mf.dispatchFetch(origin + "/api/status", {
          headers: { ...headers(publisher), origin: "https://bad.cubb.test" },
        })
      ).status,
    ).toBe(403)
    expect(
      (await mf.dispatchFetch("https://other.test/api/status", { headers: headers(publisher) })).status,
    ).toBe(404)
  })
  it("keeps artifacts on paths, redirects the previous hostname and separates publishing", async () => {
    const site = await show(await create())
    expect(site.url).toBe("https://" + domain + "/" + site.id + "/")
    const old = await mf.dispatchFetch("https://demo.previous.test/nested/page.html?q=1", {
      redirect: "manual",
    })
    expect(old.status).toBe(308)
    expect(old.headers.get("location")).toBe("https://" + domain + "/demo/nested/page.html?q=1")
    const bare = await mf.dispatchFetch(site.url.slice(0, -1) + "?q=1", { redirect: "manual" })
    expect(bare.headers.get("location")).toBe(site.url + "?q=1")
    const policy = (await mf.dispatchFetch(site.url)).headers.get("content-security-policy")!
    expect(policy).toContain("sandbox allow-scripts;")
    expect(policy).not.toContain("allow-same-origin")
    expect(policy).toContain("script-src " + site.url + " ")
    expect(policy).toContain("connect-src " + site.url + ";")
    expect(
      (await mf.dispatchFetch("https://" + domain + "/api/status", { headers: headers(publisher) }))
        .status,
    ).toBe(404)
    expect((await mf.dispatchFetch("https://" + site.id + "." + domain + "/")).status).toBe(404)
    expect((await mf.dispatchFetch(site.url, { headers: { "service-worker": "script" } })).status).toBe(
      403,
    )
  })
  it("publishes privately, signs in a tenant viewer and gates all assets even after visibility changes", async () => {
    const site = await create([
      { path: "index.html", text: "hello" },
      { path: "logo.png", base64: "AQID" },
    ])
    expect(site.visibility).toBe("private")
    const { url } = site
    const nav = await mf.dispatchFetch(url + "?p=1", {
      headers: { accept: "text/html" },
      redirect: "manual",
    })
    expect(nav.status).toBe(302)
    const auth = nav.headers.get("location")!
    expect((await mf.dispatchFetch(auth, { headers: headers(publisher) })).status).toBe(401)
    const login = await mf.dispatchFetch(auth, { headers: headers(viewer), redirect: "manual" })
    expect(login.status).toBe(303)
    expect(login.headers.get("location")).toBe(url + "?p=1")
    const cookie = login.headers.get("set-cookie")!.split(";")[0]!
    const privateAsset = await mf.dispatchFetch(url + "logo.png", { headers: { cookie } })
    expect(privateAsset.headers.get("cache-control")).toContain("no-store")
    expect([...new Uint8Array(await privateAsset.arrayBuffer())]).toEqual([1, 2, 3])
    const other = await create()
    expect(new URL(other.url).hostname).toBe(new URL(url).hostname)
    const scoped = new URL(auth)
    scoped.searchParams.set("next", new URL(other.url).pathname)
    const checked = await mf.dispatchFetch(scoped.href, { headers: headers(viewer), redirect: "manual" })
    expect(checked.headers.get("location")).toBe(url)
    expect(privateAsset.headers.has("access-control-allow-origin")).toBe(false)
    expect((await mf.dispatchFetch(other.url, { headers: { cookie } })).status).toBe(401)
    const published = await show(site)
    expect(published.url).toBe(url)
    const page = await mf.dispatchFetch(url)
    expect(await page.text()).toBe("hello")
    const etag = page.headers.get("etag")!
    expect((await mf.dispatchFetch(url, { headers: { "if-none-match": etag } })).status).toBe(304)
    await show(published, "private")
    for (const path of ["", "logo.png"])
      for (const method of ["GET", "HEAD"]) {
        expect(
          (await mf.dispatchFetch(url + path, { method, headers: { "if-none-match": etag } })).status,
        ).toBe(401)
      }
  })
  it("delivers the private page's own assets without any subresource cookies", async () => {
    const script = 'document.querySelector("p").textContent="Script loaded"'
    const css = "body{color:rgb(24, 60, 95);background-image:url(../dot.png)}"
    const html =
      '<!doctype html><link rel="stylesheet" href="./css/theme.css"><p>Waiting</p><img src="./dot.png"><script src="./site.js"></script>'
    const site = await create([
      { path: "index.html", text: html },
      { path: "site.js", text: script },
      { path: "css/theme.css", text: css },
      {
        path: "dot.png",
        base64:
          "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M/wHwAF/gL+QzyFugAAAABJRU5ErkJggg==",
      },
    ])
    const nav = await mf.dispatchFetch(site.url, {
      headers: { accept: "text/html" },
      redirect: "manual",
    })
    const login = await mf.dispatchFetch(nav.headers.get("location")!, {
      headers: headers(viewer),
      redirect: "manual",
    })
    const cookie = login.headers.get("set-cookie")!.split(";")[0]!
    const page = await mf.dispatchFetch(site.url, { headers: { cookie } })
    expect(page.status).toBe(200)
    const body = await page.text()
    expect(body).toContain("data:text/javascript;base64," + Buffer.from(script).toString("base64"))
    expect(body).toContain("data:image/png;base64,")
    const sheet = body.match(/data:text\/css;base64,([^"]+)/)?.[1]
    expect(Buffer.from(sheet!, "base64").toString()).toContain("data:image/png;base64,")
    expect(body).not.toContain(cookie)
    expect(page.headers.get("cache-control")).toContain("no-store")
    expect((await mf.dispatchFetch(site.url + "site.js")).status).toBe(401)
    await show(site)
    expect(await (await mf.dispatchFetch(site.url)).text()).toBe(html)
  })
  it("allows hosted font CSS and files without opening scripts or fetch on either audience", async () => {
    const google = "https://fonts.googleapis.com/css2?family=Inter"
    const html = `<link rel="stylesheet" href="${google}">`
    const site = await create([{ path: "index.html", text: html }])
    const login = await mf.dispatchFetch("https://" + domain + "/_auth?site=" + site.id, {
      headers: headers(viewer),
      redirect: "manual",
    })
    const cookie = login.headers.get("set-cookie")!.split(";")[0]!
    const privatePage = await mf.dispatchFetch(site.url, { headers: { cookie } })
    await show(site)
    const publicPage = await mf.dispatchFetch(site.url)
    for (const page of [privatePage, publicPage]) {
      expect(await page.text()).toContain(google)
      expect(page.headers.get("referrer-policy")).toBe("no-referrer")
      const policy = page.headers.get("content-security-policy")!.split("; ")
      const directive = (name: string) =>
        policy
          .find((d) => d.startsWith(name + " "))!
          .split(" ")
          .slice(1)
      const shared = [
        "https://fonts.bunny.net",
        "https://cdn.jsdelivr.net/npm/@fontsource/",
        "https://cdn.jsdelivr.net/npm/@fontsource-variable/",
      ]
      expect(directive("style-src").sort()).toEqual(
        [
          site.url,
          "data:",
          "'unsafe-inline'",
          "https://fonts.googleapis.com",
          "https://api.fontshare.com",
          ...shared,
        ].sort(),
      )
      expect(directive("font-src").sort()).toEqual(
        [site.url, "data:", "https://fonts.gstatic.com", "https://cdn.fontshare.com", ...shared].sort(),
      )
      expect(directive("script-src")).toEqual([
        site.url,
        "data:",
        "'unsafe-inline'",
        "'wasm-unsafe-eval'",
      ])
      expect(directive("connect-src")).toEqual([site.url])
    }
  })
  it("checks visibility before directory redirects and byte ranges", async () => {
    const site = await create([
      { path: "index.html", text: "home" },
      { path: "docs/index.html", text: "subpage" },
      { path: "clip.mp4", base64: "AQIDBAU=" },
    ])
    const { url } = site
    const docs = () => mf.dispatchFetch(url + "docs?q=1", { redirect: "manual" })
    const clip = (range: string, extra = {}) =>
      mf.dispatchFetch(url + "clip.mp4", { headers: { range, ...extra } })
    expect((await docs()).status).toBe(401)
    expect((await clip("bytes=0-1")).status).toBe(401)
    const published = await show(site)
    const redirect = await docs()
    expect(redirect.status).toBe(307)
    expect(redirect.headers.get("location")).toBe(url + "docs/?q=1")
    expect(await (await mf.dispatchFetch(url + "docs/")).text()).toBe("subpage")
    const chunk = await clip("bytes=1-2")
    expect(chunk.status).toBe(206)
    expect(chunk.headers.get("content-range")).toBe("bytes 1-2/5")
    expect([...new Uint8Array(await chunk.arrayBuffer())]).toEqual([2, 3])
    expect([...new Uint8Array(await (await clip("bytes=-2")).arrayBuffer())]).toEqual([4, 5])
    expect((await clip("bytes=5-")).status).toBe(416)
    expect((await clip("bytes=1-", { "if-range": '"old"' })).status).toBe(200)
    expect(
      (await mf.dispatchFetch(url, { method: "HEAD" })).headers.get("content-security-policy"),
    ).toContain("'wasm-unsafe-eval'")
    await show(published, "private")
    expect((await clip("bytes=0-1")).status).toBe(401)
    expect((await docs()).status).toBe(401)
  })
  it("limits viewer sessions to five minutes and keeps login redirects on the site", async () => {
    const { url, id } = await create()
    const auth = "https://" + domain + "/_auth?site=" + id
    for (const next of ["//outside.test/path", "/\\outside.test", "https://outside.test/", "/_auth"]) {
      const res = await mf.dispatchFetch(auth + "&next=" + encodeURIComponent(next), {
        headers: headers(viewer),
        redirect: "manual",
      })
      expect(new URL(res.headers.get("location")!, url).href).toBe(url)
      expect(res.headers.get("set-cookie")).toContain(
        "Max-Age=300; Path=/" + id + "/; HttpOnly; Secure; SameSite=Lax",
      )
    }
    const short = await sign("viewer", "guest", "60s")
    const login = await mf.dispatchFetch(auth, { headers: headers(short), redirect: "manual" })
    const cookie = login.headers.get("set-cookie")!
    expect(Number(cookie.match(/Max-Age=(\d+)/)?.[1])).toBeLessThanOrEqual(60)
    expect(
      (await mf.dispatchFetch(url, { headers: { cookie: cookie.split(";")[0] + "changed" } })).status,
    ).toBe(401)
  })
  it("discovers and calls tools through the official Streamable HTTP MCP client", async () => {
    const client = new Client({ name: "fixture", version: "1" })
    const transport = new StreamableHTTPClientTransport(new URL(origin + "/mcp"), {
      fetch: async (input, init) => {
        const req = new Request(input, init)
        req.headers.set("Cf-Access-Jwt-Assertion", publisher)
        const result = await mf.dispatchFetch(req.url, {
          method: req.method,
          headers: Object.fromEntries(req.headers),
          body: req.body ? await req.text() : undefined,
        })
        return new Response((await result.text()) || null, {
          status: result.status,
          headers: Object.fromEntries(result.headers),
        })
      },
    })
    try {
      await client.connect(transport)
      const { tools } = await client.listTools()
      expect(tools.map((t) => t.name)).toEqual(actions)
      expect(tools.find((t) => t.name === "publish_site")?.description).toContain("Google Fonts")
      expect(client.getInstructions()).toContain("Bunny Fonts")
      async function call<K extends Action>(name: K, input: Input<K>) {
        const reply = await client.callTool({ name, arguments: input })
        expect(reply.isError).not.toBe(true)
        return Schema.decodeUnknownSync(contracts[name].output)(reply.structuredContent)
      }
      expect(await call("get_style_guide", { id: "report" })).toMatchObject({ id: "report" })
      expect(
        await call("publish_site", {
          title: "Large inline upload",
          content: "x".repeat(4 * 1024 * 1024 + 1),
          requestId: requestId(),
        }),
      ).toMatchObject({ visibility: "private" })
      const { url } = Schema.decodeUnknownSync(Receipt)(
        await call("publish_site", {
          title: "MCP test",
          content: "<p>Before</p>",
          requestId: requestId(),
        }),
      )
      expect(await call("list_sites", { query: "MCP test" })).toMatchObject({ sites: [{ url }] })
      expect(await call("get_site", { url, path: "index.html" })).toMatchObject({
        excerpt: { text: "<p>Before</p>" },
      })
      expect(
        await call("update_site", {
          url,
          requestId: requestId(),
          ifVersion: 1,
          change: { kind: "edit", path: "index.html", find: "Before", replace: "After" },
        }),
      ).toMatchObject({ url, version: 2 })
      await call("set_visibility", { url, requestId: requestId(), ifVersion: 2, visibility: "public" })
      expect(await (await mf.dispatchFetch(url)).text()).toBe("<p>After</p>")
      await call("archive_site", { url, requestId: requestId(), ifVersion: 3 })
      expect((await mf.dispatchFetch(url)).status).toBe(404)
      expect(
        await call("restore_site", { url, requestId: requestId(), ifVersion: 4, revision: "r1" }),
      ).toMatchObject({ url, archived: false, visibility: "private" })
    } finally {
      await client.close()
    }
  })
})

describe("live changes and recovery", () => {
  it("points to invalid fields without echoing page content", async () => {
    const response = await api("publish_site", {
      title: "example",
      requestId: "short",
      content: "confidential",
    })
    expect(response.status).toBe(400)
    const body = await response.text()
    expect(body).toContain("requestId")
    expect(body).not.toContain("confidential")
    expect((await api("list_sites", { query: "" })).status).toBe(200)
  })
  it("replays requests and refuses conflicting retries", async () => {
    const input = { requestId: requestId(), title: "Unique report", content: "hello" }
    const [a, b] = await Promise.all([write("publish_site", input), write("publish_site", input)])
    expect(a).toEqual(b)
    const { url } = a
    const update = { requestId: requestId(), url, ifVersion: 1, visibility: "public" }
    const first = await write("set_visibility", update)
    expect(await write("set_visibility", update)).toEqual(first)
    expect((await api("set_visibility", { ...update, visibility: "private" })).status).toBe(409)
    const list = await api("list_sites", { query: "Unique report" })
    expect(await list.json()).toMatchObject({ sites: [{ url, version: 2 }], nextOffset: null })
  })
  it("allows exactly one concurrent edit and rejects stale private edits", async () => {
    const { url } = await create()
    const update = {
      url,
      ifVersion: 1,
      change: { kind: "replace", files: [{ path: "index.html", text: "private update" }] },
    }
    const edits = await Promise.all(
      [1, 2].map(() => api("update_site", { ...update, requestId: requestId() })),
    )
    expect(edits.map((r) => r.status).sort()).toEqual([200, 409])
    expect(await edits.find((r) => r.status === 409)!.json()).toMatchObject({
      message: expect.stringContaining("version 2 is private"),
    })
    await write("set_visibility", { url, ifVersion: 2, visibility: "public" })
    expect((await api("update_site", { ...update, ifVersion: 2, requestId: requestId() })).status).toBe(
      409,
    )
    expect(await (await mf.dispatchFetch(url)).text()).toBe("private update")
    expect((await api("get_site", { url }, await sign("publisher", "different"))).status).toBe(404)
    expect((await api("get_site", { url: "https://site.foreign.test/" })).status).toBe(400)
  })
  it("preserves whole Unicode characters across excerpt pages and exact edits", async () => {
    const prefix = "a".repeat(15999)
    const { url } = await create(prefix + "🌲end")
    const path = "index.html"
    const page = (offset: number) => api("get_site", { url, path, offset })
    expect(await (await page(0)).json()).toMatchObject({ excerpt: { text: prefix, nextOffset: 15999 } })
    expect(await (await page(15999)).json()).toMatchObject({
      excerpt: { text: "🌲end", nextOffset: null },
    })
    expect((await page(16000)).status).toBe(400)
    const edit = (find: string, replace: string) =>
      api("update_site", {
        url,
        requestId: requestId(),
        ifVersion: 1,
        change: { kind: "edit", path, find, replace },
      })
    expect((await edit("\ud83c", "Hello")).status).toBe(400)
    expect((await edit("end", "\ud83c")).status).toBe(400)
    expect(
      (await api("publish_site", { title: "Invalid", content: "\ud83c", requestId: requestId() }))
        .status,
    ).toBe(400)
    expect((await edit(prefix, "Hello")).status).toBe(200)
    expect(await (await page(0)).json()).toMatchObject({ excerpt: { text: "Hello🌲end" } })
  })
  it("bounds history to the revision selected for this read", async () => {
    const { id, url } = await create()
    const db = await mf.getD1Database("DB")
    // Simulate a newer revision appearing after the reader has selected r1.
    await db
      .prepare(`INSERT INTO revisions
      SELECT site,'r2',manifest,created+1 FROM revisions WHERE site=? AND revision='r1'`)
      .bind(id)
      .run()
    expect(await (await api("get_site", { url })).json()).toMatchObject({
      revision: "r1",
      history: [{ revision: "r1" }],
    })
  })
  it("patches, replaces, restores and archives at one URL", async () => {
    const site = await create([
      { path: "index.html", text: "first" },
      { path: "nested/index.html", text: "nested" },
    ])
    const { url } = site
    await show(site)
    const change = (ifVersion: number, kind: string, text: string) =>
      write("update_site", { url, ifVersion, change: { kind, files: [{ path: "index.html", text }] } })
    await change(2, "patch", "second")
    expect(await (await mf.dispatchFetch(url + "nested/")).text()).toBe("nested")
    await change(3, "replace", "third")
    expect((await mf.dispatchFetch(url + "nested/")).status).toBe(404)
    expect(await write("restore_site", { url, ifVersion: 4, revision: "r1" })).toMatchObject({
      url,
      revision: "r5",
      visibility: "public",
    })
    expect(await (await mf.dispatchFetch(url)).text()).toBe("first")
    await write("archive_site", { url, ifVersion: 5 })
    expect((await mf.dispatchFetch(url)).status).toBe(404)
    expect((await mf.dispatchFetch(url + "nested/")).status).toBe(404)
    expect(
      (await api("set_visibility", { url, ifVersion: 6, requestId: requestId(), visibility: "public" }))
        .status,
    ).toBe(409)
    expect(await write("restore_site", { url, ifVersion: 6, revision: "r3" })).toMatchObject({
      url,
      visibility: "private",
      archived: false,
    })
    const info = await api("get_site", { url, path: "index.html" })
    expect(await info.json()).toMatchObject({
      version: 7,
      excerpt: { text: "second", nextOffset: null },
    })
  })
  it("rejects invalid files and ambiguous edits before publishing", async () => {
    const first = { path: "index.html", text: "page" }
    for (const path of [
      "index.html",
      "../x.js",
      ".env",
      "_auth/test.html",
      "cdn-cgi/access.html",
      "a%2fb.js",
      "x.exe",
      "/abs.css",
      "a\\b.js",
    ]) {
      const res = await api("publish_site", {
        title: "x",
        content: [first, { path, text: "no" }],
        requestId: requestId(),
      })
      expect(res.status, path).toBe(400)
    }
    for (const content of ["-----BEGIN PRIVATE KEY-----", "", [{ path: "style.css", text: "test" }]]) {
      expect((await api("publish_site", { title: "Bad", content, requestId: requestId() })).status).toBe(
        400,
      )
    }
    const site = await create("foo foo")
    const { url } = await show(site)
    for (const find of ["foo", "bar"]) {
      const res = await api("update_site", {
        url,
        ifVersion: 2,
        requestId: requestId(),
        change: { kind: "edit", path: "index.html", find, replace: "bad" },
      })
      expect(res.status).toBe(409)
    }
    expect(await (await mf.dispatchFetch(url)).text()).toBe("foo foo")
    expect((await mf.dispatchFetch(url, { headers: { "service-worker": "script" } })).status).toBe(403)
  })
  it("exposes matching API schemas and bounded private style guides", async () => {
    const doc = await mf.dispatchFetch(origin + "/api/openapi.json", { headers: headers(publisher) })
    const spec = (await doc.json()) as { paths: Record<string, unknown> }
    expect(Object.keys(spec.paths)).toEqual(actions.map((a) => "/api/" + a))
    expect((await api("get_style_guide", {}, viewer)).status).toBe(401)
    expect(await (await api("get_style_guide", {})).json()).toMatchObject({
      id: "base",
      guides: expect.arrayContaining([{ id: "report", description: "Reports and comparisons" }]),
    })
    expect((await api("get_style_guide", { id: "../.env" })).status).toBe(404)
    const html = "<h1>untouched</h1>\r\n"
    const before = await show(await create(html))
    await api("get_style_guide", { id: "explainer" })
    const after = await show(await create(html))
    for (const { url } of [before, after]) expect(await (await mf.dispatchFetch(url)).text()).toBe(html)
  })
  it("sweeps abandoned objects but leaves new attempts and live data alone", async () => {
    const db = await mf.getD1Database("DB")
    const bucket = await mf.getR2Bucket("FILES")
    const site = await show(await create("retained"))
    await bucket.put("stale/1", "aborted")
    await bucket.put("active/1", "uploading")
    await db.prepare("INSERT INTO uploads VALUES ('stale/',1), ('active/',unixepoch())").run()
    await (await mf.getWorker()).scheduled({ cron: "17 * * * *" })
    expect(await bucket.get("stale/1")).toBeNull()
    expect(await bucket.get("active/1")).not.toBeNull()
    expect(await (await mf.dispatchFetch(site.url)).text()).toBe("retained")
  })
})

it("keeps dry runs local and requires a deployment before connecting", async () => {
  const folder = mkdtempSync(join(tmpdir(), "cubb-profile-"))
  const send = vi.fn(async () => new Response(null, { status: 500 }))
  vi.stubEnv("CUBB_DOMAIN", undefined)
  try {
    writeFileSync(join(folder, "index.html"), "Hello")
    const url = "https://cubb.example.org/demo/"
    for (const args of [
      ["publish", folder],
      ["update", url, folder, "--if-version", "1"],
      ["info", url],
      ["auth", "login"],
      ["doctor"],
    ]) {
      await expect(run(args, send)).rejects.toMatchObject({
        code: "invalid",
        message: expect.stringContaining("CUBB_DOMAIN"),
      })
    }
    await expect(run(["publish", folder, "--dry-run"], send)).resolves.toMatchObject({
      domain: null,
      mode: "private",
    })
    await expect(run(["update", url, folder, "--dry-run"], send)).resolves.toMatchObject({
      domain: null,
      mode: "replace",
    })
    await expect(
      run(["publish", folder, "--dry-run", "--profile", "cubb.example.org"], send),
    ).resolves.toMatchObject({ domain: "cubb.example.org" })
    expect(send).not.toHaveBeenCalled()
  } finally {
    vi.unstubAllEnvs()
    rmSync(folder, { recursive: true, force: true })
  }
})

it("distinguishes local CLI mistakes from writes with unknown outcomes", () => {
  const folder = mkdtempSync(join(tmpdir(), "cubb-local-"))
  try {
    for (const args of [
      ["publish", folder + "/missing.html"],
      ["publish", folder, "--unknown"],
      ["publish", folder, "--if-version", "1"],
    ]) {
      const result = spawnSync("dist/cubb", [...args, "--profile", domain], { encoding: "utf8" })
      expect(result.status).toBe(1)
      expect(JSON.parse(result.stdout)).toMatchObject({ error: { code: "invalid" } })
      expect(result.stderr).not.toContain("requestId")
    }
    writeFileSync(join(folder, "index.html"), Buffer.alloc(8 * 1024 * 1024 + 1))
    const result = spawnSync("dist/cubb", ["publish", folder, "--dry-run"], { encoding: "utf8" })
    expect(JSON.parse(result.stdout)).toMatchObject({ error: { code: "too_large" } })
  } finally {
    rmSync(folder, { recursive: true, force: true })
  }
})
it("refuses symlinks in upload roots and parent directories", async () => {
  const folder = mkdtempSync(join(tmpdir(), "cubb-links-"))
  const link = join(folder, "link")
  const site = join(folder, "site")
  try {
    mkdirSync(site)
    writeFileSync(join(site, "index.html"), "Hello")
    symlinkSync(site, link)
    for (const root of [link, link + "/", link + "/.", link + "//index.html"]) {
      await expect(run(["publish", root, "--dry-run"])).rejects.toMatchObject({ code: "invalid" })
    }
  } finally {
    rmSync(folder, { recursive: true, force: true })
  }
})

it("runs CLI dry-run, multipart upload and edit against the Worker", async () => {
  const folder = mkdtempSync(join(tmpdir(), "cubb-cli-"))
  const send = async (req: Request) => {
    expect(req.headers.get("cf-access-token")).toBe(publisher)
    req.headers.delete("cf-access-token")
    req.headers.set("Cf-Access-Jwt-Assertion", publisher)
    const res = await mf.dispatchFetch(req.url, {
      method: req.method,
      headers: Object.fromEntries(req.headers),
      body: req.body ? new Uint8Array(await req.arrayBuffer()) : undefined,
    })
    return new Response(await res.text(), { status: res.status })
  }
  vi.stubEnv("CUBB_DOMAIN", domain)
  vi.stubEnv("CUBB_ACCESS_TOKEN", publisher)
  try {
    writeFileSync(join(folder, "index.html"), "<h1>Hi</h1>")
    writeFileSync(join(folder, "photo.png"), new Uint8Array([0, 255, 0]))
    expect(await run(["publish", folder, "--dry-run"], send)).toMatchObject({ mode: "private" })
    const dry = JSON.parse(
      execFileSync("dist/cubb", ["publish", folder, "--dry-run"], { encoding: "utf8" }),
    )
    expect(dry.files.map((file: { path: string }) => file.path)).toEqual(["index.html", "photo.png"])
    const start = performance.now()
    const first = (await run(["publish", folder, "--opaque", "--title", "Internal"], send)) as Receipt
    expect(first.url).not.toContain("internal")
    await run(["visibility", first.url, "public", "--if-version", "1"], send)
    expect(await (await mf.dispatchFetch(first.url)).text()).toBe("<h1>Hi</h1>")
    console.log("Local CLI create + make public + first GET (ms)", Math.round(performance.now() - start))
    expect([
      ...new Uint8Array(await (await mf.dispatchFetch(first.url + "photo.png")).arrayBuffer()),
    ]).toEqual([0, 255, 0])
    await run(
      [
        "edit",
        first.url,
        "--path",
        "index.html",
        "--find",
        "Hi",
        "--replace",
        "Hello",
        "--if-version",
        "2",
      ],
      send,
    )
    expect(await (await mf.dispatchFetch(first.url)).text()).toBe("<h1>Hello</h1>")
    symlinkSync(folder, join(folder, "link"))
    await expect(run(["publish", folder, "--dry-run"], send)).rejects.toMatchObject({ code: "invalid" })
    await expect(run(["info", first.url, "--profile", "another.test"], send)).rejects.toMatchObject({
      code: "invalid",
    })
  } finally {
    vi.unstubAllEnvs()
    rmSync(folder, { recursive: true, force: true })
  }
})

it("loads a large private guide, validates its name and keeps it out of build outputs", () => {
  const folder = mkdtempSync(join(tmpdir(), "cubb-guides-"))
  try {
    writeFileSync(join(folder, "internal.md"), privateGuide)
    const guides = readGuides(folder)
    expect(guides.internal).toEqual({ description: "Internal guide", markdown: privateGuide })
    expect(workerScript(guides)).toContain(JSON.stringify(privateGuide))
    for (const file of ["dist/worker.js", "dist/cubb"])
      expect(readFileSync(file, "utf8")).not.toContain("Internal guide")
    writeFileSync(join(folder, "Invalid.md"), privateGuide)
    expect(() => readGuides(folder)).toThrow("Invalid guide file")
  } finally {
    rmSync(folder, { recursive: true, force: true })
  }
})
it("keeps content, client credentials and private guides separate between installations", async () => {
  const second = await installation("other.test", requestId())
  try {
    const otherToken = await sign("other.test-publish")
    function other(name: string, args: object, token = otherToken) {
      return second.dispatchFetch("https://manage.other.test/api/" + name, {
        headers: headers(token),
        body: JSON.stringify(args),
        method: "POST",
      })
    }
    expect(await (await api("get_style_guide", { id: "internal" })).json()).toMatchObject({
      markdown: privateGuide,
    })
    expect((await other("get_style_guide", { id: "internal" })).status).toBe(404)
    expect((await other("list_sites", {}, publisher)).status).toBe(401)
    expect((await api("list_sites", {}, otherToken)).status).toBe(401)
    const original = await create("same fixture")
    const secondSite = (await (
      await other("publish_site", { content: "same fixture", title: "Report", requestId: requestId() })
    ).json()) as Receipt
    expect(secondSite.url).toBe("https://other.test/" + secondSite.id + "/")
    expect((await other("get_site", { url: original.url })).status).toBe(400)
    expect((await second.dispatchFetch(original.url)).status).toBe(404)
  } finally {
    await second.dispose()
  }
}, 20000)

it("reports the new audience when visibility changes during staging", async () => {
  const { url } = await create("original")
  const db = await mf.getD1Database("DB")
  await db
    .prepare(`CREATE TRIGGER change_audience AFTER INSERT ON uploads BEGIN
    UPDATE sites SET version=version+1,visibility='public'
    WHERE id=substr(NEW.prefix,1,instr(NEW.prefix,'/')-1); END`)
    .run()
  try {
    const response = await api("update_site", {
      requestId: requestId(),
      url,
      ifVersion: 1,
      change: { kind: "replace", files: [{ path: "index.html", text: "private draft" }] },
    })
    expect(response.status).toBe(409)
    expect(await response.json()).toMatchObject({
      message: expect.stringContaining("version 2 is public"),
    })
    expect(await (await mf.dispatchFetch(url)).text()).toBe("original")
  } finally {
    await db.prepare("DROP TRIGGER change_audience").run()
  }
})

it("keeps the live revision on a failed commit and can retry the same operation", async () => {
  const site = await show(await create("original"))
  const db = await mf.getD1Database("DB")
  const update = {
    requestId: requestId(),
    url: site.url,
    ifVersion: 2,
    change: { kind: "replace", files: [{ path: "index.html", text: "replacement" }] },
  }
  await db
    .prepare(
      "CREATE TRIGGER interrupt BEFORE INSERT ON revisions BEGIN SELECT RAISE(ABORT,'fixture interruption'); END",
    )
    .run()
  try {
    expect((await api("update_site", update)).status).toBe(503)
    expect(await (await mf.dispatchFetch(site.url)).text()).toBe("original")
    expect(await (await api("get_site", { url: site.url })).json()).toMatchObject({
      version: 2,
      revision: "r1",
    })
    expect(
      await db
        .prepare("SELECT COUNT(*) AS n FROM uploads WHERE prefix LIKE ?")
        .bind(site.id + "/%")
        .first("n"),
    ).toBe(1)
  } finally {
    await db.prepare("DROP TRIGGER interrupt").run()
  }
  expect(await write("update_site", update)).toMatchObject({ version: 3 })
  expect(await (await mf.dispatchFetch(site.url)).text()).toBe("replacement")
})

it("supports a full 8 MiB multipart site and rejects larger payloads", async () => {
  const form = new FormData()
  const size = 8 * 1024 * 1024
  form.append("input", JSON.stringify({ requestId: requestId(), title: "Large" }))
  form.append("file:index.html", new Blob(["a"]), "index.html")
  form.append("file:image.png", new Blob([new Uint8Array(size - 1)]), "image.png")
  const req = new Request(origin + "/api/publish_site", { method: "POST", body: form })
  const res = await mf.dispatchFetch(req.url, {
    method: "POST",
    headers: { ...headers(publisher), "content-type": req.headers.get("content-type")! },
    body: new Uint8Array(await req.arrayBuffer()),
  })
  expect(res.status).toBe(200)
  const site = (await res.json()) as Receipt
  const oversized = await api("update_site", {
    url: site.url,
    ifVersion: 1,
    requestId: requestId(),
    change: { kind: "patch", files: [{ path: "index.html", text: "aa" }] },
  })
  expect(oversized.status).toBe(413)
}, 20000)
