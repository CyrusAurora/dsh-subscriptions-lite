# AGENTS.md

`dsh-subscriptions-lite` is a DeepSeek Harness plugin that manages SuperGrok (xAI), Grok Build (Cursor SDK), OpenCode, and free OpenRouter/Agnes providers from one settings page.

## Run and check

- Package engines: Node `>=22.19`; DeepSeek Harness compatibility is declared as `engines.dsh: ^0.4.0-rc.1` (verified against installed 0.4.0-rc.1, Node `^24.22.3 || >=26.13.1`).
- `npm ci && npm test`. There is no build step.
- Tests use `test/stub-loader.mjs` and fake hosts/SDKs. Never call live services, or commit tokens, real emails, or personal paths in tests.
- Update `README.md` and `README.zh.md` together for user-visible changes; keep `CHANGELOG.md` as history and `docs/` as the implementation reference.

## Layout

- `root.js` registers all providers plus the settings control channel as one package-root Loader row. Do not split provider entries into separate subpath modules.
- `lib/cursor-sdk/` is the Cursor SDK provider (`cursor-subscription`, display `Grok Build (Cursor)`). It uses local `@cursor/sdk` agents, the account-local `AiService/AvailableModels` catalog and Cursor included-usage quota. Do not route it through xAI.
- `lib/xai-sub/` is the separate SuperGrok provider (`xai-sub`, display `SuperGrok (xAI)`). It uses the saved xAI OAuth login, pi-ai's official `xaiProvider()`/Responses API, and the SuperGrok weekly quota. `supergrok-auth.js` owns xAI device login; `adapter.js` owns inference; `index.js` exposes `/xai-subscription`.
- `lib/opencode/` reads the OpenCode CLI's SQLite/auth state and supports plugin-side account selection; `lib/opencode/assets/` must stay byte-identical to upstream.
- `lib/free-api.js` owns OpenRouter and Agnes; multiple API keys live in one DSH credential as an `api-keys` JSON store. A legacy single key is accepted.
- `lib/client.js` is the settings page and `lib/control.js` is its snapshot RPC. Cursor and SuperGrok are separate cards and separate model providers; do not merge them again.
- The reverse-engineered Cursor adapter was removed on 2026-12-26; do not recreate it. `lib/cursor-sdk/` and `lib/xai-sub/` are the only two Grok providers.
- When `.codegraph/` exists it is a local-only index; `codegraph explore` is available for call-path checks.

## Conventions

- ESM JavaScript, no build. Add or update a test for every behavior change.
- Keep settings UI copy functional and short; do not add defensive or explanatory boilerplate.
- API keys and SDK keys live in DSH credentials; `$DSH_HOME/subscriptions-lite/xai.json` is the SuperGrok/xAI OAuth token for model calls and weekly quota and must remain 0600.
- `lib/cursor-sdk/models.js` reads local-session `AvailableModels`; `Cursor.models.list` is the Cloud Agents API and is not the local catalog.
- Verified 2026-12-25/26: the SDK catalog pins the legacy SuperGrok SDK login to `displayConfiguration.lockedSelection` = Grok 4.7, context 256k, reasoning_effort medium, fast false. The raw catalog still contains all variants; non-medium effort requests through the SDK return `Model unavailable on Free ... fixed settings`. The paid xAI subscription itself is active (`subscription_tier_display: SuperGrok`); `Free` is only Grok Build SDK's model-entitlement tier, not the user's xAI subscription status. Cursor SDK calls charge Cursor included usage (`GetCurrentPeriodUsage`): one 22,642-input-token Grok 4.7 call raised total usage 0.5%→3% (auto 1%→6%). On 2026-12-28 the Gmail Cursor auto pool hit 100% and returned `You've hit your usage limit ... Get Cursor Pro`, while xAI billing was 78% (`productUsage: GrokBuild = 78%`). The providers are now split: SuperGrok (xAI) calls xAI Responses with the saved OAuth token and shows the SuperGrok weekly meter; Grok Build (Cursor) stays on Cursor included usage. See README and `docs/`.
