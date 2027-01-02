# MaxQ MCP

Find runs, count outcomes, inspect steps and tool results, reconstruct runs and prompt inputs, fork, append and finish
runs, and keep persistent memories. Recording runs (capture, ingestion, local session sync) uses the MaxQ Python SDK.

## Hosted MCP

Point any OAuth 2.1 client at the hosted read server:

```text
https://mcp.maxquery.dev/mcp
```

Sign in and approve access to an account or namespace. Never paste a key into chat. Use local stdio without OAuth, for `fork`, `append` and `finish` writes, or for `audit`.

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

Use the printed path in `mcpServers`; MCP Skills clients load `skill://maxq/SKILL.md` after restart. Add `--memory` to the server args (or set `MAXQ_MEMORY=1`) to expose the memory write tools (`remember` and `forget`).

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
| Read | `stats`, `search`, `query`, `replay`, `model_input`, `prompt_before`, `recall`, `list` |
| Write | `stats`, `search`, `query`, `replay`, `model_input`, `prompt_before`, `fork`, `append`, `finish`, `recall`, `list` |
| Audit | `usage`, `audit` |

Memory read tools (`recall`, `list`) follow the profile on local stdio servers; the memory write tools (`remember`, `forget`) are opt-in and need `--memory` or `MAXQ_MEMORY=1` on a write profile. Hosted read connections include `recall` and `list`. The `maxq-agent` CLI exposes `remember` and `forget` with a write profile and `recall`/`list` with either profile. They store durable agent memories as trace runs in dataset `memory`. `remember` supersedes an older memory with the same kind and subject; `forget` deletes the whole group, including superseded versions. Memory content, subject, tags and source_run are stored in clear text; known secret forms are refused before writing, but never store passwords, API keys or tokens. Memory runs carry outcome `Unknown` so they never count as successful agent runs.

Servers with `--trace-segments` describe read-only `schema`/`sql`/`explain`/`read` tools; they replace these read tools unless `MAXQ_ALL_TOOLS=1`, and omit token-batch runs and byte-only text.

### Reading runs and inputs

`replay` opens recorded, imported and token-batch (MQIN) runs. Token-batch runs store only step roles and token IDs: no messages, tool calls, timestamps, model or recorded outcome, so their status is `Unknown`. Pass `decode: "utf8-bytes"` for UTF-8-byte token runs (IDs >= 256 fail `cannot_decode`; invalid UTF-8 sets `text_error`), `tokens: true` with `step` and `token_start`/`token_limit` for paged raw IDs (`tokens_truncated`, `next_token_start`), and `failed_only: true` with `decode` to scan decoded text for error patterns (`derived_errors`, `derived_error: true`, `hint`); without `decode`, `failed_only` returns only the final step. `decode` is not for subword tokenizers. `query` accepts `decode: "utf8-bytes"` so `text`, `context`, `top_errors` and `missing_text_steps` cover UTF-8-byte runs; `search` covers recorded and imported runs and returns `status_counts` (including `no_status` when present) on an empty final page of a non-empty namespace; `query` group `status` also reports `no_status`.

`prompt_before` rebuilds the input before zero-based engine step k (`0..step_count`, same indexing as `replay`). Chat recordings return recorded messages and concatenated recorded step tokens (`token_provenance: "recorded_step_ids"`). ATIF runs map to one-based `atif_step_id` and return the rebuilt prompt. Plain engine recordings reconstruct roles/text, preserve recorded tool calls as `tool_calls: [{name, call_id}]`, and mark missing text with `content: null` and `content_recorded: false` plus a note. Token-batch runs answer `token_batch_run` and point to `replay`. `model_input` takes one-based ATIF steps and pages with `message_offset`, `message_limit`, `max_chars` (`content_truncated`/`reasoning_truncated`), and with `tokens: true` `token_offset`/`token_limit`; without ATIF it returns `not_atif` and points to `prompt_before`.

### Branching runs

Write tools only edit recorded runs and take no reward input. `fork` requires `confirm: true` after explicit user confirmation and returns the child run. Engine runs use zero-based `step` (inclusive); ATIF runs use `atif_step` (number of one-based steps kept, 0 keeps none) and optional `child_session_id` (default fresh UUID, must differ from the parent). ATIF forks copy the parent ATIF document with a new session, keep the logged-ID setting, drop `final_metrics`, and return `session_id` and `atif_step_count`. `append` takes exactly one of `steps` (engine: `{message}`, `{role, text}` or `{role, tokens}`) or `atif_steps` (ATIF objects with auto contiguous `step_id`; token IDs need a logged-ID run) plus optional `status` to close in the same write. `finish` sets `status` (`Succeeded`, `Failed` or `Cancelled`) and optional ATIF `final_metrics`; repeating the same status returns unchanged when metrics are omitted (or on ATIF, equal), and other changes on a finished run return `already_finished`. On a run closed with status `Unknown` (no recorded outcome), `finish` can record the outcome once with no steps and no `final_metrics`; segmented runs still refuse the status. `append` returns `run_closed` for a finished run and `unknown_outcome_run` for one closed without an outcome. `append` and `finish` accept an optional `request_id` (1–128 bytes; on a server that supports it, generated if omitted and named in an uncertain-outcome error). A supporting server stores the same call and content once for the same ID and returns the run as it is now, even after another writer advanced the run or the first append closed it; a different change needs a new ID. Older servers without `request_id` are detected once per URL: if the caller omits it, no `request_id` is sent and writes work as before (a generated ID is omitted and not named in uncertain errors; finishing a closed `Unknown` outcome stays refused). A caller-supplied `request_id` is always sent; if the server refuses it, the call fails with a clear error and nothing is written. Imported and token-batch runs are read-only here. On a chat/ATIF run, `step` and `atif_step` are different indexes: an ATIF fork keeps ATIF steps and projects only message steps, so observation tool results stay in the copied ATIF document but are not separate engine steps of the child. To branch at zero-based engine step j with the same engine prefix (including tool-result steps), use Python `MaxQClient.fork_run(prefix, parent_run_id, at_step=j)`, then `finish`. When the parent has an ATIF document, the `fork_run` child keeps a cut copy of the parent ATIF document with `session_id` set to the child run ID, so ATIF prompt tools and `atif_steps` work on the child. Children of chat, synced-session and imported parents have no ATIF document: continue those with engine `steps`, and use `prompt_before` instead of `model_input`.

Keys live in `~/.config/maxq` (`0600`; rotate with `maxq-mcp lab renew`). See [agent.md](https://app.maxquery.dev/agent.md) for setup.

`save_to` writes all rows of a result to a file in the folder where the MCP server runs; it never replaces a file it did not write itself. Calls above your plan's limits wait up to 45 s for their turn before they fail with `busy`. Results end with `tokens remaining: X`.

Read `hint` and `next` for the recovery step. Transient read failures set `retryable` to true; a broken or empty read answer can be retried after checking. Treat a lost write answer as uncertain: for `append`, check the run step count with `replay` before retrying (if the new steps are there, do not append again; otherwise retry with the same arguments); for `finish`, check the run status with `replay` (if the intended final status is already recorded, do not retry; otherwise retry with the same arguments); with a `request_id` on `append` or `finish` against a supporting server, repeat the same call and content with that ID instead (the server stores it once even after another writer advanced the run or the first append closed it; use the ID named in the uncertain-outcome error when one was not supplied, and a new ID for each change); never retry `fork` automatically with a new ID: reuse the same `child_run_id` (engine) or `child_session_id` (ATIF), or search by `parent_run_id` first.
