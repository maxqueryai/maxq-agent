# MaxQ MCP

Find runs, count outcomes, inspect steps and tool results, reconstruct and fork runs, and keep persistent memories. Recording, branch finishing and token-batch reads use the MaxQ Python SDK.

## Hosted MCP

Point any OAuth 2.1 client at the hosted read server:

```text
https://mcp.maxquery.dev/mcp
```

Sign in and approve access to an account or namespace. Never paste a key into chat. Use local stdio without OAuth, for `fork` writes, or for `audit`.

## Local

Install `@maxqdb/mcp` (Node.js 22.22.2+, 24.15+, or 26+).

```sh
npm install -g --ignore-scripts @maxqdb/mcp
command -v maxq-mcp
```

Reuse a saved profile, or create a read key in [Keys](https://app.maxquery.dev/keys), replace `my-corpus` with your namespace, and enter the key at the prompt.

```sh
maxq-mcp connect lab https://api.maxquery.dev read my-corpus
```

For another server pass its base URL instead, e.g. `https://your-maxq-base-url`.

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
| Read | `stats`, `search`, `query`, `replay`, `model_input`, `recall`, `list` |
| Write | `stats`, `search`, `query`, `replay`, `model_input`, `recall`, `list`, `fork`, `remember`, `forget` |
| Audit | `usage`, `audit` |

Memory tools (`remember`, `recall`, `forget`, `list`) store durable agent memories as trace runs in dataset `memory` with any read or write profile (`remember` and `forget` need write). `remember` supersedes an older memory with the same kind and subject; `forget` deletes the whole group, including superseded versions. Memory content, subject, tags and source_run are stored in clear text; known secret forms are refused before writing, but never store passwords, API keys or tokens. Memory runs carry outcome `Unknown` so they never count as successful agent runs.

Servers with `--trace-segments` describe read-only `schema`/`sql`/`explain`/`read` tools; they replace these read tools unless `MAXQ_ALL_TOOLS=1`, and omit token-batch runs and byte-only text. `replay` decodes recorded/imported UTF-8 byte-token text. Token-batch runs are counted by `query` with IDs, but `search` has no hits and `replay` says `not_found`; open them with Python `client.s3_rebuild(prefix, run_id)`. `fork` creates a `Running` engine child (not ATIF) after confirmation; finish with Python `AgentSession.resume` + `finish`; ATIF uses `fork_atif_from_step`.

Keys live in `~/.config/maxq` (`0600`; rotate with `maxq-mcp lab renew`). See [agent.md](https://app.maxquery.dev/agent.md) for setup.

`save_to` writes all rows of a result to a file in the folder where the MCP server runs; it never replaces a file it did not write itself. Calls above your plan's limits wait up to 45 s for their turn before they fail with `busy`. Results end with `tokens remaining: X`. Never retry `fork` automatically: without the same `child_run_id`, a retry creates a second branch; reuse the `child_run_id` if the outcome is uncertain.
