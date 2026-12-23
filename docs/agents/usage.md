# Usage and pricing

## Windows and reset credits

- Window starts (`src/main/windowStarter.ts`): when a 5-hour `on_use` window is idle, the app calls the fork's `POST /usage/start-window`. Those requests carry `purpose: "window-start"` and stay out of Activity.
- Claude resets: preserve `reset_credits.grants` and send the selected `grant_id`; scope is a display name the proxy derives from `clears` (a model name, else `general`), never upstream `type` or campaign IDs, and unfamiliar limits never block a grant. Refuse unknown or stale selections without substituting another grant. Re-read usage after a claim; never clear cooldowns locally. A `reset` whose re-read failed flags the account `awaitingRefresh` (`src/main/usagePoller.ts`): every surface locks its holds and spends are refused until a credit lookup dated after the spend.
- Reset-credit log (`src/main/resetCreditLog.ts`): `reset-credits.jsonl` in the activity storage folder gets every held-balance change (any provider) and every spend attempt with its outcome. Append-only; a failed write keeps its unwritten bytes for the next append. Data transfer carries it; import merges both logs, each entry once, oldest first.

## Quota estimates and model prices

- Quota spend (`src/main/retainedSpend.ts`): `estimateQuotaWindows` (Plans, forecast, Compare, Agent API, mobile) reads request costs from a per-connection cache, kept current from a TEMP update/delete log and new rowids. Call it inside a read transaction; never mutate its event lists (window indexes key on them).
- Prices: `src/shared/modelPrices.ts` is the bundled, dated table (checked daily against the providers' pages by `scripts/checkPrices.mts`). Models it lacks get prices from LiteLLM's catalog (`src/main/priceCatalog.ts`), downloaded daily and cached in `price-catalog.json`. Every thread that prices calls `installCatalogPrices` with the main process's catalog; bundled entries always win.
