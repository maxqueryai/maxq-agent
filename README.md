# MaxQ MCP server and CLI

MaxQ is a database for agent traces. A run is one complete trace: ordered messages, tool calls and arguments, tool
results, errors, and whether the task succeeded. This package connects agents to MaxQ over MCP or from the command
line to find runs, count outcomes, read what the agent did and what tools returned, reconstruct runs, fork them, and
read usage and audit records.

Pick the surface by task:

- **Read, search, reconstruct or fork runs**: hosted MCP (OAuth sign-in), local MCP (`@maxqdb/mcp`), or the
  `maxq-agent` CLI.
- **Record runs, finish a branch, read exact chat input, or open token-batch/bulk runs**: use the MaxQ Python SDK
  (`MaxQClient`, `AgentSession`, `maxq.chat`) from the MaxQ repository, installed from the wheel your server serves
  at `/v1/sdk/python` (or `pip install ./clients/python` from a checkout). Do not install the public `maxq-python` or
  `@maxqdb/js` packages for a MaxQ server; they are an older API generation.

## Hosted MCP

Connect Antigravity, Claude Code, Cursor, Codex, VS Code, ChatGPT, or any MCP client that supports OAuth 2.1 over
Streamable HTTP.

```text
https://mcp.maxquery.dev/mcp
```

Sign in and approve read access to your account or a single namespace. Hosted MCP signs in with OAuth; no API key is
pasted into chat. Then try this prompt:

> Count my MaxQ runs by status. Read the first failed one. Where did it go wrong?

## Local MCP

Use `@maxqdb/mcp` over stdio for clients without OAuth, write profiles with `fork`, or tenant `audit` and `usage`
access. Local MCP needs a saved profile or `MAXQ_URL`, `MAXQ_API_KEY` and `MAXQ_NAMESPACE` (or `MAXQ_MODE=audit`).
Local MCP clients also expose `maxq://guide`, `maxq://operations`, and `maxq://runs/{run}`.

See [Local MCP setup](mcp/README.md).

## Two sets of tools

Some MaxQ servers (`maxq-server --trace-segments`) describe read-only trace tools of their own, among them `sql`,
and answer with finished text. The clients show these tools as the server describes them and leave out the older
read tools, because a short list is quicker to choose from. Set `MAXQ_ALL_TOOLS=1` for the local MCP server to show
both. `fork` and `usage` stay.

The server's own tools do not show runs that were ingested as token batches, or text that was stored only as byte
tokens. `maxq-agent` and local MCP with `MAXQ_ALL_TOOLS=1` decode recorded and imported runs whose text is stored
only as UTF-8 byte tokens. Token-batch runs are counted by `query` with IDs, but `search` returns no hits and
`replay` answers `not_found`; open them with the Python SDK (`client.s3_rebuild(prefix, run_id)`).

With other servers, and for a hosted connection to an account with several projects, you get `stats`, `search`,
`query`, `replay`, `model_input`, `recall` and `list`; a write profile adds `fork`, `remember` and `forget`. Pass
`namespace` on every call for an account-wide hosted connection. A run whose status is `Unknown` has no known
outcome: `search` for `Failed` or `Succeeded` leaves it out, and some may have failed, so count runs by status and
report `Unknown` too.

## CLI

`@maxqdb/cli` installs two commands. `maxq` asks the server for the trace tools it describes (`schema`, `sql`,
`explain`, `read`); if the server has none, `maxq` says so and you use `maxq-agent` instead.

```sh
maxq help
maxq sql "SELECT status, count(*) FROM runs GROUP BY status"
maxq sql "SELECT run_id, steps FROM runs" --save-to runs.csv
```

Its second command, `maxq-agent`, works with every server. Use it to script queries, inspect steps, and share saved
profiles with the local MCP server. With `env` credentials in the environment:

```sh
export MAXQ_URL=... MAXQ_API_KEY=... MAXQ_NAMESPACE=... MAXQ_MODE=read
maxq-agent env query '{"group":"status","limit":0}'
maxq-agent env search '{"status":"Failed","limit":5}'
maxq-agent env replay '{"run":"RUN_ID"}'
maxq-agent env replay '{"run":"RUN_ID","step":0}'
maxq-agent env query '{"filter":{"field":["status","eq","Failed"]},"compare":{"field":["status","eq","Succeeded"]},"top_errors":true,"group":"step.failure","limit":5}'
```

The first command counts runs by status. The second pages failed runs; a run with status `Unknown` may also have
failed, so count `Unknown` too. The third prints a run outline; the fourth reads one zero-based step. The last ranks
common errors in failed runs. `fork` needs a write profile or `MAXQ_MODE=write`; it creates a `Running` child, and
appending or finishing the branch needs the Python SDK. Inspect any saved profile offline before hitting the API:

```sh
maxq-agent lab help
maxq-agent lab schema search
```

Both interfaces show only the operations allowed by the active profile. See [CLI guide](cli/README.md) and [shell
completions](cli/README.md#completion).

## Agent skill and setup guide

The bundled skill in [skills/maxq/SKILL.md](skills/maxq/SKILL.md) teaches agents how to pick the right tool, read
outcomes, write query filters, and handle untrusted trace text. Hosted and local MCP servers expose it as
`skill://maxq/SKILL.md` and `maxq://guide`.

Setup details for a hosted user live at [agent.md](https://app.maxquery.dev/agent.md). For recording runs from an
existing agent process or your own code, the MaxQ Python SDK provides `maxq.capture()`, `AgentSession`,
`chat.ingest` and `python -m maxq.sync`.

## Develop locally

Requires Node.js 22.22.2+, 24.15+, or 26+ and npm. Offline contract tests run without a MaxQ account.

```sh
npm ci --ignore-scripts
npm test
npm run build
```

`npm run build` writes the `@maxqdb/cli` and `@maxqdb/mcp` tarballs to `dist/`.

To run the full server contract against a local `maxq-server` binary:

```sh
MAXQ_SERVER_BIN=/path/to/maxq-server npm test
```

`npm run test:hosted` runs the hosted OAuth and MCP server over HTTP against a stub API, including registration
floods and a database left by the previous release. `npm run test:hosted:dashboard` runs the full consent flow
through the dashboard. Set `MAXQ_DASHBOARD_DIR` to its directory and `MAXQ_SERVER_BIN` to a matching server build.

Set `MAXQ_REQUIRE_SERVER=1` before releases so a missing binary fails the test suite instead of skipping.

## License

Licensed under the [MIT License](LICENSE). See [CONTRIBUTING.md](CONTRIBUTING.md) for development guidelines and
[SECURITY.md](SECURITY.md) to report vulnerabilities.
