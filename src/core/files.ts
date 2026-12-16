import type { InputFile, Problem } from "./contracts"

export const maxUpload = 8 * 1024 * 1024
export const maxRequest = 12 * 1024 * 1024
const types: Record<string, string> = {
  html: "text/html",
  css: "text/css",
  js: "text/javascript",
  mjs: "text/javascript",
  json: "application/json",
  svg: "image/svg+xml",
  png: "image/png",
  gif: "image/gif",
  webp: "image/webp",
  avif: "image/avif",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  ico: "image/x-icon",
  woff: "font/woff",
  woff2: "font/woff2",
  ttf: "font/ttf",
  otf: "font/otf",
  txt: "text/plain",
  csv: "text/csv",
  pdf: "application/pdf",
  mp3: "audio/mpeg",
  mp4: "video/mp4",
  webm: "video/webm",
  wasm: "application/wasm",
}
export const isText = (type: string) =>
  type.startsWith("text/") || ["image/svg+xml", "application/json"].includes(type)
export function validPath(path: string) {
  return (
    path.length <= 240 &&
    path.normalize("NFC") === path &&
    !/^(_auth|cdn-cgi)(\/|$)/i.test(path) &&
    path
      .split("/")
      .every((part) => /^[\p{L}\p{N}_@-][\p{L}\p{N}_@. +~-]*$/u.test(part) && !/[. ]$/.test(part))
  )
}
export function problem(code: Problem["code"], message: string): Problem {
  return { code, message }
}
type UploadFile = InputFile | { path: string; bytes: Uint8Array<ArrayBuffer> }
export function validateFiles(files: readonly UploadFile[]) {
  if (!files.length || files.length > 64) throw problem("invalid", "Supply 1–64 files.")
  const seen = new Set<string>()
  let total = 0
  return files.map((file) => {
    const { path } = file
    const ext = path.slice(path.lastIndexOf(".") + 1).toLowerCase()
    const type = Object.hasOwn(types, ext) ? types[ext] : undefined
    if (!validPath(path) || !path.split("/").at(-1)?.includes(".") || !type || seen.has(path))
      throw problem("invalid", "Duplicate, unsafe or unsupported file path.")
    if ("text" in file && !file.text.isWellFormed()) throw problem("invalid", "Malformed Unicode text.")
    seen.add(path)
    let bytes: Uint8Array<ArrayBuffer>
    try {
      bytes =
        "bytes" in file
          ? file.bytes
          : "text" in file
            ? new TextEncoder().encode(file.text)
            : Uint8Array.fromBase64(file.base64, { lastChunkHandling: "strict" })
      total += bytes.byteLength
      if (isText(type)) new TextDecoder("utf-8", { fatal: true }).decode(bytes)
    } catch {
      throw problem("invalid", "Invalid file encoding. Text must be UTF-8.")
    }
    if (total > maxUpload) throw problem("too_large", "Site limit is 8 MiB.")
    if (/-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY(?: BLOCK)?-----/.test(new TextDecoder().decode(bytes)))
      throw problem("invalid", "Private keys cannot be published.")
    return { path, type, bytes }
  })
}
export async function sha256(bytes: Uint8Array<ArrayBuffer>) {
  const digest = await crypto.subtle.digest("SHA-256", bytes)
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("")
}
export function siteLabel(url: URL, domain: string) {
  if (url.protocol !== "https:" || url.port || url.username || url.password || url.hostname !== domain)
    return
  return url.pathname.match(/^\/([a-z0-9][a-z0-9-]{0,62})(?:\/|$)/)?.[1]
}

export const siteUrl = (domain: string, id: string) => "https://" + domain + "/" + id + "/"
