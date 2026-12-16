import type { JWTVerifyGetKey } from "jose"
import { isText, validPath } from "../core/files"
import { hasSession, identity, viewerCookie, type Access } from "./auth"
import { privateHtml } from "./private-html"
import { resolveSite, type Storage } from "./storage"

const noStore = { "Cache-Control": "private, no-store", "Referrer-Policy": "no-referrer" }
export const deny = (status: number) => new Response(null, { status, headers: noStore })

// Limit shared CDN access to Fontsource packages. Never grant these hosts script or fetch access.
const fontsource =
  "https://cdn.jsdelivr.net/npm/@fontsource/ https://cdn.jsdelivr.net/npm/@fontsource-variable/"
const fontStyles = `https://fonts.googleapis.com https://fonts.bunny.net https://api.fontshare.com ${fontsource}`
const fontFiles = `https://fonts.gstatic.com https://fonts.bunny.net https://cdn.fontshare.com ${fontsource}`

// Ignore unsupported multi-range requests. A valid range outside the object gets 416.
function rangeFor(req: Request, size: number, etag: string) {
  const validator = req.headers.get("if-range")
  if (req.method !== "GET" || (validator && validator !== etag)) return
  const match = /^bytes=(\d*)-(\d*)$/i.exec(req.headers.get("range") ?? "")
  if (!match || (!match[1] && !match[2])) return
  const offset = match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2]))
  const end = match[1] && match[2] ? Math.min(size - 1, Number(match[2])) : size - 1
  if (offset > end) return null
  return { offset, length: end - offset + 1 }
}
function returnTo(url: URL, id: string) {
  const root = new URL("/" + id + "/", url.origin)
  const target = url.searchParams.get("next")
  if (!target?.startsWith(root.pathname)) return root.href
  const next = new URL(target, url.origin)
  return next.origin === url.origin && next.pathname.startsWith(root.pathname) ? next.href : root.href
}

export async function serve(
  req: Request,
  url: URL,
  id: string,
  env: Access & Storage,
  keys: JWTVerifyGetKey,
) {
  if (req.method !== "GET" && req.method !== "HEAD") return deny(405)
  if (req.headers.has("service-worker") || req.headers.get("sec-fetch-dest") === "serviceworker")
    return deny(403)
  const login = url.pathname === "/_auth"
  const root = "/" + id + "/"
  let path: string
  try {
    path = login ? "" : decodeURIComponent(url.pathname.slice(root.length))
  } catch {
    return deny(400)
  }
  const directory = !path || path.endsWith("/")
  if (directory) path += "index.html"
  if (!login && !validPath(path)) return deny(404)
  const site = await resolveSite(env, id, login ? "index.html" : path)
  if (!site) return deny(404)
  if (login) {
    const user = await identity(req, env, keys, "viewer")
    if (!user) return deny(401)
    return new Response(null, {
      status: 303,
      headers: {
        ...noStore,
        Location: returnTo(url, id),
        "Set-Cookie": await viewerCookie(env, id, user.expires),
      },
    })
  }
  const isPrivate = site.visibility !== "public"
  if (isPrivate && !(await hasSession(req, env, id))) {
    if (
      req.method !== "GET" ||
      !(
        req.headers.get("sec-fetch-mode") === "navigate" ||
        req.headers.get("accept")?.includes("text/html")
      )
    )
      return deny(401)
    const dest = new URL("/_auth", url.origin)
    dest.searchParams.set("site", id)
    dest.searchParams.set("next", (url.pathname === "/" + id ? root : url.pathname) + url.search)
    return new Response(null, { status: 302, headers: { ...noStore, Location: dest.href } })
  }
  if (url.pathname === "/" + id)
    return new Response(null, {
      status: 307,
      headers: { ...noStore, Location: url.origin + root + url.search },
    })
  const { asset } = site
  if (!asset) return deny(404)
  if (asset.path !== path) {
    if (directory) return deny(404)
    url.pathname += "/"
    return new Response(null, { status: 307, headers: { ...noStore, Location: url.href } })
  }
  const etag = '"' + asset.hash + '"'
  // A sandboxed document gets an opaque origin. Scope local assets to this site's path.
  const source = url.origin + root
  const headers = new Headers({
    "Content-Type": asset.type + (isText(asset.type) ? "; charset=utf-8" : ""),
    "Content-Security-Policy": `sandbox allow-scripts; default-src 'none'; script-src ${source} data: 'unsafe-inline' 'wasm-unsafe-eval'; style-src ${source} data: 'unsafe-inline' ${fontStyles}; img-src ${source} data: blob:; font-src ${source} data: ${fontFiles}; media-src ${source} blob:; connect-src ${source}; worker-src 'none'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'`,
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    "X-Robots-Tag": "noindex",
    "Cross-Origin-Resource-Policy":
      isPrivate || asset.type === "text/html" ? "same-origin" : "cross-origin",
    ...(!isPrivate ? { "Access-Control-Allow-Origin": "*" } : {}),
    "Cross-Origin-Opener-Policy": "same-origin",
    "Cache-Control": isPrivate ? "private, no-store" : "no-cache, must-revalidate",
    ETag: etag,
    "Accept-Ranges": "bytes",
  })
  if (isPrivate && asset.type === "text/html") {
    headers.delete("ETag")
    headers.delete("Accept-Ranges")
    if (req.method === "HEAD") return new Response(null, { headers })
    const html = await env.FILES.get(asset.key)
    if (!html) return deny(503)
    return privateHtml(
      new Response(html.body as unknown as ReadableStream, { headers }),
      url,
      root,
      site.dependencies,
      env.FILES,
    )
  }
  if (req.headers.get("If-None-Match") === headers.get("ETag"))
    return new Response(null, { status: 304, headers })
  const range = rangeFor(req, asset.size, etag)
  if (range === null)
    return new Response(null, {
      status: 416,
      headers: { ...noStore, "Content-Range": "bytes */" + asset.size },
    })
  if (range)
    headers.set(
      "Content-Range",
      `bytes ${range.offset}-${range.offset + range.length - 1}/${asset.size}`,
    )
  headers.set("Content-Length", String(range?.length ?? asset.size))
  if (req.method === "HEAD") return new Response(null, { headers })
  const blob = await env.FILES.get(asset.key, range ? { range } : {})
  if (!blob) return deny(503)
  return new Response(blob.body as unknown as ReadableStream, { status: range ? 206 : 200, headers })
}
