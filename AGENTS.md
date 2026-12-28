# AGENTS.md

`dsh-subscriptions-lite` is a DeepSeek Harness plugin that manages Grok Build (official local `@cursor/sdk`), OpenCode, and free OpenRouter/Agnes providers from one settings page.

## Run and check

- Package engines: Node `>=22.19`; DeepSeek Harness compatibility is declared as `engines.dsh: ^0.4.0-rc.1` (verified against installed 0.4.0-rc.1, Node `^24.22.3 || >=26.13.1`).
- `npm ci && npm test`. There is no build step.
- Tests use `test/stub-loader.mjs` and fake hosts/SDKs. Never call live services, or commit tokens, real emails, or personal paths in tests.
- Update `README.md` and `README.zh.md` together for user-visible changes; keep `CHANGELOG.md` as history and `docs/` as the implementation reference.

## Layout

- `root.js` registers all providers plus the settings control channel as one package-root Loader row. Do not split provider entries into separate subpath modules.
- `lib/cursor-sdk/` is the only registered Grok provider. `RoutedGrokAdapter` picks the backend per active account: Cursor origin accounts use local `@cursor/sdk` agents; former Grok accounts matched to the saved SuperGrok/xAI OAuth login use pi-ai's official xAI Responses provider (`xai-adapter.js`). `route.js` classifies accounts; `supergrok-auth.js` owns xAI device login; `quota.js` shows the meter each route actually charges.
- `lib/opencode/` reads the OpenCode CLI's SQLite/auth state and supports plugin-side account selection; `lib/opencode/assets/` must stay byte-identical to upstream.
- `lib/free-api.js` owns OpenRouter and Agnes; multiple API keys live in one DSH credential as an `api-keys` JSON store. A legacy single key is accepted.
- `lib/client.js` is the settings page and `lib/control.js` is its snapshot RPC.
- The reverse-engineered Cursor adapter was removed on 2026-12-26; do not recreate it. `lib/cursor-sdk/` is the only Grok implementation; xAI subscription calls go through pi-ai's official `xaiProvider()`/Responses API with the saved OAuth token, never reverse-engineered endpoints.
- When `.codegraph/` exists it is a local-only index; `codegraph explore` is available for call-path checks.

## Conventions

- ESM JavaScript, no build. Add or update a test for every behavior change.
- Keep settings UI copy functional and short; do not add defensive or explanatory boilerplate.
- API keys and SDK keys live in DSH credentials; `$DSH_HOME/subscriptions-lite/xai.json` is the SuperGrok/xAI OAuth token for model calls and weekly quota and must remain 0600.
- `lib/cursor-sdk/models.js` reads local-session `AvailableModels`; `Cursor.models.list` is the Cloud Agents API and is not the local catalog.
- Verified 2026-12-25/26: the SDK catalog pins the legacy SuperGrok login to `displayConfiguration.lockedSelection` = Grok 4.7, context 256k, reasoning_effort medium, fast false. The raw catalog still contains all variants; non-medium effort requests through the SDK return `Model unavailable on Free ... fixed settings`. The paid xAI subscription itself is active (`subscription_tier_display: SuperGrok`); `Free` is only Grok Build's model-entitlement tier, not the user's xAI subscription status. Official SDK calls for Cursor accounts charge the Cursor included-usage meter (`GetCurrentPeriodUsage`): one 22,642-input-token Grok 4.7 call raised total usage 0.5%→3% (auto 1%→6%). On 2026-12-28 the SuperGrok account's Cursor auto pool hit 100% and returned `You've hit your usage limit ... Get Cursor Pro`, while xAI billing was 78% (`productUsage: GrokBuild = 78%`); a direct xAI Responses request with the saved OAuth token succeeded. The plugin now routes matched `grok|` accounts to xAI Responses and displays the SuperGrok weekly quota as their primary meter; Cursor accounts keep SDK included usage. See README and `docs/cursor-sdk.md`.
