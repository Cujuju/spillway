# Optional ClickHouse long-term store (v2 tables; v2–v5 facts)

Settings → Data → ClickHouse keeps a long-term copy of Spillway's local stores; local retention stays short-term. Export, each store and content inclusion are independently opt-in; turning export on selects every store. Configure an HTTP(S) origin, database (default `spillway`) and `tablePrefix` (default `spillway`). Check (and Create tables, offered when Check finds them missing) handles both `<prefix>_facts` and `<prefix>_pieces`; types compare without layout whitespace, since ClickHouse 26 pretty-prints named tuples. Prefixes are simple SQL identifiers limited to 56 characters so the longest suffix fits the 63-character identifier limit.

## First setup

Spillway never creates the database or user. On the server:

```sql
CREATE DATABASE spillway;
CREATE USER spillway IDENTIFIED BY '<password>' HOST IP '192.168.0.0/16';
GRANT ALL ON spillway.* TO spillway;
```

Then in Spillway: enter endpoint, database, username and password, Save, Check (then Create tables if offered), and turn on Export requests. Named tuples in `request_pieces` are sent as JSON objects, the JSONEachRow default. Errors report status only: 401/403 means credentials or grants; 404 means the database or tables are missing.

Credentials remain in `secrets.bin` and are sent only in ClickHouse authentication headers. Redirects are rejected. Diagnostics hide server responses. Changing destination discards the unsent queue (counted as Discarded) and re-sends everything stored locally; delivery pauses during the change. Discarded is kept per reason (`clickhouse_discards`; a trigger adds each to `clickhouse_export.discarded`): `destination` (re-sent by backfill), `queueCleared` (Clear outbox), `dataCleared` (archive or Activity clear), `sourceGone`, `invalidTime`, `oversized`, and `unattributed`, the remainder of the total from builds that kept no reason. Settings shows the largest reason and lists all on hover. Local unreleased v2 state, outbox and triggers are dropped once with no migration; remote v2 tables are left alone. A fresh local source identity is created.

## Stores and records

| Store | Kinds | Key (`record_key`) |
|---|---|---|
| Traces | `attempt`, legacy `capture`, `finalized`, `snapshot`, wire `capture-start`, `capture-chunk`, `capture-end` (immutable facts) | empty |
| Requests | `request` (Activity `ActivityEvent`: tokens, cost, account, `accountKey`, effort, latency, status), `request-settings`, `account-link`, `coverage` (source, provider, client and match flags) | local row id, settings hash, `[provider, authIndex]`, usage identity |
| Conversation titles | `conversation-title` (`{sessionId,title}`) from T3 Code, Codex and Claude Code | session ID |
| Hourly and daily totals | `total` (`{key,total}`); `at` is the hour start, or local midnight for day totals | total key |
| Usage limits | `usage-sample`, `usage-window`, `usage-span` | sample time; credential\|window\|first reset; credential\|window\|start |
| Drift checks | `canary` | result id |
| Evals and thinking tests | `eval-case` (one per revision; `capture` only with content), `thinking-test`, `eval-replay` (outcome only) | `id:revision`, test id, replay id |

Keyed records change locally (usage merges, repricing, running totals, re-run tests), so each change queues the record again; the newest `seq` per `(source_id, kind, record_key)` is current. SQLite triggers queue a reference on every insert or update of an exported table, so no write path skips export; delivery reads the row's current value. Usage history lives in main-process files and titles in other apps' data, so both are mirrored into `clickhouse_mirror` for the same path. The mirror keeps every record its source still holds (window summaries and spans for a year, past the 14-day sample cutoff) and retires only rows the source no longer pushes. Titles of sessions active in the last day are re-read every five minutes; all retained sessions on startup and when export or the store turns on. Spillway never deletes, alters rows in or truncates ClickHouse tables; local deletes (retention, clears) are not exported, and removing remote data is the user's choice. Before request retention removes a row still awaiting export or backfill, the outbox freezes the event. Other queued records whose rows disappear before upload count as Discarded (`sourceGone`). Enabling export or a store, or changing destination, backfills existing rows.

```sql
-- Current requests.
SELECT * FROM spillway_facts FINAL WHERE kind = 'request'
ORDER BY seq DESC LIMIT 1 BY source_id, record_key, at;
```

## Read-through

When export is enabled, Activity reads metadata from all sources sharing the destination, including current days. Store switches control outbound delivery. Pausing delivery leaves reads enabled. The app issues SELECTs only and combines those results with local history in a worker's temporary tables. Nothing is imported or re-exported. Clearing this device leaves server history visible.

Overview, Compare, Waste, Requests, Traces, Drift, Totals and Thinking use the combined history. Overview’s All time range includes remote totals. A matching local request takes precedence over its exported copy. Proxy usage takes precedence over matching client logs. Hourly totals can survive the loss of request details. These totals still contribute to charts, but cannot recreate a turn, trace or session.

Coverage requires the Requests store on updated devices. Existing identities backfill on upgrade. Completed thinking tests, canaries and saved eval annotations appear alongside local results. Remote eval cases are read-only. The last replay outcome is shown for the current revision. Opening raw exchanges, editing cases and running eval replays require the local capture. Activity doesn't fetch wire chunks or model output for these charts.

In Activity → Thinking → Test on your turns, **Recorded requests** uses the same combined history. It prefers a retained body on the originating device. For a missing local body or a turn from another device, it looks for exported Traces with content from that source. Metadata alone cannot recover an expired body. Wire requests must match their recorded byte counts and hashes. The preview shows how many samples came from ClickHouse.

**Reply quality** and **Task completion** use the latest user prompt alone. **Contextual** also reads the preceding exchange and the recorded final response for sampled tasks. These reads never add downloaded bodies to the local archive or history cache. The exported `thinking-test` record includes outcomes and costs. Saved contextual case revisions stay in the encrypted Activity database on the instance where you saved them, even when ClickHouse content export is enabled.

For Claude settings, **Claude Code history** samples local transcripts on the selected instance. Only prompts matched to retained turns within the Activity filters are eligible. This works with body recording off. The sampler skips duplicate prompts, known automated notices, attachments and likely credentials. Review the sampled text for private information before starting. **Reshuffle** draws again without calling a model. Short follow-ups may lack context, and a clarification can earn a passing grade.

Activity refreshes on open, on return to the foreground and once per minute while visible. Each source uses a sequence watermark and pages in timestamp and sequence order. The newest sequence wins per key, including the timestamp for reused request row IDs. The reader checks distinct sequence counts for late delivery. Each response is limited to 32 MiB and oversized pages are retried with fewer rows. Fetched facts and each source's watermark persist in `history-cache.db` beside `activity.db`, encrypted with the activity database key. Only the history reader opens it: the reader's connection attaches it read-only. A new reader (after five idle minutes or a restart) fetches only rows past the stored watermarks. The cache belongs to one destination and local source, so a change discards it, and an unreadable cache is rebuilt. It moves with the storage folder; data transfer leaves it out. The first read after a destination change downloads every source's history. Temporary SQLite storage for combined tables is capped at one eighth of system RAM or 1 GiB, whichever is smaller. If a read fails, Activity warns and continues with local history. The worker releases its memory after five idle minutes or a destination change.

### Activity → Plans

Plans measures each account over the last 14 days. It divides the API list-price cost of matched requests by the fraction of quota consumed across reliable intervals. For example, $20 matched to 10% of a weekly allowance implies $200 per week. Monthly capacity scales that rate by 30 ÷ 7. It skips reset crossings and assumes no extra resets. This month projects recorded usage through the end of the calendar month, including usage after resets.

For coverage across machines, use the same ClickHouse database and prefix and enable Requests (and Usage limits for cross-machine quota samples) on each machine. Plans reads other sources’ usage samples and requests, plus this source’s requests before local retention. It reads back to the start of the month when needed for the projection. It checks request identities against local history and counts each shared quota movement once. Reads are cached for five minutes. Late exports appear on a subsequent refresh.

Each unique subscription login is identified by a SHA-256 digest of the provider and normalized email (a null digest or `'api-key'` marks API-key traffic to exclude; disabled duplicates do not cancel a unique active login). Spillway persists local `(provider, authIndex)` mappings in `account_links`, exports them as durable `account-link` records under the Requests store, stamps `accountKey` directly onto new `request` rows so path reuse never poisons earlier requests, and continues reading `usage-sample.accounts` for compatibility. Requests for providers without local subscription logins are ignored. Any remaining unmatched remote or legacy accounts are listed in Activity → Plans, where you can manually link them to a local account or ignore them without mutating ClickHouse. If the read fails, Plans labels the local-only result. A successful read cannot detect an installation that never exported its data.

## Facts and content references

`attempt`, `capture`, `finalized` and backfill `snapshot` facts are appended transactionally with archive writes. The encrypted outbox stores metadata and immutable revision range references, never another body copy. Unacknowledged facts are never evicted by byte budget. The 1 GiB threshold only pauses further backfill; live capture references continue queuing. Facts have monotonically increasing sequence IDs. Enabling export or content, or changing destination, backfills retained entries in `(at,id)` order. Clear queue stops backfill; archive clear also clears the queue. Neither retracts remote data.

Request pieces are sent on demand, before the facts referencing them. Preparation includes each unsent request piece once per batch. After the required INSERTs succeed, acknowledgment marks only delivered pieces sent and deletes acknowledged facts. A pieces-only batch can be acknowledged independently before its referencing fact is ready. A destination change resets all sent flags. This resync rule covers dropped or cleared queue rows and backfill without special handling: a piece remains unsent until delivery is acknowledged. Superseded revisions can reference earlier immutable pieces.

Threads with queued body references are retained until delivery is acknowledged, including while capture or export is disabled. Pending backfill protects retained content while references are queued. `contentExpired` and `source-expired` remain readable for historical losses; new retention cannot expire queued content. Metadata-cap deletion does not remove pieces. Policies are `included`, `metadata-only`, `source-unavailable` (capture disabled or absent source), `omitted-size-limit`, and `source-expired`. A backfill snapshot of an entry whose text expired before it was queued sends `source-unavailable` with `capture_state='expired'`; `contentExpired` counts only content lost while queued.

`record_json` is metadata only. Legacy included requests use `request_pieces`; responses and structured frames use `response` and `frames_json`. V3 chunks use the representation below. Exported content is original data, independent of UI email masking. Local body retention resumes after confirmed delivery. Explicit Clear still removes queued content; destination changes keep their existing reset/backfill semantics.

## Remote schema

```sql
CREATE TABLE IF NOT EXISTS default.spillway_facts (
 schema_version UInt16,
 source_id String,
 source_label LowCardinality(String),
 seq UInt64,
 kind LowCardinality(String),
 record_key String,
 trace_id String,
 thread_id String,
 at DateTime64(3, 'UTC'),
 capture_state LowCardinality(String),
 content_policy LowCardinality(String),
 request_pieces Array(Tuple(piece_seq UInt64, offset UInt32, length UInt32)),
 response String CODEC(ZSTD(3)),
 frames_json String CODEC(ZSTD(3)),
 record_json String CODEC(ZSTD(3))
) ENGINE = ReplacingMergeTree
PARTITION BY toYYYYMM(at) ORDER BY (source_id, at, seq);

CREATE TABLE IF NOT EXISTS default.spillway_pieces (
 source_id String,
 thread_id String,
 seq UInt64,
 at DateTime64(3, 'UTC'),
 bytes String CODEC(ZSTD(3))
) ENGINE = ReplacingMergeTree
PARTITION BY toYYYYMM(at) ORDER BY (source_id, thread_id, seq);
```

Checks require exact columns and types, no defaults, these sorting/partition keys, and an unversioned ReplacingMergeTree-family engine. Schema v1 facts tables (no `record_key`) get Upgrade tables, which runs `ALTER TABLE … ADD COLUMN IF NOT EXISTS record_key String AFTER kind`; existing rows read `''`. Shared and Replicated variants accept quoted coordination arguments. `schema_version` is 2 for legacy/keyed facts, 3 for base64-wire chunks and capture boundaries, and 4 for raw-wire chunks. All use the schema v2 tables. Piece sequence IDs identify immutable bytes. Source identity survives clears; replacing the database changes it. Source labels are applied at preparation time.

## Delivery and reconstruction

Batches target at most 1,000 total piece/fact rows and 8 MiB of uncompressed encoded rows. Wire pieces are at most 64 KiB before any encoding, so arbitrary body sizes span bounded batches without omission. A legacy piece/fact larger than the batch target is sent alone, preserving historical bytes. Invalid/oversized newly queued metadata is rejected and counted; retained content is never omitted to fit a batch. Each batch inserts legacy/base64 pieces as JSONEachRow, raw pieces as RowBinary, then facts as JSONEachRow. Each request uses `Content-Encoding: zstd`, `async_insert=1`, `wait_for_async_insert=1`, and `wait_end_of_query=1`. Acknowledgment follows a complete empty response for every insert. Failure or uncertain delivery retains the queue and sent flags for retry. Inserts add one second per 32 KiB to the 15-second diagnostic timeout; retries use exponential backoff capped at five minutes with equal jitter. Successful delivery drains immediately.

**Pause delivery** (`deliveryPaused`) stops uploads persistently across restarts while continuing to queue new facts and pinning queued local bodies. Resuming via Settings or **Retry / resume** continues from the queue without backfilling or resetting sent flags. Inserts that fail with ClickHouse `NOT_ENOUGH_SPACE` (`X-ClickHouse-Exception-Code: 243`) automatically enable delivery pause until resumed.

Delivery is at least once. Use `FINAL` or distinct source/sequence identities; facts are not request counts. Offsets are zero-based bytes in the app. ClickHouse `substring` is one-based, hence `offset + 1`:

For a legacy v2 trace, rebuild one fact chosen by `(source_id, seq)`. The trace may have several revisions and snapshots.

```sql
-- Latest fact with content for a trace.
SELECT source_id, max(seq) AS seq FROM spillway_facts FINAL
WHERE trace_id = {t:String} AND schema_version = 2 AND content_policy = 'included' GROUP BY source_id;

-- That fact's request body.
SELECT p.seq, arrayStringConcat(arrayMap(x -> x.2, arraySort(x -> x.1, groupArray((p.i, substring(c.bytes, p.offset + 1, p.length)))))) AS request
FROM (SELECT source_id, seq, pc.piece_seq AS piece_seq, pc.offset AS offset, pc.length AS length, i
      FROM spillway_facts FINAL ARRAY JOIN request_pieces AS pc, arrayEnumerate(request_pieces) AS i
      WHERE source_id = {s:String} AND seq = {seq:UInt64} AND schema_version = 2) AS p
JOIN spillway_pieces AS c FINAL ON c.source_id = p.source_id AND c.seq = p.piece_seq
GROUP BY p.seq;
```

The synthetic demo destination supports both tables, zstd INSERT bodies, schema checks, retries, partial writes, disconnects and delayed responses without real credentials.


## Reconstructing wire captures (facts v3, v4 and v5)

A capture appends `capture-start`, `capture-chunk` and `capture-end` facts. The chunk record contains the capture UUID, epoch, original journal sequence, direction, zero-based direction offset, WebSocket message index/type/time/end, and `rawBytes`. Its generic `request_pieces` field also references response chunks. Empty WebSocket messages have zero raw bytes and no piece reference. The `response` and `frames_json` columns are empty.

- V3 chunks reference base64 text with `representation: "base64-wire-v2"`. Their reference lengths are in base64 bytes. Decode each chunk separately before concatenating.
- V4 chunks reference original bytes with `representation: "raw-wire-v1"`. Their references have offset zero and length `rawBytes`. The piece ID sets the high bit (bit 63) of the original local ID, giving raw pieces an independent key in the same table. Preserve those `UInt64` values as decimal strings or 64-bit integers in clients.
- V5 chunks (`schema_version = 5`, `representation: "cdc-wire-v1"`, default for new captures via **Deduplicate capture bodies**) split each direction's contiguous raw wire bytes using FastCDC (2 KiB min, 8 KiB normal, 64 KiB max) and store each unique chunk once in `spillway_pieces` under `thread_id = 'cdc-v1'` with bit 62 set on `seq` (`(1 << 62) | chunkId`, disjoint from v3 and v4). A capture's `capture-chunk` facts coalesce WebSocket frames into a direction stream plus a `frames` array of `{frame, type, at, offset, length, end}` boundaries, and `request_pieces` lists the ordered `[piece_seq, 0, length]` chunk references. Local `clickhouse_cdc_chunks` frees compressed bytes on acknowledgment and deletes sent rows after the archive retention window measured from first capture, once queued facts release their references. If the same chunk recurs after eviction, Spillway sends it again under a new ID. Queued v5 outbox rows are not readable by pre-v5 builds: drain or clear the outbox before downgrading.

**Raw bytes for new captures** is off by default. Enable it after updating reconstruction queries and clients. Each capture binds to its format when its start is ingested. Toggling the setting affects future starts. Queued rows and subsequent backfills keep their bound format. Use Clear outbox to discard queued rows deliberately. An older writer can replay retained chunks as v3 using a separate piece ID. A reader must therefore choose the encoding for each chunk fact.

Raw HTTP bodies preserve their original content encoding. WebSocket binary messages preserve application bytes. Body export still requires its own opt-in. Only a terminal `complete` record certifies a finalized observed exchange. Keep partial captures labeled partial.

For v3 and v4 captures, select a specific capture by source ID, trace ID, capture UUID and epoch. The query returns `journal_seq UInt64, chunk String, wire_bytes String` in RowBinary. It excludes v5 facts (which use a capture-local `chunk_seq` instead of the proxy journal sequence), collapses transport retries with `FINAL`, then takes the newest included fact for each original journal sequence. Pieces match on `(source_id, thread_id, piece_seq)`, so ClickHouse can skip unrelated threads. Zero-length markers survive the joins. Unsupported encodings, missing pieces and mismatched extents fail the query.

```sql
WITH
  chunks AS (
    SELECT source_id, thread_id, schema_version, request_pieces,
           JSONExtractUInt(record_json, 'sequence') AS journal_seq,
           JSONExtractRaw(record_json, 'chunk') AS chunk,
           JSONHas(record_json, 'rawBytes') AS has_raw_size,
           JSONExtractUInt(record_json, 'rawBytes') AS raw_size,
           JSONExtractString(record_json, 'representation') AS representation
    FROM spillway_facts FINAL
    WHERE source_id = {source:String} AND trace_id = {trace:String}
      AND JSONExtractString(record_json, 'captureId') = {capture:String}
      AND JSONExtractString(record_json, 'epoch') = {epoch:String}
      AND schema_version != 5
      AND kind = 'capture-chunk' AND content_policy = 'included'
    ORDER BY seq DESC LIMIT 1 BY journal_seq
  ),
  refs AS (
    SELECT *, length(request_pieces) AS piece_count,
           ref.piece_seq AS piece_seq, ref.offset AS piece_offset, ref.length AS piece_length
    FROM chunks LEFT ARRAY JOIN request_pieces AS ref
  ),
  matched_pieces AS (
    SELECT source_id, thread_id, seq, bytes
    FROM spillway_pieces FINAL
    WHERE source_id = {source:String}
      AND thread_id IN (SELECT thread_id FROM chunks)
  ),
  decoded AS (
    SELECT f.*, p.seq AS stored_seq,
           substring(p.bytes, f.piece_offset + 1, f.piece_length) AS stored_bytes,
           if(f.schema_version = 3, tryBase64Decode(stored_bytes), stored_bytes) AS wire_bytes
    FROM refs AS f LEFT JOIN matched_pieces AS p
      ON f.source_id = p.source_id AND f.thread_id = p.thread_id AND f.piece_seq = p.seq
  )
SELECT journal_seq, chunk, wire_bytes
FROM decoded
WHERE throwIf(
    schema_version NOT IN (3, 4)
    OR representation != if(schema_version = 4, 'raw-wire-v1', 'base64-wire-v2')
    OR NOT has_raw_size
    OR piece_count != (raw_size > 0)
    OR length(wire_bytes) != raw_size
    OR (raw_size > 0 AND (
      stored_seq = 0 OR bitTest(piece_seq, 63) != (schema_version = 4)
      OR piece_offset != 0 OR length(stored_bytes) != piece_length
      OR (schema_version = 3 AND base64Encode(wire_bytes) != stored_bytes)
      OR (schema_version = 4 AND piece_length != raw_size)
    )),
    'Invalid wire capture chunk'
  ) = 0
ORDER BY journal_seq
SETTINGS join_use_nulls = 0
FORMAT RowBinary;
```

Use the newest terminal fact for the same identity to verify the capture:

```sql
SELECT capture_state, record_json
FROM spillway_facts FINAL
WHERE source_id = {source:String} AND trace_id = {trace:String}
  AND JSONExtractString(record_json, 'captureId') = {capture:String}
  AND JSONExtractString(record_json, 'epoch') = {epoch:String}
  AND kind = 'capture-end'
ORDER BY seq DESC LIMIT 1;
```

Process chunks in journal order and verify contiguous offsets per direction, total `requestBytes` and `responseBytes`, and the two SHA-256 hashes from the terminal record. For WebSocket, also verify frame counts and continuations, including empty messages, using `frame`, `type`, `at` and `end` from the chunk JSON. Missing terminal metadata or a mismatch means reconstruction is incomplete.

For a v5 (`cdc-wire-v1`) capture, reconstruct each direction stream directly from `thread_id = 'cdc-v1'` pieces in chunk order:

```sql
WITH
  facts AS (
    SELECT source_id,
           JSONExtractUInt(record_json, 'sequence') AS chunk_seq,
           JSONExtractString(record_json, 'direction') AS direction,
           JSONExtractUInt(record_json, 'offset') AS stream_offset,
           JSONExtractUInt(record_json, 'rawBytes') AS raw_size,
           JSONExtractRaw(record_json, 'frames') AS frames_json,
           request_pieces
    FROM spillway_facts FINAL
    WHERE source_id = {source:String} AND trace_id = {trace:String}
      AND JSONExtractString(record_json, 'captureId') = {capture:String}
      AND JSONExtractString(record_json, 'epoch') = {epoch:String}
      AND schema_version = 5 AND kind = 'capture-chunk' AND content_policy = 'included'
    ORDER BY seq DESC LIMIT 1 BY chunk_seq
  ),
  refs AS (
    SELECT f.source_id, f.chunk_seq, f.direction, f.stream_offset, f.raw_size, f.frames_json,
           ref.piece_seq AS piece_seq, ref.offset AS piece_offset, ref.length AS piece_length, idx
    FROM facts AS f
    LEFT ARRAY JOIN f.request_pieces AS ref, arrayEnumerate(f.request_pieces) AS idx
  ),
  pieces AS (
    SELECT source_id, seq, bytes
    FROM spillway_pieces FINAL
    WHERE source_id = {source:String} AND thread_id = 'cdc-v1'
      AND seq IN (SELECT piece_seq FROM refs WHERE piece_seq != 0)
  )
SELECT r.chunk_seq, r.direction, r.stream_offset, r.frames_json,
       arrayStringConcat(arrayMap(x -> x.2, arraySort(x -> x.1, groupArray((r.idx, if(r.piece_seq = 0, '', substring(p.bytes, r.piece_offset + 1, r.piece_length))))))) AS wire_bytes
FROM refs AS r
LEFT JOIN pieces AS p ON r.source_id = p.source_id AND r.piece_seq = p.seq
GROUP BY r.chunk_seq, r.direction, r.stream_offset, r.raw_size, r.frames_json
HAVING throwIf(length(wire_bytes) != r.raw_size, 'Invalid CDC wire capture chunk') = 0
ORDER BY r.chunk_seq
FORMAT RowBinary;
```

No server configuration or remote deletion is performed by this change. Body size is independent of insert size. Capture, export and search/display limits are separate: display/search previews can be limited while complete original bytes remain retained and exported.
