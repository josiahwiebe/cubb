import * as Cloudflare from "@alchemy.run/cloudflare"
import * as Alchemy from "alchemy"
import { Effect, Redacted } from "effect"
import { readGuides, workerScript } from "./scripts/guides"
import { parseOAuthCallbacks } from "./scripts/oauth"

function required(name: string) {
  const value = process.env[name]?.trim()
  if (!value) throw new Error("Missing " + name)
  return value
}
const domain = required("CUBB_DOMAIN")
const zoneId = required("CUBB_ZONE_ID")
const issuer = required("CUBB_ACCESS_ISSUER")
const loginMethod = required("CUBB_IDP_ID")
const email = required("CUBB_PUBLISHER_EMAIL")
const allowedUris = parseOAuthCallbacks(required("CUBB_OAUTH_CALLBACKS"))
const secret = required("CUBB_SESSION_SECRET")
if (!/^(?:[a-z0-9][a-z0-9-]*\.)+[a-z]{2,63}$/.test(domain) || !/^[a-f0-9]{32}$/.test(zoneId))
  throw new Error("Check CUBB_DOMAIN and CUBB_ZONE_ID")
if (
  !/^https:\/\/[a-z0-9-]+\.cloudflareaccess\.com$/.test(issuer) ||
  !email.includes("@") ||
  secret.length < 32
)
  throw new Error("Check Access issuer, publisher and signing secret length")
const script = workerScript(readGuides(process.env.CUBB_GUIDE_DIR))

export default Alchemy.Stack(
  process.env.CUBB_STACK_NAME?.trim() || "Cubb",
  {
    providers: Cloudflare.providers(),
    state: Alchemy.localState(),
  },
  Effect.gen(function* () {
    const DB = yield* Cloudflare.D1.Database("Registry", { migrations: "./migrations" })
    const FILES = yield* Cloudflare.R2.Bucket("Files")
    const management = "manage." + domain
    const legacy = process.env.CUBB_LEGACY_SITE?.trim()
    if (
      legacy &&
      (!/^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/.test(legacy) || legacy === domain || legacy === management)
    )
      throw new Error("CUBB_LEGACY_SITE must be the previous site hostname")
    const access = {
      type: "self_hosted" as const,
      allowedIdps: [loginMethod],
      autoRedirectToIdentity: true,
      appLauncherVisible: false,
      httpOnlyCookieAttribute: true,
      sameSiteCookieAttribute: "lax" as const,
    }
    const viewer = yield* Cloudflare.Access.Application("View", {
      ...access,
      domain: domain + "/_auth",
      pathCookieAttribute: true,
      policies: [{ decision: "allow", include: [{ loginMethod }] }],
    })
    const publisher = yield* Cloudflare.Access.Application("Publish", {
      ...access,
      domain: management,
      policies: [{ decision: "allow", include: [{ email }], require: [{ loginMethod }] }],
      oauthConfiguration: {
        enabled: true,
        dynamicClientRegistration: {
          enabled: true,
          allowedUris,
          allowAnyOnLocalhost: false,
          allowAnyOnLoopback: false,
        },
      },
    })
    yield* Cloudflare.Worker("Host", {
      script,
      workersDev: false,
      observability: { enabled: true, logs: { enabled: true, invocationLogs: false } },
      compatibility: { date: "2026-07-30" },
      env: {
        DB,
        FILES,
        DOMAIN: domain,
        LEGACY_SITE: legacy ?? "",
        ACCESS_ISSUER: issuer,
        VIEWER_AUD: viewer.aud,
        PUBLISHER_AUD: publisher.aud,
        SESSION_SECRET: Redacted.make(secret),
      },
      domain: { name: domain, zoneId, aliases: legacy ? [management, legacy] : [management] },
      crons: ["17 * * * *"],
    })
    return { domain }
  }),
)
