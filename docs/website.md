[← Spillway](../README.md)

# Website

A static site in `site/`, built with Vite. Everything it says is in `site/src/content.ts` and becomes plain HTML at build time; scripts only draw the artwork.

| Command | Does |
|---|---|
| `pnpm site` | Runs it locally with live reload |
| `pnpm site:build` | Builds it to `dist/site`, ready for any static host or subfolder |
| `pnpm site:plates [name…]` | Retakes the app screenshots from the fake-data demo. Run `pnpm build` first; needs `cwebp` |

## Add to it

- **Feature**: add `{ name, text }` to a room's `features`.
- **Screenshot**: add an entry to `site/src/plates.ts`, run `pnpm site:plates <name>`, then list it in a room's `plates`. The build fails if the file is missing.
- **Room**: append to `ROOMS`. The navigation follows. `hang` places its artwork: `wide`, `left` or `right`.
- **Artwork**: write a `Draw` function in `site/src/art/` and register it in `art/index.ts`. `pnpm typecheck` fails if a room names one that doesn't exist.

Sign-in and theme colors come from the app's own `src/shared/`. Fonts are self-hosted, so the site makes no outside requests.
