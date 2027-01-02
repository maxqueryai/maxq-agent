# MaxQ MCP

Find runs, count outcomes, read what the agent did and tools returned, reconstruct and fork runs, and read usage or
audit records. Recording, branch finishing, and token-batch reads use the MaxQ Python SDK.

## Hosted MCP

Point any OAuth 2.1 client at the hosted server for read access:

```text
https://mcp.maxquery.dev/mcp
```

Sign in and approve access to an account or namespace. Never paste a key into chat. Use [local stdio](#local) for
clients without OAuth, `fork` writes, or `audit`.

## Local

Install `@maxqdb/mcp` (Node.js 22.22.2+, 24.15+, or 26+).

```sh
npm install -g --ignore-scripts @maxqdb/mcp
command -v maxq-mcp
```

Reuse a profile, or create a read key in [Keys](https://app.maxquery.dev/keys), replace `my-corpus` with your
namespace, and enter it at the prompt.

```sh
maxq-mcp connect lab https://your-maxq-base-url read my-corpus
```

Use the printed path in `mcpServers`; MCP Skills clients load `skill://maxq/SKILL.md` after restart.

```json
{
  "mcpServers": {
    "maxq": {
      "command": "/absolute/path/to/maxq-mcp",
      "args": ["lab"]
    }
  }
}
```

## Tools by profile

| Profile | Tools with other servers |
| --- | --- |
| Read | `stats`, `search`, `query`, `replay`, `model_input` |
| Write | All read tools plus `fork` |
| Audit | `usage`, `audit` |

Servers with `--trace-segments` may describe read-only `schema`/`sql`/`explain`/`read` tools; they replace these
unless `MAXQ_ALL_TOOLS=1`, and omit token-batch runs and byte-only text. `query` counts token-batch runs but
`replay` cannot open them yet; use Python `client.s3_rebuild`. `fork` creates a `Running` engine child (not ATIF)
after confirmation; finish with Python `AgentSession.resume` + `finish`; ATIF uses `fork_atif_from_step`.

Keys live in `~/.config/maxq` (`0600`; rotate with `maxq-mcp lab renew`). See
[agent.md](https://app.maxquery.dev/agent.md) for setup. A run with `Unknown` status has no known outcome: `Failed`
and `Succeeded` both leave it out, and some may have failed; count by status and report `Unknown` too.
