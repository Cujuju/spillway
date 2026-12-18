# Client configuration

## Codex

- Codex keeps its built-in OpenAI provider, pointed at the proxy with `openai_base_url = <endpoint>/backend-api/codex`. Never apply a custom `model_provider`: Codex offers some tools (image generation) only on its OpenAI provider or a login-based one. Never write the key into `config.toml`.
- Codex keeps its own ChatGPT login (`auth.json`). The proxy's `codex-login` access provider accepts it on model calls: an OpenAI-signed token for an account the proxy holds as a Codex credential. Account calls (usage, plan) go to chatgpt.com directly, so Apply never sets `chatgpt_base_url`. Codex requires that URL to be https for a real login. Apply and Undo retire the old pool login (`src/main/codexPoolAuth.ts`); never write `auth.json`.
- Codex models route from chatgpt.com's own list, the one Codex's picker shows: the fork registers each Codex login's list when it forwards `GET /backend-api/codex/models` (before Codex receives it) and refreshes it in the background (`internal/codexcatalog`), at the newest Codex `client_version` seen. Static catalog models stay routable; a new Codex model needs no proxy update.

## Claude Code

- Claude Code gets the client key as `ANTHROPIC_CUSTOM_HEADERS: X-Api-Key: <key>` (`src/shared/claudeEnv.ts`), never `ANTHROPIC_AUTH_TOKEN`: token mode drops Claude Code out of its subscription login, and it then ignores the proxy's usage-limit headers (T3 Code snooze).
