import type { R2Bucket, Response as WorkerResponse } from "@cloudflare/workers-types"
import type { Asset } from "../core/contracts"
import { maxUpload } from "../core/files"

declare const HTMLRewriter: typeof import("@cloudflare/workers-types").HTMLRewriter

// A sandboxed page has an opaque origin. Deliver its dependencies in the authenticated
// HTML response, without exposing session tokens or relying on third-party cookies.
export function privateHtml(
  response: Response,
  page: URL,
  root: string,
  files: readonly Asset[],
  bucket: R2Bucket,
) {
  const manifest = new Map(files.map((file) => [file.path, file]))
  const encoded = new Map<string, string>()
  let remaining = 3 * maxUpload
  async function embed(
    raw: string,
    base: URL,
    kind: "script" | "link" | "media",
  ): Promise<string | undefined> {
    if (!raw || raw.startsWith("#") || !URL.canParse(raw, base)) return
    const url = new URL(raw, base)
    if (url.origin !== page.origin || !url.pathname.startsWith(root)) return
    let path: string
    try {
      path = decodeURIComponent(url.pathname.slice(root.length))
    } catch {
      return
    }
    const asset = manifest.get(path)
    if (!asset) return
    if (
      kind === "script"
        ? asset.type !== "text/javascript"
        : kind === "link"
          ? asset.type !== "text/css"
          : !/^(image|audio|video|font)\//.test(asset.type)
    )
      return
    let data = encoded.get(path)
    if (!data) {
      const blob = await bucket.get(asset.key)
      if (!blob) throw new Error("Missing private asset")
      let bytes = new Uint8Array(await blob.arrayBuffer())
      if (asset.type === "text/css") {
        const css = new TextDecoder().decode(bytes)
        const matches = css.matchAll(/url\(\s*(?:"([^"]*)"|'([^']*)'|([^()'"\s]+))\s*\)/gi)
        let output = "",
          start = 0
        for (const match of matches) {
          const source = match[1] ?? match[2] ?? match[3]
          if (!source) continue
          const assetUrl = await embed(source, url, "media")
          if (!assetUrl) continue
          output += css.slice(start, match.index) + "url(" + JSON.stringify(assetUrl) + ")"
          start = match.index + match[0].length
        }
        if (start) bytes = new TextEncoder().encode(output + css.slice(start))
      }
      data = "data:" + asset.type + ";base64," + bytes.toBase64()
      encoded.set(path, data)
    }
    remaining -= data.length
    if (remaining < 0) throw new Error("Private asset expansion limit exceeded")
    return data + url.hash
  }
  const rewriter = new HTMLRewriter()
  for (const [tag, attr] of [
    ["script", "src"],
    ["link", "href"],
    ["img", "src"],
    ["source", "src"],
    ["audio", "src"],
    ["video", "src"],
    ["video", "poster"],
  ] as const) {
    rewriter.on(tag + "[" + attr + "]", {
      async element(el) {
        if (tag === "link" && !el.getAttribute("rel")?.toLowerCase().split(/\s+/).includes("stylesheet"))
          return
        const raw = el.getAttribute(attr)
        if (!raw) return
        const data = await embed(raw, page, tag === "script" || tag === "link" ? tag : "media")
        if (data) el.setAttribute(attr, data)
      },
    })
  }
  return rewriter.transform(response as unknown as WorkerResponse) as unknown as Response
}
