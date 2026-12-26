# Desktop UI

## Themes, sidebar and About

- Themes: one palette per theme in `src/shared/themes.ts`, used by the renderer (inline CSS vars) and the window background. Tints derive in `tokens.css`; don't hardcode colours.
- Requests columns: `REQUEST_COLUMNS` (`lib/requestSort.ts`) defines them, `REQUEST_CELLS` renders them, and the saved layout (`lib/requestColumns.ts`) picks and orders them. A new column needs an entry in both; saved layouts pick it up. The configurator follows StockApp's Positions customizer.
- Activity views stay mounted (`lib/viewPanes.ts`, `ViewPane`): opening one only reveals it, and closed ones refresh one at a time in the background. A view reads its inputs through `createHeld`, and its timers pause unless `useViewShown()`. Tab figures come from the views' own reports. A scroll box inside a view needs `position: relative`, or hidden tooltip text lengthens the page.
- Proxy status has one indicator: the sidebar's Proxy icon, tinted by state.
- About (Settings → About; macOS app menu opens it): credits live in `src/renderer/src/lib/credits.ts`, one entry per contributor. Logo sizes come from `scripts/make-icon.ps1`.

## Email masking and notifications

- Email masking: the renderer's `snapshot` memo masks every credential field when "Show emails" is off, so views never handle raw emails. Main-process text (notifications) uses `maskEmails`.
- Notifications: the overlay is the linked toolkit package `@cujuju/electron-notices` (generic; no Spillway concepts). Every notice goes through `notify()` (`src/main/notifier.ts`), built with `spillwayNotice()` (`src/shared/notice.ts`: kind → tone, tag, icon; theme → `--notice-*` vars); never `new Notification` elsewhere. Delivery and style are settings. The overlay page (`src/renderer/src/notice/`) only mounts `NoticeOverlay` with Spillway's icons; its bridge is `window.notices` from the preload.
