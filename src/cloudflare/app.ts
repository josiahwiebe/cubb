import type { JWTVerifyGetKey } from "jose"
import { siteLabel } from "../core/files"
import type { Guides } from "../core/service"
import { identity, type Access } from "./auth"
import { manage } from "./management"
import { deny, serve } from "./serve"
import type { Storage } from "./storage"

export type Env = Storage & Access & { LEGACY_SITE?: string }
export async function handle(req: Request, env: Env, keys: JWTVerifyGetKey, guides: Guides) {
  try {
    const url = new URL(req.url)
    if (url.protocol !== "https:" || url.port) return deny(404)
    if (url.hostname === env.LEGACY_SITE) {
      if (req.method !== "GET" && req.method !== "HEAD") return deny(405)
      const id = url.hostname.split(".")[0]
      return new Response(null, {
        status: 308,
        headers: {
          Location: "https://" + env.DOMAIN + "/" + id + url.pathname + url.search,
          "Cache-Control": "no-store",
          "Referrer-Policy": "no-referrer",
        },
      })
    }
    if (url.hostname === env.DOMAIN) {
      if (url.pathname === "/_auth") {
        const site = url.searchParams.get("site")
        if (!site || !/^[a-z0-9][a-z0-9-]{0,62}$/.test(site)) return deny(404)
        return await serve(req, url, site, env, keys)
      }
      const id = siteLabel(url, env.DOMAIN)
      return id ? await serve(req, url, id, env, keys) : deny(404)
    }
    if (url.hostname !== "manage." + env.DOMAIN) return deny(404)
    const origin = req.headers.get("origin")
    if ((origin && origin !== url.origin) || req.headers.get("sec-fetch-site") === "cross-site")
      return deny(403)
    const user = await identity(req, env, keys, "publisher")
    if (!user) return deny(401)
    return await manage(req, url.pathname, env, user.actor, { domain: env.DOMAIN, guides })
  } catch (error) {
    const url = new URL(req.url)
    console.error("Cubb request failed", {
      route:
        url.hostname === "manage." + env.DOMAIN
          ? "management"
          : url.pathname === "/_auth"
            ? "login"
            : "asset",
      error: error instanceof Error ? error.name : "unknown",
    })
    return deny(503)
  }
}
