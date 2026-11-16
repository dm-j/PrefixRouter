# The `hive` branch

This branch carries the changes PrefixRouter needs to run as the host
inference proxy in the Hive platform (`hive-infra`, architecture v0.5). It is
kept separate so `main` stays unaffected. Changes are small and generally
useful, and are meant to be mergeable back to `main` where they do not depend
on Hive.

Context: Hive runs one PrefixRouter per host, under an unprivileged host
service user (`hive-host`), behind a host OneCLI that holds the operator's
provider keys (via `HTTPS_PROXY`). Tenant deployments reach it through their
own egress gateway. See `hive-infra/docs/host-services.md`.

## Changes

| # | Change | Why |
|---|---|---|
| 1 | Configurable bind address (`--host`, `PREFIXROUTER_HOST`, config `host`); default unchanged (all interfaces) so `main` behaviour is kept and existing container setups still work. Hive sets it explicitly | It listened on all interfaces with no way to restrict it. **Done** |
| 2 | Verified caller identity: per-deployment token (`auth.mode: "token"`, `x-prefixrouter-token`, `prefixrouter token add/list/revoke`). Verified `tenantId`/`deploymentId`/`authTokenId` go into the JSONL logs; off by default. **Done (token mode).** mTLS is the planned stronger mode, see below | Attribution headers like `x-agent-group` are caller-supplied and forgeable; v0.5 section 10.2 |
| 3 | Sealed, append-only ledger segments (`ledger` config): `active/` then atomically sealed `sealed/hosts/<host>/YYYY/MM/DD/HHMM.jsonl` with a hash manifest, stable `eventId`s, retried attempts as separate events, `prefixrouter ledger verify`. Off by default. **Done.** Not yet: segment signatures, strict fail-closed mode, price-version on events, SQLite identity columns | Logs are rotated away after 5 days; v0.5 section 11.3 |
| 4 | systemd unit and Linux install notes | Only a macOS launchd installer exists |
| 6 | Request dump off by default: the last outgoing OpenAI-shaped request body (prompts included) was written on every request to a fixed, world-readable `/tmp/prefixrouter-last-request.json`. It is now opt-in via `PREFIXROUTER_DEBUG_LAST_REQUEST=<file>` and written mode 0600. **Done.** Candidate to send to `main` | Leaked conversations to every local account on a shared host |
| 7 | Outbound proxy wiring for a credential-injecting proxy (OneCLI): `npm run serve` default corrected to the gateway port 10255 (it pointed at the dashboard, 10254); README documents proxy credentials in the URL, `NODE_EXTRA_CA_CERTS` for the proxy's CA, `NO_PROXY` for local backends, and keeping credentials in an environment file. Tests confirm credentials reach the proxy as `Proxy-Authorization` and `NO_PROXY` bypasses it. **Done** | The proxy authenticates PrefixRouter by credentials in the URL; the default pointed at the wrong port |
| 8 | `ledger.identity`: a fixed `tenantId`/`deploymentId` for single-tenant instances without token authentication (users fund their own inference, so each deployment runs its own router). **Done** | Keeps ledger events attributable when there are no tokens |
| 9 | Config layers (`"layers"` in the main config): a shared host file and a per-user file extend the platform config. Layers hold only `endpoints` and `rules`; the highest layer's rules are checked first; endpoints merge field by field; literal API keys are refused in shared layers; a broken layer falls back to its last good content; `prefixrouter config check`; editing commands change only the last layer. No layers means unchanged behaviour. **Done** | Hive installs shared provider endpoints and starter aliases once per host, root-owned and read-only to accounts, while each user keeps their own aliases and chains in a file they control |
| 10 | `prefixrouter onecli-setup`: one-shot fetch of the OneCLI agent token and CA through OneCLI's API (`POST /v1/agents`, `GET /v1/container-config`) using the personal API key, read from the terminal or stdin and never stored; writes the proxy env file (0600) and the CA. **Done** | The dashboard never shows an agent's token (OneCLI intends programs to fetch it); NanoClaw's OneCLI adapter makes the same two calls. The running router must not hold the master API key |
| 5 | Review the proxy-credential-in-process-arguments item in the roadmap | Must be understood before go-live |

Each change should keep default behaviour compatible with `main` unless a
setting is turned on.

## Planned: mutual TLS (future)

The token is the first, simple credential. The intended stronger mode, per
architecture v0.5 section 10.2, is **mTLS between the deployment's egress
gateway and PrefixRouter**: a deployment key/certificate anchored to a
tenant authorization or operator-signed enrollment grant, independently
revocable, with nothing shared in a header. It needs certificate enrollment,
rotation and revocation to be designed first. The router already keeps the
credential separate from what the rest of the code consumes (`req.identity`,
`lib/auth.js`), so adding `auth.mode: "mtls"` should not change routing,
logging or the ledger. Tokens would then be retired or kept as a fallback.

Not yet done on this branch: carry `tenantId`/`deploymentId` into the SQLite
`events` / `request_context` tables (they are in the JSONL logs only); that
belongs with the sealed-ledger change (#3).

Note: `with-router` (a developer launcher Hive does not use) still writes its
log to the fixed path `/tmp/prefixrouter.log`.
