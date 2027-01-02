# MaxQ MCP server and CLI

MaxQ is a database for agent traces. A run is one complete trace: ordered messages, tool calls and arguments, tool
results, errors, and whether the task succeeded. This package connects agents to MaxQ over MCP or from the command
line to find runs, count outcomes, read what the agent did and what tools returned, reconstruct the input before a
step, fork, append and finish runs, and read usage and audit records.

Pick the surface by task:

- **Read, search, reconstruct and branch runs**: hosted MCP (OAuth sign-in), local MCP (`@maxqdb/mcp`), or the
  `maxq-agent` CLI. This includes token-batch runs through `replay`, zero-based prompt history through
  `prompt_before`, and a write profile with `fork`, `append` and `finish` for engine and ATIF runs.
- **Record runs or use the Python SDK directly**: use the MaxQ Python SDK (`MaxQClient`, `AgentSession`, `maxq.chat`)
  from the MaxQ repository, installed from the wheel your server serves at `/v1/sdk/python` (or
  `pip install ./clients/python` from a checkout). Do not install the public `maxq-python` or `@maxqdb/js` packages
  for a MaxQ server; they are an older API generation.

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

Use `@maxqdb/mcp` over stdio for clients without OAuth, write profiles with `fork`, `append` and `finish`, or tenant
`audit` and `usage` access. Local MCP needs a saved profile or `MAXQ_URL`, `MAXQ_API_KEY` and `MAXQ_NAMESPACE` (or
`MAXQ_MODE=audit`). Local MCP clients also expose `maxq://guide`, `maxq://operations`, and `maxq://runs/{run}`.

See [Local MCP setup](mcp/README.md).

## Two sets of tools

Some MaxQ servers (`maxq-server --trace-segments`) describe read-only trace tools of their own, among them `sql`,
and answer with finished text. The clients show these tools as the server describes them and leave out the older
read tools, because a short list is quicker to choose from. Set `MAXQ_ALL_TOOLS=1` for the local MCP server to show
both. `fork`, `append`, `finish`, `usage` and `audit` stay; `remember` and `forget` need a write profile (and on local
MCP also `--memory` or `MAXQ_MEMORY=1`).

The server's own tools do not show token-batch runs or text stored only as byte tokens. `maxq-agent` and local MCP
with `MAXQ_ALL_TOOLS=1` read token-batch (MQIN) runs with `replay`; see [Reading runs and inputs](#reading-runs-and-inputs).
`query` accepts `decode: "utf8-bytes"` for runs whose token IDs are UTF-8 bytes (including token-batch runs and
byte-level recordings), so `text`, `context`, `top_errors` and `missing_text_steps` cover them. `search` remains
metadata search over recorded and imported runs; an empty final page on a non-empty namespace returns `status_counts`
(including `no_status` when present) and a note, and `query` with `group: "status"` reports `no_status`.

With other servers, and for a hosted connection to an account with several projects, you get `stats`, `search`,
`query`, `replay`, `model_input`, `prompt_before`, `recall` and `list`; a write profile adds `fork`, `append` and
`finish`; `remember` and `forget` need a write profile (and on local MCP also `--memory` or `MAXQ_MEMORY=1`). Pass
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

Its second command, `maxq-agent`, works with every server. Use it to script queries, inspect steps, share saved
profiles with the local MCP server, and finish the branch loop. With `env` credentials in the environment:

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
common errors in failed runs. Replace `env` with a saved profile name when you use one. Inspect any saved profile
offline before hitting the API:

```sh
maxq-agent lab help
maxq-agent lab schema search
```

Both interfaces show only the operations allowed by the active profile. See [CLI guide](cli/README.md) for token-batch
paging, prompt history, branching and [shell completions](cli/README.md#completion).

## Reading runs and inputs

`replay` opens recorded, imported and token-batch (MQIN) runs. A token-batch run stores only step roles and token IDs:
it has no messages, tool calls, timestamps, model or recorded outcome, so its status is `Unknown` (neither `Failed`
nor `Succeeded`) and its outline shows roles, token lengths and token offsets.

```sh
maxq-agent env replay '{"run":"RUN_ID","decode":"utf8-bytes"}'
maxq-agent env replay '{"run":"RUN_ID","step":1,"decode":"utf8-bytes","tokens":true,"token_start":0,"token_limit":200}'
maxq-agent env replay '{"run":"RUN_ID","failed_only":true,"decode":"utf8-bytes"}'
```

`decode: "utf8-bytes"` decodes token IDs below 256 as UTF-8 bytes for previews and step text (`text_source:
"utf8-bytes"`, or `text_error` for invalid UTF-8; IDs >= 256 fail with `cannot_decode`). It is for UTF-8-byte token
runs, not subword tokenizers. With `step`, `tokens: true` pages raw token IDs by `token_start` and `token_limit`,
returning `tokens_truncated` when the page is short of the step and `next_token_start` when more remain. `failed_only` on a token-batch run has no
structured failures to use: with `decode` it shows steps whose decoded text matches error patterns plus the final
step (`derived_errors`, `derived_error: true` and a `hint`); without `decode` it shows only the final step.

`prompt_before` rebuilds the input before one zero-based engine step k (`0..step_count`, the same indexing as
`replay`), while `model_input` reconstructs a one-based ATIF prompt:

```sh
maxq-agent env prompt_before '{"run":"RUN_ID","step":2}'
maxq-agent env prompt_before '{"run":"RUN_ID","step":2,"message_offset":0,"message_limit":20,"max_chars":4000,"tokens":true,"token_offset":0,"token_limit":1000}'
maxq-agent env model_input '{"run":"ATIF_RUN_ID","step":2,"message_offset":0,"message_limit":10,"max_chars":8000}'
```

Chat recordings return the recorded messages before the step and their concatenated recorded step tokens
(`token_provenance: "recorded_step_ids"`). ATIF runs map the engine step to its one-based `atif_step_id` and return the
rebuilt prompt (replay outlines include `atif_step_id` and `atif_step_count`). Plain engine recordings reconstruct
roles and best-effort text, preserve recorded tool calls as `tool_calls: [{name, call_id}]`, and mark steps whose text
was not recorded with `content: null` and `content_recorded: false` plus a note. Token-batch runs point to `replay`
(`token_batch_run`). `model_input` accepts only ATIF runs (`not_atif` points to `prompt_before`) and pages prompts
with `message_offset`, `message_limit`, `max_chars` (`content_truncated`/`reasoning_truncated`), and with
`tokens: true` `token_offset`/`token_limit`, returning `messages_total`/`next_message_offset` and
`prompt_token_count`/`next_token_offset`.

## Branching a run

Write operations need a write profile or `MAXQ_MODE=write` and only edit recorded runs. They take no reward input:
append records steps and an optional status, and finish records `status` (`Succeeded`, `Failed` or `Cancelled`) with
optional ATIF `final_metrics`; a run closed with status `Unknown` (no recorded outcome) can have its outcome told once
with `finish`. Imported and token-batch runs are read-only here.

Engine runs fork at a zero-based `step` (inclusive), append engine steps, and finish with a status:

```sh
maxq-agent env fork '{"run":"RUN_ID","step":2,"confirm":true}'
maxq-agent env append '{"run":"CHILD_RUN_ID","steps":[{"role":"Assistant","text":"fixed"}]}'
maxq-agent env finish '{"run":"CHILD_RUN_ID","status":"Succeeded"}'
```

Engine steps take `{message}` (a chat message object encoded as JSON bytes), `{role, text}` (UTF-8 bytes on a
byte-tokenizer run), or `{role, tokens}` (raw token IDs). ATIF runs use `atif_step`, `atif_steps` and optional
`final_metrics`:

```sh
maxq-agent env fork '{"run":"ATIF_RUN_ID","atif_step":1,"confirm":true}'
maxq-agent env append '{"run":"CHILD_RUN_ID","atif_steps":[{"source":"agent","message":"fixed"}]}'
maxq-agent env finish '{"run":"CHILD_RUN_ID","status":"Succeeded"}'
```

`fork` requires `confirm: true` after explicit user confirmation and returns the child run (`run_id`). ATIF `atif_step`
is the number of one-based ATIF steps kept (0 keeps none); `child_session_id` defaults to a fresh UUID and must differ
from the parent session. ATIF forks copy the parent ATIF document with a new session, keep the logged-ID setting,
drop `final_metrics`, and return `session_id` and `atif_step_count`. `append` accepts exactly one of `steps` or
`atif_steps` (ATIF step objects get the next contiguous `step_id`; metrics token IDs require a logged-ID run) and an
optional `status` to close in the same write. `finish` updates the ATIF document when present; repeating it with the
same status and no `final_metrics` (or, on ATIF, equal `final_metrics`) returns the run unchanged, while another change
on a finished run returns `already_finished`. On a run closed with status `Unknown` (no recorded outcome), `finish`
records the outcome once with no steps and no `final_metrics`; segmented runs still refuse the status. `append` returns
`run_closed` for a finished run and `unknown_outcome_run` for one closed without an outcome. `append` and `finish`
accept an optional `request_id` (1–128 bytes; on a server that supports it, generated if omitted and named in an
uncertain-outcome error). A supporting server stores the same call and content once for the same ID and returns the
run as it is now, even after another writer advanced the run or the first append closed it; a different change needs
a new ID. Older servers without `request_id` are detected once per URL: if the caller omits it, no `request_id` is
sent and writes work as before (a generated ID is omitted and not named in uncertain errors; finishing a closed
`Unknown` outcome stays refused). A caller-supplied `request_id` is always sent; if the server refuses it, the call
fails with a clear error and nothing is written. Imported runs and token-batch runs are read-only here. Other failures name the recovery step
in `hint`/`next`.

On a chat/ATIF run, `step` (zero-based engine index from `replay`) and `atif_step` (one-based ATIF step count) are different indexes: an ATIF fork keeps ATIF steps and projects only message steps, so observation tool results stay in the copied ATIF document but are not separate engine steps of the child. To branch at zero-based engine step j with the same engine prefix (including tool-result steps), use the Python SDK `MaxQClient.fork_run(prefix, parent_run_id, at_step=j)` and then `finish` (or `AgentSession.resume(...).finish(status=...)`). When the parent has an ATIF document, the `fork_run` child keeps a cut copy of the parent ATIF document with `session_id` set to the child run ID, so ATIF prompt tools and `atif_steps` work on the child. Children of chat, synced-session and imported parents have no ATIF document: continue those with engine `steps`, and use `prompt_before` instead of `model_input`.

## Lost answers and retries

Transient read failures set `retryable: true`; a broken or empty read answer can be retried after checking. Treat a
write whose answer was lost as uncertain:

- **append**: check the run step count with `replay` before retrying. If the new steps are there, do not append again;
  otherwise retry with the same arguments. With a `request_id` on a supporting server, repeat the same call and
  content with that ID instead; the server stores it once even after another writer advanced the run or the first
  append closed it.
- **finish**: check the run status with `replay` before retrying. If it already shows the intended final status, do
  not retry; otherwise retry with the same arguments. With a `request_id` on a supporting server, repeat the same call
  and content with that ID instead; use the ID named in the uncertain-outcome error when one was not supplied, and a
  new ID for each change.
- **fork**: never retry automatically with a new ID. Reuse the same `child_run_id` (engine) or `child_session_id`
  (ATIF), or search by `parent_run_id` first.

## Agent skill and setup guide

The bundled skill in [skills/maxq/SKILL.md](skills/maxq/SKILL.md) teaches agents how to pick the right tool, read
outcomes, write query filters, reconstruct inputs, branch runs and handle untrusted trace text. Hosted and local MCP
servers expose it as `skill://maxq/SKILL.md` and `maxq://guide`.

Setup details for a hosted user live at [agent.md](https://app.maxquery.dev/agent.md). For recording runs from an
existing agent process or your own code, the MaxQ Python SDK provides `maxq.capture()`, `AgentSession`, `chat.ingest`
and `python -m maxq.sync`.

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
