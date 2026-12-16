import { strict as assert } from "node:assert"
import { evalStack } from "alchemy/EvalStack"
import { inMemoryState } from "alchemy"
import { provideFreshArtifactStore } from "alchemy/Artifacts"
import { AuthProvidersLive } from "alchemy/Auth/Registry"
import { layerNonInteractive } from "alchemy/Interaction"
import { Layer, Effect } from "effect"
import { parseOAuthCallbacks } from "./oauth"

const callbacks = [
  "https://chatgpt.com/connector/oauth/*",
  "https://chatgpt.com/connector_platform_oauth_redirect",
  "https://claude.ai/api/mcp/auth_callback",
  "https://example.org/callback",
]
for (const invalid of [
  "https://chatgpt.com/*",
  "https://chatgpt.com/connector/*",
  "https://chatgpt.com/connector/oauth/*/other",
  "https://chatgpt.com.example.org/connector/oauth/*",
  "https://example.org/connector/oauth/*",
  "https://*.example.org/callback",
  "http://chatgpt.com/connector/oauth/*",
  "https://example.org/callback#fragment",
  "https://user@example.org/callback",
  "",
]) {
  assert.throws(() => parseOAuthCallbacks(callbacks[0] + "," + invalid), /HTTPS OAuth callbacks/)
}

// Build the deployment graph only. Never call the provider's plan or apply operations.
Object.assign(process.env, {
  CUBB_DOMAIN: "cubb.example.org",
  CUBB_ZONE_ID: "0".repeat(32),
  CUBB_ACCESS_ISSUER: "https://fixture.cloudflareaccess.com",
  CUBB_IDP_ID: crypto.randomUUID(),
  CUBB_PUBLISHER_EMAIL: "owner@example.org",
  CUBB_OAUTH_CALLBACKS: callbacks.join(", "),
  CUBB_SESSION_SECRET: crypto.randomUUID(),
  CUBB_GUIDE_DIR: "",
  CUBB_LEGACY_SITE: "",
  CUBB_STACK_NAME: "",
  CLOUDFLARE_ACCOUNT_ID: "0".repeat(32),
  CLOUDFLARE_API_TOKEN: "fixture",
})
const stack = (await import("../alchemy.run")).default
const graph = () =>
  Effect.runPromise(
    evalStack(stack, Effect.succeed, { stage: "fixture" }).pipe(
      provideFreshArtifactStore,
      Effect.provide(Layer.mergeAll(inMemoryState(), AuthProvidersLive, layerNonInteractive())),
    ),
  )
const { resources } = await graph()
const host = resources.Host?.Props
assert.equal(host?.workersDev, false)
assert.equal(host?.observability.logs.invocationLogs, false)
assert.equal(host.routes, undefined)
assert.equal(host.domain.name, "cubb.example.org")
assert.deepEqual(host.domain.aliases, ["manage.cubb.example.org"])
assert.equal(resources.View?.Props.domain, "cubb.example.org/_auth")
assert.equal(resources.View?.Props.httpOnlyCookieAttribute, true)
assert.equal(resources.View?.Props.pathCookieAttribute, true)
assert.equal(resources.Publish?.Props.domain, "manage.cubb.example.org")
assert.equal(resources.Publish?.Props.oauthConfiguration.enabled, true)
assert.deepEqual(resources.Publish?.Props.oauthConfiguration.dynamicClientRegistration, {
  enabled: true,
  allowedUris: callbacks,
  allowAnyOnLocalhost: false,
  allowAnyOnLoopback: false,
})
assert.equal(resources.Publish?.Props.policies[0].require[0].loginMethod, process.env.CUBB_IDP_ID)
assert.equal(resources.View?.Props.policies[0].include[0].loginMethod, process.env.CUBB_IDP_ID)
assert.ok(host.env.FILES && host.env.DB)
assert.equal("GUIDES" in host.env, false)
assert.ok(host.script.startsWith("const CUBB_GUIDES = ") && host.script.includes('"base":'))
assert.notEqual(host.env.VIEWER_AUD, host.env.PUBLISHER_AUD)
console.log("Verified offline Alchemy graph with", Object.keys(resources).length, "resources")
process.env.CUBB_LEGACY_SITE = "old.previous.example.org"
const { resources: legacy } = await graph()
assert.deepEqual(legacy.Host?.Props.domain.aliases, [
  "manage.cubb.example.org",
  "old.previous.example.org",
])
