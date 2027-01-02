# MaxQ CLI

Find failed runs, count outcomes, read what an agent did and what its tools returned, reconstruct runs and their
prompt inputs, fork and finish runs, and keep persistent memories from the terminal.

## Install

Install with Node.js 22.22.2+, 24.15+, or 26+.

```sh
npm install -g --ignore-scripts @maxqdb/cli
```

This installs two commands. `maxq` asks the tools that some servers describe themselves (`schema`, `sql`, `explain`,
`read`, enabled with `--trace-segments` on the server). `maxq-agent` manages profiles and has operations that work
with every server, including token-batch replay, prompt history, and the fork/append/finish loop.

To record runs (capture, ingestion, local session sync), use the MaxQ Python SDK from the wheel the server serves at
`/v1/sdk/python` (or `pip install ./clients/python` from a checkout). The public `maxq-python` and `@maxqdb/js`
repositories are an older API generation.

## Connect

Create a read key in [Keys](https://app.maxquery.dev/keys). Replace `my-corpus` with your namespace name and enter
the key at the hidden prompt. `lab` names the local profile. For hosted MaxQ use `https://api.maxquery.dev`; for
another server pass its base URL, for example `https://your-maxq-base-url`.

```sh
maxq-agent connect lab https://api.maxquery.dev read my-corpus
```

To run without saving a profile on disk, inject `MAXQ_URL`, `MAXQ_API_KEY`, `MAXQ_MODE`, and `MAXQ_NAMESPACE` from
your secret manager, as in the `env` profile below.

## Find failed runs and outcomes

```sh
maxq help
maxq sql "SELECT status, count(*) FROM runs GROUP BY status"
maxq read RUN_ID
maxq sql "SELECT run_id, steps FROM runs" --save-to runs.csv
```

The `maxq` commands, their flags and their help come from the server. The first required parameter needs no name,
the others are flags. Answers are plain text on stdout. Errors go to stderr with exit status 1. `--save-to` writes
every row to a new `.json`, `.jsonl`, `.csv` or `.txt` file inside the current folder and prints only the first
rows; it refuses paths outside that folder and files that already exist. Displayed output removes ANSI escapes
and hidden bidi overrides by default, in text and JSON alike; pass `--raw` for exact bytes. Files written by
`--save-to` contain the rows as returned. If the server has no such tools, `maxq` says so; use `maxq-agent` below.

```sh
maxq-agent lab stats
maxq-agent lab query '{"group":"status","limit":0}'
```

A run with status `Unknown` has no known outcome: `Failed` and `Succeeded` both leave it out, and some may have failed. Search for `Unknown` too and report it separately.

```sh
maxq-agent lab search '{"status":"Failed","limit":5}'
maxq-agent lab search '{"status":"Unknown","limit":5}'
```

Copy a run ID from the results and replace `RUN_ID` below to print the step outline, then the first zero-based step.

```sh
maxq-agent lab replay '{"run":"RUN_ID"}'
maxq-agent lab replay '{"run":"RUN_ID","step":0}'
maxq-agent lab prompt_before '{"run":"RUN_ID","step":0}'
```

To rank common errors in failed runs, for example:

```sh
maxq-agent lab query '{"filter":{"field":["status","eq","Failed"]},"compare":{"field":["status","eq","Succeeded"]},"top_errors":true,"group":"step.failure","limit":5}'
```

`top_errors` only lists an error line seen in at least `error_min_runs` runs (default 3); if fewer runs match, lower it to 1. `search` covers recorded and imported runs; token-batch runs are absent, and an empty final page on a non-empty namespace returns `status_counts` (including `no_status` when present) and a note. `query` with `group: "status"` reports `no_status` separately. `query` accepts `decode: "utf8-bytes"` for runs whose token IDs are UTF-8 bytes, so `text`, `context`, `top_errors` and `missing_text_steps` cover them.

## Token-batch and prompt inputs

Token-batch (MQIN) runs store only step roles and token IDs: no messages, tool calls, timestamps, model or recorded
outcome. Their status is `Unknown` (neither `Failed` nor `Succeeded`). `replay` opens them:

```sh
maxq-agent env replay '{"run":"RUN_ID","decode":"utf8-bytes"}'
maxq-agent env replay '{"run":"RUN_ID","step":1,"decode":"utf8-bytes","tokens":true,"token_start":0,"token_limit":200}'
maxq-agent env replay '{"run":"RUN_ID","failed_only":true,"decode":"utf8-bytes"}'
```

`decode: "utf8-bytes"` decodes token IDs below 256 as UTF-8 bytes (`text_source: "utf8-bytes"`, or `text_error` for
invalid UTF-8; IDs >= 256 fail with `cannot_decode`). It is for UTF-8-byte token runs, not subword tokenizers. With
`step`, `tokens: true` pages raw IDs with `token_start` and `token_limit`, returning `tokens_truncated` when the
page is short of the step and `next_token_start` while more remain. `failed_only` on token-batch runs has no structured failures: with `decode` it
shows steps whose decoded text matches error patterns plus the final step (`derived_errors`, `derived_error: true`,
`hint`); without `decode` it shows only the final step.

`prompt_before` rebuilds the input before one zero-based engine step k (`0..step_count`, same indexing as `replay`):

```sh
maxq-agent env prompt_before '{"run":"RUN_ID","step":2}'
maxq-agent env prompt_before '{"run":"RUN_ID","step":2,"message_offset":0,"message_limit":20,"max_chars":4000,"tokens":true,"token_offset":0,"token_limit":1000}'
```

Chat recordings return the recorded messages before the step and their concatenated recorded step tokens
(`token_provenance: "recorded_step_ids"`). ATIF runs map to the one-based `atif_step_id` and return the rebuilt prompt
(replay outlines include `atif_step_id` and `atif_step_count`). Plain engine recordings reconstruct roles and
best-effort text, preserve recorded tool calls as `tool_calls: [{name, call_id}]`, and mark steps without recorded
text with `content: null` and `content_recorded: false` plus a note. Token-batch runs answer `token_batch_run` and
point to `replay`.

`model_input` takes a one-based ATIF step and pages prompts with `message_offset`, `message_limit`, `max_chars`
(`content_truncated`/`reasoning_truncated`), and with `tokens: true` `token_offset`/`token_limit`, returning
`messages_total`/`next_message_offset` and `prompt_token_count`/`next_token_offset`. On a run without an ATIF
document it returns `not_atif` and points to `prompt_before`.

## Branch and finish a run

Write operations need a write profile and only edit recorded runs. They take no reward input: append records steps
and an optional status; finish records `status` (`Succeeded`, `Failed` or `Cancelled`) and optional ATIF
`final_metrics`, or sets the outcome of a closed `Unknown`-outcome run once. Imported and token-batch runs are
read-only here.

Engine runs fork at a zero-based `step` (inclusive), append engine steps, and finish with a status. With a write profile
named `work`:

```sh
maxq-agent work fork '{"run":"RUN_ID","step":2,"confirm":true}'
maxq-agent work append '{"run":"CHILD_RUN_ID","steps":[{"role":"Assistant","text":"fixed"}]}'
maxq-agent work finish '{"run":"CHILD_RUN_ID","status":"Succeeded"}'
```

Engine steps take `{message}` (a chat message object encoded as JSON bytes), `{role, text}` (UTF-8 bytes on a
byte-tokenizer run), or `{role, tokens}` (raw token IDs). ATIF runs use `atif_step`, `atif_steps` and optional
`final_metrics`:

```sh
maxq-agent work fork '{"run":"ATIF_RUN_ID","atif_step":1,"confirm":true}'
maxq-agent work append '{"run":"CHILD_RUN_ID","atif_steps":[{"source":"agent","message":"fixed"}]}'
maxq-agent work finish '{"run":"CHILD_RUN_ID","status":"Succeeded"}'
```

`fork` needs explicit user confirmation at that exact run and step and rejects calls without `confirm: true`; it
returns the child run. ATIF `atif_step` is the number of one-based ATIF steps kept (0 keeps none); `child_session_id`
defaults to a fresh UUID and must differ from the parent session. ATIF forks start from the parent ATIF document
with a new session, keep the logged-ID setting, drop `final_metrics`, and return `session_id` and `atif_step_count`. `append`
takes exactly one of `steps` or `atif_steps` (ATIF steps get the next contiguous `step_id`; metrics token IDs require
a logged-ID run) and an optional `status` to close in the same write. `finish` returns a finished run unchanged when
the status matches and `final_metrics` is omitted (on ATIF, equal `final_metrics` also returns unchanged); another
change returns `already_finished`. On a run closed with status `Unknown` (no recorded outcome), `finish` can record
the outcome once with no steps and no `final_metrics`; segmented runs still refuse the status. `append` returns `run_closed`
for a finished run and `unknown_outcome_run` for one closed without an outcome. `append` and `finish` accept an
optional `request_id` (1–128 bytes; on a server that supports it, generated if omitted and named in an
uncertain-outcome error). A supporting server stores the same call and content once for the same ID and returns the
run as it is now, even after another writer advanced the run or the first append closed it; a different change needs
a new ID. Older servers without `request_id` are detected once per URL: if the caller omits it, no `request_id` is
sent and writes work as before (a generated ID is omitted and not named in uncertain errors; finishing a closed
`Unknown` outcome stays refused). A caller-supplied `request_id` is always sent; if the server refuses it, the call
fails with a clear error and nothing is written. Imported runs and token-batch runs are read-only here, and
`final_metrics` on a Running engine run returns `not_atif`.

On a chat/ATIF run, `step` and `atif_step` are different indexes: an ATIF fork keeps ATIF steps and projects only message steps, so observation tool results stay in the copied ATIF document but are not separate engine steps of the child. To branch at zero-based engine step j with the same engine prefix (including tool-result steps), use the Python SDK `MaxQClient.fork_run(prefix, parent_run_id, at_step=j)`, then `finish`. When the parent has an ATIF document, the `fork_run` child keeps a cut copy of the parent ATIF document with `session_id` set to the child run ID, so ATIF prompt tools and `atif_steps` work on the child. Children of chat, synced-session and imported parents have no ATIF document: continue those with engine `steps`, and use `prompt_before` instead of `model_input`.

## Persistent memory

Memory operations work with any read or write profile and are stored as trace runs in dataset `memory`. With a write profile named `work`:

```sh
maxq-agent work remember '{"content":"The user timezone is Asia/Tokyo.","kind":"fact","subject":"user.timezone","tags":["profile"],"importance":0.8}'
maxq-agent work recall '{"query":"timezone"}'
maxq-agent work list
maxq-agent work forget '{"subject":"user.timezone","kind":"fact"}'
```

`remember` with the same `kind` and `subject` supersedes the older value; identical content deduplicates. `forget` deletes the whole group, including superseded versions, and needs a write profile. `recall` and `list` also work with a read profile. On the local MCP server `recall` and `list` follow the profile while `remember` and `forget` need `--memory` or `MAXQ_MEMORY=1`. Memory content, subject, tags and source_run are stored in clear text; known secret forms are refused before writing, but never store passwords, API keys or tokens. Memory runs carry outcome `Unknown` so they never count as successful agent runs; filter by dataset when counting.

## Scripts

Operations write JSON to stdout. Errors write JSON to stderr and exit with status 1. After either, the last line
of stderr is `tokens remaining: X`, an estimate of how much of that answer was left out (`0` = complete, `X+` = at
least X). Pipes from stdout still receive only JSON. Displayed output removes ANSI escapes and hidden bidi overrides
by default, in JSON and text alike; pass `--raw` for exact bytes. Files written by `--save-to` contain the rows as
returned.

```sh
maxq-agent lab query '{"limit":0,"group":"status"}'
maxq-agent lab schema
```

The first command counts runs by status. The second prints the JSON Schema for every operation available to the
profile.

## Profiles

The CLI and local MCP server share plaintext profiles in `~/.config/maxq` with owner-only permissions (`0600`) on
Unix. Rotate a key with `maxq-agent lab renew`.

To run without saving a profile on disk, inject `MAXQ_URL`, `MAXQ_API_KEY`, `MAXQ_MODE`, and `MAXQ_NAMESPACE` from
your secret manager. Run `maxq-agent env stats` for read or write keys. For audit keys, omit `MAXQ_NAMESPACE` and
run `maxq-agent env usage`.

Run `maxq-agent skill` to print the bundled agent guide. See [agent.md](https://app.maxquery.dev/agent.md) for setup
details.

## Discover operations

`maxq-agent profiles` lists saved profile names. Inspect available operations and input schemas offline without
calling the API.

```sh
maxq-agent lab help
maxq-agent lab help search
maxq-agent lab schema search
maxq-agent lab skill
```

`maxq-agent lab skill` prints the agent guide followed by the operation reference scoped to that profile.

## Completion

Add the line for your shell to its startup file. In Zsh, load completion after `compinit`.

| Shell | Setup |
| --- | --- |
| Bash | `source <(maxq-agent completion bash)` |
| Zsh | `source <(maxq-agent completion zsh)` |
| Fish | `maxq-agent completion fish \| source` |

## Errors

Read `hint` and `next` for the recovery step. Transient read failures set `retryable` to `true`; a broken or empty
read answer can be retried after checking. Treat a lost write answer as uncertain:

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
