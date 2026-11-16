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
| 2 | Verified caller identity (deployment authentication) | Attribution headers like `x-agent-group` are caller-supplied and forgeable; v0.5 section 10.2 |
| 3 | Sealed, append-only ledger segments with stable event IDs | Logs are rotated away after 5 days; v0.5 section 11.3 |
| 4 | systemd unit and Linux install notes | Only a macOS launchd installer exists |
| 6 | Request dump off by default: the last outgoing OpenAI-shaped request body (prompts included) was written on every request to a fixed, world-readable `/tmp/prefixrouter-last-request.json`. It is now opt-in via `PREFIXROUTER_DEBUG_LAST_REQUEST=<file>` and written mode 0600. **Done.** Candidate to send to `main` | Leaked conversations to every local account on a shared host |
| 5 | Review the proxy-credential-in-process-arguments item in the roadmap | Must be understood before go-live |

Each change should keep default behaviour compatible with `main` unless a
setting is turned on.
