---
description: "Resolve a tenant and authenticate to its enterprise service before opening DSH."
kind: "package-reference"
---

# DSH enterprise sign-in

English | [中文](README.zh.md)

## Summary

Install the enterprise login bundle in the target profile and restart DSH. Set the process environment variable `DSH_ENTERPRISE_ORIGINS` to the origins permitted to handle enterprise passwords. Separate origins with commas. The first is the default. Use HTTPS, or HTTP on loopback for local development. An empty list keeps the workspace locked.

## Try locally

Build from the repository root using its required Node and pnpm versions.

```sh
pnpm install --frozen-lockfile
pnpm run build:artifacts
node packages/host/enterprise-login/tests/demo-service.mjs
```

Leave the fixture running. It listens on `127.0.0.1:19191` and prints a fresh password on startup. Launch DSH from the same directory in a second terminal.

```sh
node apps/cli/lib/bin.js plugin --profile web add /path/to/wxg-prc-cpg-dsh-enterprise-login-1.0.0.tgz
DSH_ENTERPRISE_ORIGINS=http://127.0.0.1:19191 node apps/cli/lib/bin.js web
```

1. Open the full URL printed by DSH. Resolve enterprise code `DEMO` to see tenant `示例企业` and application `DSH`.
2. Save the connection and sign in as `demo` with the password from the fixture terminal.
3. To choose another trusted origin, enter it in advanced settings. The form previews the full login URL. Changing the origin or codes requires another lookup.
4. To log out on the Web, open **Enterprise session** in the account menu. Browser storage holds the confirmed connection settings. Clear them on the sign-in page.

## Enterprise service

The host appends the following fixed paths to the selected origin. The test contract uses HTTP 200 and JSON for success, non-2xx for errors, and Unix milliseconds for timestamps. The enterprise service must verify that the account or token may use DSH in the selected tenant and return 403 when access is denied.

| Call | Request | Success |
|---|---|---|
| `POST /api/enterprise/resolve` | JSON `enterpriseCode` and `appCode`, which may be empty | `tenant: {code,name}` and `appCode` |
| `POST /api/enterprise/login` | JSON `enterpriseCode`, `appCode`, `account`, `password` | Tenant and application as above, `user: {id,name}`, `expiresAt`. The fixture also issues an `accessToken` to direct clients |
| `GET /api/enterprise/session` | `Authorization: Bearer <token>` header | Tenant, application, user and `expiresAt` |

The identity service can include `weknora: {baseUrl}` in its authenticated login and session responses. Use the enterprise's complete WeKnora API root ending in `/api/v1` over HTTPS, or loopback HTTP for local testing. After browser sign-in, `GET /enterprise-auth/session` returns the available address and `weknora.authorizationReady`. A provisioned employee Host uses the signed-in employee’s verified identity for each exchange. With an explicit `DSH_ENTERPRISE_WEKNORA_BINDING`, the identity must match its employee. If the deployment pins a WeKnora URL, a conflicting address from the identity service disables exchange.

Implement this contract or adapt request paths, field names and identity mapping in the [host adapter](src/provider.ts). Configure the trusted origins in the process environment of the Web or Desktop launcher. Desktop uses the same sign-in forms.

SDK, ACP, headless profiles and CLI management commands validate `DSH_ENTERPRISE_ACCESS_TOKEN` with the enterprise service. To choose another configured issuer, set `DSH_ENTERPRISE_SERVICE_ORIGIN`. Run `dsh headless --help` to verify authentication.

## Enterprise plugin market

Set `DSH_ENTERPRISE_MARKET_MODE=enterprise` and `DSH_ENTERPRISE_MARKET_URL` to the full HTTPS catalog URL. Local deployments can use loopback HTTP. To use a fixed public HTTP catalog, also set `DSH_ENTERPRISE_MARKET_ALLOW_HTTP=true` and set `allowHttpCatalog: true` for the registry and its ticket issuer. An HTTP connection carries the market ticket in cleartext. The enterprise login response must include an `accessToken`. The Host holds it in memory for the lifetime of that login.

The enterprise identity service implements `POST /api/enterprise/market/session`. The Host sends the login token in the Bearer header and JSON fields `audience` (set to `dsh-enterprise-market`) and `catalogUrl`. The issuer derives the tenant, application and user from the authenticated session. It returns `audience`, `catalogUrl`, `enterpriseCode`, `appCode`, `userId`, `expiresAt` (Unix milliseconds) and a signed `accessToken` for this catalog. The maximum lifetime is five minutes. The Host tolerates up to one second of issuer clock lead while keeping its own deadline within five minutes. Logout cancels the Host's outstanding market requests.

A shared Host can serve different catalogs to concurrent signed-in users. To allow installations in a profile reserved for one enterprise, set `DSH_ENTERPRISE_MARKET_BINDING` to a JSON object containing its trusted `origin`, `enterpriseCode` and `appCode`. A WeKnora-bound profile already supplies these values. Explicit bindings must agree.

For a dedicated employee workstation, the deployment sets `DSH_ENTERPRISE_WEKNORA_PROFILE_MODE=employee` and `WEKNORA_AUTH_MODE=enterprise-session`. A company market binding preselects the tenant and application so employees only enter their account and password. The verified login response supplies the WeKnora endpoint. An optional `weknoraBaseUrl` in the company binding pins the target and supplies it when the identity service omits it. The identity service handles `POST /api/enterprise/weknora/session` and returns a grant for that employee and target.

Give each employee an exclusive OS account or runtime, DSH home and workspace. Provision a fresh home or one already belonging exclusively to that employee. The first verified interactive login records the issuer, tenant, app and employee ID in `$DSH_HOME/state/enterprise-login/employee.json`. The file contains no credential. Subsequent sign-ins and CLI authentication check that identity across logout, restarts and profile configuration changes. Provision a new home and workspace for a different employee. Shared market Hosts use their existing market identity mode. An explicit employee binding continues to restrict sign-in to its configured user.

## Model Experience

None, as the plugin verifies the caller without contributing model input.

#### KV Cache effect

Model requests have the same content.

## Known Limitations and Deferred Work

- The local session is bound to the host instance and existing operator credential. It ends at the earlier of the enterprise deadline and eight hours, on logout, or on host restart. An already issued Web session does not poll its issuer for early revocation. Enterprise authentication grants access to the same DSH workspace for admitted users.
