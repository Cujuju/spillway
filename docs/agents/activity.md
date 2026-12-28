# Activity and reports

## History and session trees

- ClickHouse read-through (`src/main/activityHistory.ts`, `docs/clickhouse-export.md`) uses SELECTs only. Activity combines source-keyed metadata with local rows in a private reader’s TEMP schema. Fetched facts and per-source watermarks persist in the reader-only, encrypted `history-cache.db` (attached read-only, keyed to the destination and local source), so a new reader fetches only the delta. Never import remote history into the writer or enqueue it for export. Plans keeps its bounded quota reader.
- Thinking report, Overview Compare and test plans read turns through `RetainedTurns` (`src/main/retainedTurns.ts`) on the writer or the Activity history worker: the range's days plus the rest of every session tree they touch, kept current from a TEMP-trigger log of changed rows (another connection's commit reloads). A report that also runs other reads wraps them in `RetainedTurns.snapshot()` so both share one transaction; a caller-owned transaction gets uncached turns. Relink usage identities with `UPDATE`, never `INSERT OR REPLACE`. Never group a time-cut subset of requests; turns and subagents cross range edges.
- Drift, Waste and rate-limit health read decoded requests through one `RetainedRequests` (`src/main/retainedRequests.ts`) per connection; totals through `ActivityTotalsCache`. Both re-read only the rows named in `activity_changes`. A report that needs another request field adds it to `RequestFacts`. Days unread for 5 minutes are released.

## Client logs, timing and drift

- Project (`workspace` on a request) comes only from client logs: the folder the conversation started in, resolved by `src/main/projectFolder.ts` at import, while the worktree still exists. The nearest parent with a T3 Code worktree record (these outlive deleted worktrees) or a git repository wins, else the folder itself. A proxied request gains it when its log line is matched.
- To re-read logs in a migration, rewind their checkpoints with `refill` as `client-log-project-backfilled-v1` does. Deleting checkpoints brings back history the user cleared.
- Antigravity conversation databases (`src/main/antigravityConversation.ts`): `conversations/<id>.db` beside `brain/`, opened read-only. A step's thinking, timing, tool outcome and model code apply only when its type and input/output/cache-read counts match the transcript; else they stay null. Database-only steps (canceled, interrupted, failed) take the transcript's request identity. agy records no thinking level; effort stays the model-name suffix.
- Timing aggregates (`aggregatesTiming`, `src/shared/activityCounts.ts`): latency and TTFT totals, trace metrics and drift measure the proxy's span only. Client-log timing (agy step timestamps, canceled steps included) stays on its request row.
- Drift (Activity → Drift) reads local and shared requests. Canary probes (`src/main/canaryService.ts`) send `X-CPA-Purpose: canary`, which the fork marks `purpose: "canary"` so they stay out of Activity.

## Contextual Thinking tests

- Keep preview and dispatch on the same masked samples. Only explicit selections reach derivation. Only the original judge sees accepted outcomes. Start consumes a separate single-use approval.
- Keep case revisions in the local writer's `thinking_context_cases`. The run ID deduplicates retried writes. Never add pinned text to `thinking_test_runs`, ClickHouse or history readers.
