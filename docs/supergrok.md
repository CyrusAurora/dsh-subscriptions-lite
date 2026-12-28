# SuperGrok (xAI) provider

**SuperGrok (xAI)** is the subscription provider. It is separate from
**Grok Build (Cursor)** (see [cursor-sdk.md](cursor-sdk.md)): Cursor accounts
charge Cursor included usage, while SuperGrok signs in with xAI and charges the
SuperGrok weekly quota.

## Sign-in and token storage

`lib/xai-sub/supergrok-auth.js` runs pi-ai's official xAI OAuth device-code
flow (`xaiProvider().auth.oauth`). The credential is stored in
`$DSH_HOME/subscriptions-lite/xai.json` with mode `0600`:

- `access`, `refresh`, `expires` (and `expiresAt`) from the OAuth token endpoint.
- One xAI login is stored at a time. Signing in again replaces it; signing out
  removes the file.

`SuperGrokQuotaReader` refreshes the token with a single-flight guard
(xAI rotates refresh tokens). The same access token authenticates model calls
through pi-ai's official xAI provider and reads the weekly billing endpoint.

## Models and inference

`lib/xai-sub/adapter.js` registers the DSH provider `xai-sub` with display name
`SuperGrok (xAI)`. Models come from pi-ai's official xAI catalogue:
`grok-4.3`, `grok-4.5`, `grok-4.6`, `grok-4.7`, with their official input
modalities and reasoning efforts (`low`/`medium`/`high`/`xhigh` for Grok 4.7).
Hidden-model selections are stored under the `xai` key in the shared settings
file and apply to the DSH model picker.

Inference delegates to `PiAiAdapter` with `xaiProvider()` and
`openAIResponsesApi()` at `https://api.x.ai/v1`, using the OAuth access token
from `xai.json`. DSH's system prompt, transcript, tools and image attachments
are passed through pi-ai. DSH still owns tool execution, sandboxing and
approval; tools are regular function tools in the Responses request. Each
request carries DSH's current transcript, so compaction, history edits and
branches are reflected on the next request.

The provider has no fallback to Cursor included usage. If the xAI login is
missing or expired and cannot refresh, the SuperGrok provider fails with its
own error while the separate Grok Build (Cursor) provider remains usable.

## Quota

The card reads the SuperGrok weekly quota from
`https://cli-chat-proxy.grok.com/v1/billing?format=credits` with the xAI OAuth
token. It shows `creditUsagePercent` (also reported in `productUsage` as
`GrokBuild`), period start/end and reset date. The endpoint is not a documented
public API and may change. Quota is cached for about a minute; **Refresh
catalog** forces a refresh. On 2026-12-28 the reading was 78% while the same
machine's Cursor auto pool was 100% and returned Cursor's usage-limit error.

## RPC and settings

`lib/xai-sub/index.js` exposes the loopback channel `/xai-subscription` with
`status`, `login/start`, `login/cancel`, `logout`, `quota` and `models`.
Provider enable/hidden settings live under `providers.xai` / `hidden.xai` in
`$DSH_HOME/subscriptions-lite/settings.json`.

## Limits

- One xAI login at a time (`xai.json`); multiple SuperGrok accounts are not
  stored simultaneously yet.
- The model catalogue is pi-ai's bundled official xAI catalogue; new upstream
  model ids require updating the `pi-ai` dependency.
- xAI OAuth scopes and the billing endpoint may change upstream; token refresh
  failures are shown on the card.
- Unit tests use fake hosts/tokens and never contact xAI.
