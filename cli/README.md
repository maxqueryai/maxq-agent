# MaxQ CLI

Find failed runs, count outcomes, read what an agent did and what its tools returned, reconstruct a run, and keep
persistent memories from the terminal.

## Install

Install with Node.js 22.22.2+, 24.15+, or 26+.

```sh
npm install -g --ignore-scripts @maxqdb/cli
```

This installs two commands. `maxq` asks the tools that some servers describe themselves (`schema`, `sql`, `explain`,
`read`, enabled with `--trace-segments` on the server). `maxq-agent` manages profiles and has operations that work
with every server.

To record runs, finish a fork, read exact chat input, or open token-batch/bulk runs, use the MaxQ Python SDK from the
wheel the server serves at `/v1/sdk/python` (or `pip install ./clients/python` from a checkout). The public
`maxq-python` and `@maxqdb/js` repositories are an older API generation.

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
every row to a `.json`, `.jsonl`, `.csv` or `.txt` file and prints only the first rows. If the server has no such
tools, `maxq` says so; use `maxq-agent` below.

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
```

To rank common errors in failed runs, for example:

```sh
maxq-agent lab query '{"filter":{"field":["status","eq","Failed"]},"compare":{"field":["status","eq","Succeeded"]},"top_errors":true,"group":"step.failure","limit":5}'
```

`maxq-agent` and local MCP with `MAXQ_ALL_TOOLS=1` read recorded and imported runs, including text stored only as
UTF-8 byte tokens. Token-batch runs are counted by `query` with IDs, but `search` returns no hits and `replay` answers
`not_found`; open them with the Python SDK (`client.s3_rebuild(prefix, run_id)`). `fork` creates a `Running` child and
needs explicit confirmation; finish it with the Python SDK. For the route map, see the bundled skill.

## Persistent memory

Memory operations work with any read or write profile and are stored as trace runs in dataset `memory`. With a write profile named `work`:

```sh
maxq-agent work remember '{"content":"The user timezone is Asia/Tokyo.","kind":"fact","subject":"user.timezone","tags":["profile"],"importance":0.8}'
maxq-agent work recall '{"query":"timezone"}'
maxq-agent work list
maxq-agent work forget '{"subject":"user.timezone","kind":"fact"}'
```

`remember` with the same `kind` and `subject` supersedes the older value; identical content deduplicates. `forget` deletes the whole group, including superseded versions, and needs a write profile. `recall` and `list` also work with a read profile. Memory content, subject, tags and source_run are stored in clear text; known secret forms are refused before writing, but never store passwords, API keys or tokens. Memory runs carry outcome `Unknown` so they never count as successful agent runs; filter by dataset when counting.

## Scripts

Operations write JSON to stdout. Errors write JSON to stderr and exit with status 1. After either, the last line
of stderr is `tokens remaining: X`, an estimate of how much of that answer was left out (`0` = complete, `X+` = at
least X). Pipes from stdout still receive only JSON.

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

Read `hint` for the recovery step. Transient read failures set `retryable` to `true`. Never retry `fork` automatically.
If a fork outcome is uncertain, check for the child run ID first and reuse the same `child_run_id` for any manual
retry.
