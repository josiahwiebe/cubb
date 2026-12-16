import { createRemoteJWKSet, jwtVerify, SignJWT, type JWTVerifyGetKey } from "jose"

export type Access = {
  DOMAIN: string
  ACCESS_ISSUER: string
  VIEWER_AUD: string
  PUBLISHER_AUD: string
  SESSION_SECRET: string
}
let cache: { issuer: string; keys: JWTVerifyGetKey } | undefined
export function keySet(issuer: string) {
  if (!/^https:\/\/[a-z0-9-]+\.cloudflareaccess\.com$/.test(issuer)) throw new Error("Invalid issuer")
  if (cache?.issuer !== issuer)
    cache = { issuer, keys: createRemoteJWKSet(new URL(issuer + "/cdn-cgi/access/certs")) }
  return cache.keys
}
export async function identity(
  req: Request,
  env: Access,
  keys: JWTVerifyGetKey,
  role: "publisher" | "viewer",
) {
  const token = req.headers.get("Cf-Access-Jwt-Assertion")
  if (!token || !env.VIEWER_AUD || !env.PUBLISHER_AUD || env.VIEWER_AUD === env.PUBLISHER_AUD) return
  try {
    const { payload } = await jwtVerify(token, keys, {
      issuer: env.ACCESS_ISSUER,
      audience: role === "publisher" ? env.PUBLISHER_AUD : env.VIEWER_AUD,
      algorithms: ["RS256"],
      requiredClaims: ["exp", "sub", "email"],
    })
    if (payload.sub && payload.exp && typeof payload.email === "string" && payload.email)
      return { actor: payload.sub, expires: payload.exp }
  } catch {
    return
  }
}
const cookieName = "__Secure-cubb"
function secret(env: Access) {
  if (!env.SESSION_SECRET || env.SESSION_SECRET.length < 32) throw new Error("Invalid session secret")
  return new TextEncoder().encode(env.SESSION_SECRET)
}
export async function viewerCookie(env: Access, site: string, expires: number) {
  const now = Math.floor(Date.now() / 1000)
  const until = Math.min(now + 300, expires)
  const token = await new SignJWT({})
    .setProtectedHeader({ alg: "HS256" })
    .setIssuer(env.DOMAIN)
    .setAudience(site)
    .setExpirationTime(until)
    .sign(secret(env))
  return (
    cookieName +
    "=" +
    token +
    "; Max-Age=" +
    (until - now) +
    "; Path=/" +
    site +
    "/; HttpOnly; Secure; SameSite=Lax"
  )
}
export async function hasSession(req: Request, env: Access, site: string) {
  const cookie = req.headers
    .get("cookie")
    ?.split(";")
    .map((c) => c.trim())
    .find((c) => c.startsWith(cookieName + "="))
  if (!cookie) return false
  try {
    await jwtVerify(cookie.slice(cookieName.length + 1), secret(env), {
      algorithms: ["HS256"],
      issuer: env.DOMAIN,
      audience: site,
      requiredClaims: ["exp"],
    })
    return true
  } catch {
    return false
  }
}
