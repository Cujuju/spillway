# Agent API

A loopback HTTP API that lets agents read Activity while Spillway runs (#293). Its first use is an A/B ledger: the cost and quota of two paired runs of the same coding slice.

## Finding and calling it

- `<data folder>/agent-api.json` holds `{ "url": "http://127.0.0.1:<port>", "pid": <app pid>, "token": "<token>" }`. The data folder is `%APPDATA%\Spillway` on Windows, `~/Library/Application Support/Spillway` on macOS and `~/.config/Spillway` on Linux; the dev build uses `Spillway Dev`. On macOS and Linux the file is written with mode `0600` (user-readable only); on Windows the per-user profile ACL applies. The OS picks the port and Spillway generates a fresh token on each launch. The file is removed on quit; after a crash it is stale, and connecting fails.
- Authenticate with `Authorization: Bearer <token>`, using `token` from `agent-api.json`. Re-read `agent-api.json` on every launch, as both `url` and `token` change. Every Agent API endpoint is read-only, and this token grants no proxy management access.
- Only `127.0.0.1` and `localhost` are accepted as the Host header (421 otherwise), so a DNS-rebinding page can't reach the API.

## `GET /v1/session-usage`

Parameters, repeatable, 1 to 256 IDs in total:

- `session=<Activity session ID>`: `claude:<session uuid>`, `codex:<thread id>`, `agy:<conversation id>`.
- `thread=<T3 Code thread ID>`: resolved through T3 Code's `statev2.sqlite` to every provider session the thread has used (a thread that switched providers has several). Pass the thread ID exactly as T3 Code stores it in `statev2.sqlite`, including literal `%3A` in delegated-task IDs, and URL-encode that string once (`%` → `%25`): for example, `delegate%3Aabc123` is sent as `thread=delegate%253Aabc123`. If any thread has no session, the call returns 422 with `unresolved`, rather than reporting the set without it.

The 200 body is `{ threads: { <thread>: [<session>…] }, report: SessionSetReport }` (`src/shared/sessionUsage.ts`).

### What is counted

- **The set**: each queried session plus every descendant. A descendant is a session whose recorded `parentSessionId` is in the set (subagent, fork or compaction, followed transitively), or whose ID is `<member>:agent:<id>` (the proxy's subagent form). Links that arrive late (`relinkParents`) count from the next call on. Nothing else is summed: there are no time windows, accounts or name matches.
- **Requests**: the retained, deduplicated rows Activity shows. A request seen by both the proxy and a client log counts once. Cost is the accounting ledger's recorded cost, else list price at the request's time; unpriced models are counted in `unpricedRequests`, not as free.
- **Tokens**: for input across providers, read `uncachedInputTokens` (prompt tokens neither read from nor written to cache) and `promptTokens` (every prompt token, cached or not). Every `counts` and `total` carries both, computed per request from its provider, so they add up correctly across a thread that switched providers or an orchestrator ledger over its child threads. Raw `inputTokens` keeps each provider's meaning: Claude reports uncached input only; Codex includes cache reads and writes; Antigravity and Gemini include cache reads. Compare raw `inputTokens` only within one provider (`byModel`).
- **Freshness**: the writer worker answers after every proxy event queued before the call. Client-log imports (Claude Code transcripts, Codex rollouts) can land seconds later, so read a run after it has finished.

### Retention

Hourly totals aren't keyed by session, so a session set can only be measured from retained requests. Retention (Settings → Activity, default 35 days) deletes request rows but keeps their accounting identities. The report uses those identities to detect requests of the set that aged out:

- `status: "expired"`: some requests of the set are no longer retained. `expired` lists their count, cost and sessions. `total`, `byModel` and `quota` are null, because a partial sum would understate the run. A descendant recorded only through a parent link drops off the list when its last request ages out, by which point its ancestor's earlier first request has also aged out and made the report `expired`. If the ancestor's earlier requests were never recorded, as when a fork's client log is imported without its parent's earlier log, the report can be `complete` without the fork.
- `status: "unknown"`: a queried session has no record (wrong ID, or its requests haven't arrived yet). Totals are null.
- `status: "complete"`: every request of the set is retained.

To keep a run measurable, read its ledger before it ages out.

### Quota

`quota.shares` estimates the share of each account's quota windows the set used: the set's cost on that account and model ÷ the window's implied dollar value per 100% (`estimateQuotaWindows`, the same estimate as Compare's plan reach). It's an estimate, not a reading. Polled quota percentages also move with every other session on the account, so they can't be attributed to one set. Cost with no account (e.g. a client log without a proxy match) or no window estimate is in `unestimatedCostUsd`, per bucket.

## Mapping T3 Code runs to sessions

Verified 2026-11-28 with `delegate_task` children on each provider:

| T3 Code driver | Activity session ID | Example |
| --- | --- | --- |
| `codex` | `codex:<nativeThreadRef.nativeId>` | `codex:01a2258b-6488-7722-8c92-2d4fc8d23c19` |
| `claudeAgent` | `claude:<nativeThreadRef.nativeId>` | `claude:ae1d3e81-36db-44b3-b409-48ba92d38ecb` |
| `antigravity` | `agy:<nativeThreadRef.nativeId>` | `agy:84112528-0e88-423a-a8d7-f962140aaf94` (client log) |

- A `delegate_task` child or a new T3 thread is its own **root** session: Spillway records no `parentSessionId` linking it to the orchestrator. An orchestrator's ledger should therefore pass its own thread plus each child's `childThreadId` as `thread=`.
- T3 Code's tools don't show the native ID. `thread=` resolves it, and Spillway already reads T3 Code's database for conversation names.
- A Claude provider session's assistant item IDs (`msg_…`) equal the recorded `upstreamId`. Codex item IDs (`msg_…`) are not its response IDs (`resp_…`).
