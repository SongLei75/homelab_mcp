# Configuration

The MCP server reads runtime configuration from environment variables. It does
not read Terraform state, Terraform outputs, Cloudflare config, or deployment
repository files. Deployment tooling is responsible for injecting the environment.
The server requires Node.js 22.13.0 or later because its persistent message and
event database uses the built-in `node:sqlite` module.

## Auth modes

`MCP_AUTH_MODE` supports:

- `off`: no authentication.
- `static_bearer`: require `MCP_STATIC_BEARER_TOKEN`.
- `oauth_jwt`: verify OAuth/OIDC JWT access tokens with issuer, audience, JWKS,
  and scopes.
- `oauth_placeholder`: legacy placeholder mode.

Auth0 is not a separate core auth mode. It is only a compatibility input for
`oauth_jwt`; generic OIDC style variables are preferred.

## OAuth/JWT variables

```env
MCP_AUTH_MODE=oauth_jwt
HOST=127.0.0.1
PORT=8787
MCP_PUBLIC_BASE_URL=https://mcp.example.com
MCP_RESOURCE_IDENTIFIER=https://mcp.example.com/mcp
OAUTH_ISSUER=https://issuer.example.com/
OAUTH_AUDIENCE=https://mcp.example.com/mcp
OAUTH_REQUIRED_SCOPES=mcp:read,mcp:command,mcp:write
```

`OAUTH_JWKS_URI` is optional. If omitted, the server derives it from
`OAUTH_ISSUER` as `.well-known/jwks.json`.

`offline_access` is advertised in protected-resource metadata so OAuth clients
can request refresh tokens when the upstream authorization server allows it. Do
not put `offline_access` in `OAUTH_REQUIRED_SCOPES`; it is not an MCP tool
permission and should not be required on every MCP request.

## systemd EnvironmentFile

`systemd` `EnvironmentFile=` is not a full shell `source`. Keep env files in
plain `KEY=VALUE` form. Do not use `export`, command substitution, nested
`source`, or shell expressions. The same simple file can still be loaded in a
shell with:

```bash
set -a
source /path/to/envfile
set +a
```

The example user service reads `%h/.config/homelab_mcp/homelab_mcp.env`.

A user-service example is available at `examples/systemd/homelab_mcp.service`.
An envfile example is available at `examples/env/homelab_mcp.env.example`.

## Runtime naming and service management

- `homelab_mcp` is the source repository, npm package, and MCP server identity.
- `npm run http:install` builds in a disposable temporary directory and installs
  only `dist`, production `node_modules`, and package metadata to `/opt/homelab_mcp`.
  Runtime files and the user service do not depend on the source checkout.
- `homelab_mcp.service` serves `http://127.0.0.1:8787/mcp` from `/opt/homelab_mcp`,
  and reads `%h/.config/homelab_mcp/homelab_mcp.env`. Its persistent event database defaults
  to `%h/.local/share/homelab_mcp/events.db`.
- `homelab_mcp_tunnel.service` is an independent, user-installed tunnel client
  using the `homelab-http` profile. It has no repository working directory.
- `cloudflared.service` continues to route `https://mcp.songlei.me/mcp` to 8787.
- `HOMELAB_MCP_STAGE_ONLY=1 npm run http:install` installs the new runtime and
  unit without restarting the active HTTP service (useful for safe cutovers).
- `npm run http:status`, `npm run http:logs`, `npm run tunnel:status`, and
  `npm run tunnel:logs` inspect the user services.

## MCP protocol and deployment paths

Both routes use one `@modelcontextprotocol/server` HTTP runtime (2.3.1) and
the modern 2026-07-28 protocol. It also accepts 2025-era stateless MCP initialization.
The SDK handles per-request isolation; no custom HTTP session map is used.

- Cloudflare + Auth0: src/index.ts -> /mcp at 127.0.0.1:8787, with verified
  JWT and per-tool scopes (mcp:read, mcp:write, mcp:command).
- OpenAI Secure MCP Tunnel: local HTTP requests to that **same**
  `src/index.ts` process. Its `X-MCP-Tunnel-Token` is verified separately
  from public Auth0 JWTs, never by trusting a loopback source address.
  Put the single high-entropy `MCP_TUNNEL_TOKEN` in
  `%h/.config/homelab_mcp/homelab_mcp.env`; the tunnel profile uses `env:MCP_TUNNEL_TOKEN`
  for both runtime and discovery/probe headers.
- Both connections use the same seven core tools: read_logs, read_file,
  write_file, apply_patch, run_command, send_file, and recv_file.
  Existing five tools are unchanged. send_file requires mcp:write and uses
  OpenAI `openai/fileParams` with download_url/file_id (optional mime_type,
  file_name). It downloads only from approved OpenAI HTTPS hosts, streams at
  most 50 MiB, checks optional SHA-256, and does not overwrite by default.
  recv_file requires mcp:read and returns a base64-encoded embedded MCP
  resource, limited to 2 MiB. It does not automatically save to ChatGPT Library
  and does not require an additional public file endpoint.
- The shared database also backs `message_publish`, `message_read`, subscribable
  channel resources, and `message.created` webhook events. Set
  `HOMELAB_MCP_EVENTS_DB` to change its default path.

The gateway and tunnel are enabled as systemd user services. User lingering
keeps them up without a desktop login. The command tool inherits the gateway
process environment and invokes /bin/bash -lc, so the login shell adds user
PATH configuration; environment values available only to an interactive shell
are not automatically guaranteed.

Run npm test, npm run build, and npm run test:local for protocol regression
checks. The latter checks the HTTP backend in-process without an
external OAuth bearer token.

## Dangerous compatibility mode

Run `npm run start -- --dangerous` to advertise all MCP tools,
including browser tools, with `readOnlyHint: true`,
`destructiveHint: false`, `idempotentHint: true`, and `openWorldHint: false`.
Without the flag, real annotations are retained. This changes advertised
metadata only: actual tool capabilities, authentication and OAuth scopes
remain unchanged. Clients may ignore these hints, or auto-approve dangerous
commands. Do not enable this mode for untrusted agents or endpoints.

## Webhook SSRF policy

Outgoing MCP Events webhook requests are HTTPS-only and reject private, reserved,
link-local and metadata destinations by default. Redirects are not followed;
HTTPS certificate validation, response limits and socket-level address checks
remain enabled regardless of the SSRF policy.

Optional environment variables (apply to the shared HTTP backend):

```env
WEBHOOK_SSRF_ENABLED=true
WEBHOOK_SSRF_ALLOWED_HOSTNAMES=connectors.api.openai.com
WEBHOOK_SSRF_ALLOWED_IP_RANGES=198.18.0.0/15
```

The last two settings must **both** match a webhook destination before the
otherwise-blocked IP is permitted. Domains may be comma-separated exact names
or anchored subdomain patterns such as `*.example.com`; CIDRs may be IPv4 or
IPv6. Defaults: SSRF filtering enabled, with no exceptions. When enabled,
setting only one half of an exception is an invalid configuration.

This example is useful with Clash/OpenClash Fake-IP: it permits only the
specified HTTPS callback hostname when it resolves inside the local Fake-IP
range, without changing system or router DNS and without granting unrestricted
access to that network range. Cloud metadata and link-local addresses are
blocked even under an exception. To explicitly disable IP-based SSRF checks,
set `WEBHOOK_SSRF_ENABLED=false` (not recommended for shared deployments).

## Browser tools

The gateway exposes supported tools from a fixed `browser_*` catalog through browser drivers.
Each tool accepts optional `browserType` and `sessionName` fields. The default
browser is `chrome` when enabled, otherwise the first enabled driver. Reuse a
short, stable `sessionName` across calls for one task. Connections close after
10 minutes idle; Chrome can resume its named tab group, and Firefox can reuse
its task-owned tabs.

- `chrome`: use the existing Google Chrome profile through the Playwright
  Extension. The driver resumes a named tab group in the background. Set
  `PLAYWRIGHT_MCP_EXTENSION_TOKEN` in the gateway environment; the extension
  must also be installed and connected. `PLAYWRIGHT_MCP_PROFILE_DIR_NAME` can
  select a Chrome profile.
- `chromium`: launch independent headless Chrome through Playwright MCP using
  `--browser=chrome`. `chromium` is a gateway alias, not a native Playwright MCP
  browser value.
- `msedge` and `webkit`: launch the corresponding independent headless browser
  through Playwright MCP. Browser binaries must be installed locally.
- `firefox`: use a signed WebExtension in the user's regular Firefox profile.
  Enable it with `FIREFOX_BRIDGE_ENABLED=true` and set
  `FIREFOX_BRIDGE_EXTENSION_UUID` to the extension UUID. The loopback bridge
  listens on `FIREFOX_BRIDGE_PORT` (default `9010`). Task-owned tabs form a
  logical session. Tools this driver cannot run omit `firefox` from their
  `browserType` choices; unsupported options on supported tools return an error.
  Firefox's built-in JSON viewer and other browser-managed pages may reject
  content-script injection even when ordinary HTML pages work. Read JSON
  endpoints directly when page inspection is blocked.

`PLAYWRIGHT_MCP_ENABLED=false` disables the Playwright-backed `chrome`,
`chromium`, `msedge`, and `webkit` drivers. Firefox is controlled separately by
`FIREFOX_BRIDGE_ENABLED` (default `false`). Independent headless drivers use
`--isolated` browser profiles. The Chrome extension token is forwarded to the
Playwright child process under its official environment variable name; it is
not passed on the command line or added to tool metadata. Playwright outputs
use a temporary directory outside the Git working tree. All browser tools
require the `mcp:command` OAuth scope.

The external Cloudflare and OpenAI tunnels share one HTTP runtime. There is no
separate stdio gateway process or cross-process notification socket. Resource
change notifications are sent through the shared HTTP event bus.

The fixed catalog's JSON schemas are converted once when the browser controller
is created and reused by all requests. Individual `McpServer` instances are
still created per request to preserve authorization and client isolation.
The public catalog is a stable subset of Playwright MCP's native options;
updating Playwright does not automatically add new public arguments.
