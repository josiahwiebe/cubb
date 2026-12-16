# Cubb

Publish static sites from a coding agent, ChatGPT or Claude. One URL follows the site through edits, access changes and restores. New sites are private. Your agent writes the files and Cubb stores the originals.

## Try locally

Use Bun 1.3.14 and Node 24. The project pins cloudflared through mise for interactive login.

```sh
bun install --frozen-lockfile
bun run check
./dist/cubb --help
./dist/cubb publish ./site --dry-run
```

The dry run reads a local HTML file or output directory, lists files and sizes, and sends nothing. The test suite runs the built Worker in Miniflare with local D1, R2 and signed fixture identities. It also evaluates the Alchemy resources offline. No Cloudflare credentials are required for checks.

## Publish and edit

After deployment, run `./dist/cubb` directly or put the built executable on your PATH alongside Bun and cloudflared. Local agents can load the [publishing skill](skills/cubb-publish/SKILL.md).

Set `CUBB_DOMAIN` to your installation’s viewer hostname or pass `--profile <hostname>` on each command. Replace `cubb.example.org` in the examples with your hostname. Cubb has no default deployment.

```sh
export CUBB_DOMAIN=cubb.example.org
cubb auth login
cubb doctor
cubb style
cubb publish ./site --title "Sales review" --opaque
```

The URL is the site identifier across clients. Set `url` to the returned URL. The following example assumes no intervening changes.

```sh
cubb info "$url" --path index.html
cubb edit "$url" --path index.html --find "Q1" --replace "Q2" --if-version 1
cubb visibility "$url" public --if-version 2
cubb update "$url" ./site --if-version 3
cubb restore "$url" r1 --if-version 4
cubb archive "$url" --if-version 5
```

- A normal update replaces **all** files. Add `--patch` to keep files absent from the upload. An exact edit must match once. List your sites with `cubb list --query sales`.
- Every write increments the site version. Content changes also create a revision. A public edit goes live immediately. Archiving withdraws all paths. Restoring an archived site reopens it privately. History remains stored.
- On a conflict, reread the site and audience. On a lost response, use `--request-id` with the same input and original version to retrieve the original receipt. The CLI puts request IDs on stderr and JSON results on stdout. Exit code 1 indicates failure.
- Use `--profile <hostname>` to select a different installation. For automation supply a valid publisher Access user JWT via `CUBB_ACCESS_TOKEN` together with the matching `CUBB_DOMAIN`. Cloudflare infrastructure keys cannot publish sites.

## Authoring

Sites live at `https://cubb.example.org/<id>/`. Include a nonempty `index.html` and document-relative links such as `./site.css`. A leading slash points outside the site. A single HTML document becomes the index. Directory URLs resolve to nested index files. The limit is 64 files and 8 MiB total per revision, with a 12 MiB request limit including encoding. Build frameworks locally.

Public and private pages can load hosted fonts from Google Fonts, Bunny Fonts, Fontshare and the `@fontsource` and `@fontsource-variable` packages on jsDelivr. Use the provider’s HTTPS stylesheet link or CSS import. Cubb sends no page referrer, but the provider receives the viewer’s IP address and the requested URL. Use local fonts for sensitive pages and keep private text out of font URLs.

Keep other assets and network requests on the site. Use inline or classic scripts. Cubb sandboxes each page in an opaque browser origin. Bundle private data and modules into the page because anonymous module imports and fetch calls cannot use a private session. Browser storage is unavailable. External scripts, JavaScript eval, form submissions, web workers, service workers and embedding are blocked. The same policy applies to public and private pages. Only upload content safe for viewers to download. The uploader rejects hidden files, symlinks, unsafe paths and known private key headers, and cannot detect all sensitive data.

For private HTML, Cubb embeds local script, stylesheet, image and media references from the selected revision as data URLs. This lets the sandbox render without third-party cookies. Linked stylesheets can use relative `url()` references. Bundle imports, dynamic fetches and responsive `srcset` assets yourself. Repeated references count toward a 24 MiB expansion limit. Public pages and stored source files keep their original bytes.

Private viewer sessions last at most five minutes. A later asset request can return 401 until the viewer reloads the page to renew the session.

The optional `base`, `report` and `explainer` guides are in [styles](styles). Add private guides by setting `CUBB_GUIDE_DIR` to a trusted directory at deploy time. Each file is lowercase Markdown such as `brand.md` with an H1 description, up to 16 KB. Use unique IDs. Alchemy bundles guides into the deployed Worker script in memory. Protect deployment state and access to Worker source accordingly. Only authenticated publishers can request guides through Cubb. The CLI contains no installation guides.

## Deploy a new installation

1. Choose an unused hostname such as `cubb.example.org`. Reserve that hostname and `manage.cubb.example.org` for [Worker Custom Domains](https://developers.cloudflare.com/workers/configuration/routing/custom-domains/#certificates). Check existing DNS, Access and caching rules. Cloudflare provisions both certificates. Creating sites requires no DNS or certificate changes.
2. Choose the Cloudflare Access identity provider for your viewers and publisher. For example, connect [single-tenant Microsoft Entra ID to Cloudflare Access](https://developers.cloudflare.com/cloudflare-one/integrations/identity-providers/entra-id/). In Entra App registrations, open the app's Authentication settings and add `https://<team-name>.cloudflareaccess.com/cdn-cgi/access/callback` as a **Web redirect URI**. A missing redirect causes `AADSTS500113`. Supply the Microsoft client secret to Cloudflare Access. Cubb only needs the Cloudflare identity provider ID for the tenant. Ensure enterprise application assignments permit the intended members and guests.
3. Fill the settings in [the environment schema](.env.schema) through Varlock using environment injection or ignored local secret references. Set the account and zone IDs, a scoped deployment API token for Workers, routes, DNS, Access applications and policies, D1 and R2, and the Access team issuer in the form `https://team-name.cloudflareaccess.com`. Use a separate random signing secret of at least 32 bytes for each installation. Supply the publisher's email and set `CUBB_OAUTH_CALLBACKS` to the comma-separated HTTPS callbacks for your clients (see [Connect agents](#connect-agents)).
4. Plan and review the resources before deployment. Use a distinct stage per installation. Keep the ignored Alchemy state directory secure and backed up. Use the same state and stage on subsequent deployments.

```sh
bun run infra:plan --stage demo
bun run infra:deploy --stage demo
```

[The stack](alchemy.run.ts) provisions a private R2 bucket, D1 with migrations, two Access apps and a Worker with managed hostnames and hourly cleanup. Publishing lives on `manage.<domain>`. The viewer app protects only `/_auth` on the site host. Sessions are signed for one site and scoped to its path. Keep R2 private and leave caching decisions to the Worker.

For migrations only, `CUBB_STACK_NAME` keeps an existing Alchemy stack identity and `CUBB_LEGACY_SITE` redirects one former `<id>.<old-domain>` hostname to the matching site path. Leave both unset for new installations.

## Connect agents

Use `https://manage.cubb.example.org/mcp` as a remote Streamable HTTP MCP server in ChatGPT or Claude. Use OAuth with dynamic registration and a workspace that permits writes. Access handles OAuth. Test discovery, a private publish, an edit from the other client and token refresh. Verify the same owner appears across CLI and both clients. The Worker expects a validated Access assertion from Cloudflare.

For [ChatGPT](https://developers.openai.com/apps-sdk/build/auth/#redirect-url) and [Claude](https://support.claude.com/en/articles/11175166-get-started-with-custom-connectors-using-remote-mcp), set this before deploying the publisher Access app.

```sh
export CUBB_OAUTH_CALLBACKS='https://chatgpt.com/connector/oauth/*,https://chatgpt.com/connector_platform_oauth_redirect,https://claude.ai/api/mcp/auth_callback'
```

ChatGPT can use a unique callback ID per connector. [Cloudflare Managed OAuth](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/managed-oauth/) matches those IDs under `https://chatgpt.com/connector/oauth/*`. This is the only wildcard Cubb accepts. The other two entries cover ChatGPT’s stable callback and Claude’s hosted connector. To restrict registration to a specific ChatGPT connector, replace the ChatGPT entries with its exact redirect URL. Add only the clients you use.

For direct clients use `GET /api/openapi.json` on the management host. POST JSON to `/api/<tool_name>` using the same inputs as MCP. For example, `publish_site` accepts this body.

```json
{
  "title": "Quarterly review",
  "opaque": true,
  "content": "<!doctype html><title>Review</title><h1>Quarterly review</h1>",
  "requestId": "example-request-001"
}
```

Before sharing real data, test a member, a guest and an outsider with a disposable page. Verify the public URL in a signed-out browser, then switch back to private and check the same URL and a direct image request. Requiring sign-in again cannot revoke copies already saved.
