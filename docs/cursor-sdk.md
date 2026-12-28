# Grok Build provider

**Grok Build** is the single Grok connection in this plugin. Former Cursor
accounts use the official
[`@cursor/sdk`](https://www.npmjs.com/package/@cursor/sdk) local Agent. Former
Grok accounts whose email matches the saved SuperGrok / xAI OAuth login use
xAI's Responses API through pi-ai's official xAI provider and charge the
SuperGrok weekly quota. The reverse-engineered Cursor client protocol is gone.

## Packaging and license

- `@cursor/sdk` is pinned in `package.json` (`1.7.0`) and installed by `npm ci` with the plugin. Its per-platform runtime package is installed too.
- Users do **not** install a Cursor or Grok Build command-line program.
- The SDK is **not MIT**. It is © Anysphere Inc., all rights reserved, and use is subject to Cursor's Terms of Service. Its license is recorded in `THIRD_PARTY_NOTICES`; no SDK source is copied into this repository.
- `zod` is a direct dependency because it is the SDK's peer dependency.
- The SuperGrok route uses the official `@earendil-works/pi-ai` xAI provider and its Responses API implementation; pi-ai is already a direct dependency.

## Sign-in and credentials

`Cursor.auth.login()` runs the official browser sign-in and mints a per-account
user API key. `lib/cursor-sdk/index.js` handles the URL/status flow for the
settings page and stores the accounts in one DeepSeek Harness credential:

```json
{ "type": "sdk", "activeId": "<id>", "accounts": [
  { "id": "<id>", "apiKey": "…", "email": "a@example.com", "expiresAt": 0 }
] }
```

Only account ids, emails, expiry dates and the active flag are returned to the
browser page; API keys never leave the host. A sign-in with a `userId`
matches an existing account by that id first; email is used for old rows that
never stored a `userId`. If the login itself has no `userId`, it falls back to
email. Two accounts with the same email but different user ids therefore stay
separate. The matched account's key is updated and made active. The card can
switch or sign out of accounts. Switching affects the next new user turn; a running
turn keeps the account it started with.

The 0.6.0 single-account JSON shape is still read as a one-account store. The
previous Cursor OAuth credential is not accepted by the SDK. The new SDK store
overwrites the old value at the same credential reference.

SuperGrok sign-in uses pi-ai's official xAI OAuth device-code flow in
`lib/cursor-sdk/supergrok-auth.js`. Its credential is a file
`$DSH_HOME/subscriptions-lite/xai.json` (mode `0600`) containing the OAuth
access/refresh token and expiry. `SuperGrokQuotaReader` refreshes it with a
single-flight guard because xAI rotates the refresh token. The same OAuth
token authenticates xAI Responses calls and reads the userinfo email used to
match a former Grok SDK account. The settings card exposes
`/cursor-subscription` endpoints `supergrok/status`, `supergrok/login/start`,
`supergrok/login/status`, `supergrok/login/cancel` and `supergrok/logout`.

## Account routing

`AccountRouteResolver` exchanges the active SDK user key for a Cursor access
token and reads the JWT subject:

- `auth0|...` Cursor accounts route to `cursor-sdk`.
- `grok|...` accounts with no saved `xai.json` keep the legacy `cursor-sdk`
  route (Cursor included usage).
- A `grok|...` account whose email matches the saved xAI userinfo routes to
  `supergrok` and uses xAI Responses.
- If `xai.json` exists but cannot be refreshed/read or its email does not
  match the SDK account, routing returns an error. It never silently falls
  back to Cursor included usage in that case.

`RoutedGrokAdapter` registers the single DSH provider `cursor-subscription`.
Model listing and resolution still use the SDK's account-local
`AiService/AvailableModels` catalog; on the SuperGrok route it keeps only
models whose base id exists in pi-ai's xAI catalog. Streaming dispatches to
`XaiSubscriptionAdapter` or `SdkCursorAdapter`; the chosen backend is pinned
while a turn is waiting for DSH tool results and re-evaluated after a finished
turn or account change.

## xAI / SuperGrok path

`XaiSubscriptionAdapter` converts a DSH/SDK model id back to its base xAI model
and reasoning effort, for example:

```text
grok-4.7[context=256k,reasoning_effort=medium,fast=false] -> grok-4.7, medium
```

It delegates to `PiAiAdapter` with pi-ai's official `xaiProvider()` and
`openAIResponsesApi()`, using `https://api.x.ai/v1` and the OAuth access token
from `xai.json`. DSH's transcript, system prompt, tools and image attachments
are passed through pi-ai; DSH still owns tool execution, sandboxing and
approval. Each request carries DSH's current transcript, so compaction, history
edits and branches are reflected on the next request.

## Cursor SDK path

1. `SdkCursorAdapter.stream()` turns DSH's messages, system prompt and transcript into one prompt for a fresh local SDK agent. Every new user turn starts from DSH's current transcript, so DSH compaction, edits and branches do not leave a second stale copy of the conversation.
2. The only SDK tools enabled are in-process custom tools. DSH's active tools are passed as `local.customTools`; the SDK runs with `tools: ['mcp']`.
3. When the model calls a custom tool, the adapter parks its callback, emits a normal DSH `tool-call` block and finishes the step with `tool-calls`. Parallel calls that arrive late are kept and handed to DSH in the next segment rather than dropped or rolled into a fabricated error.
4. DSH executes the tool (sandbox and approval stay in DSH) and calls `stream()` again with the tool result. The adapter resolves the parked callback and the same SDK run continues in the same turn.
5. A fresh SDK agent is created for each new top-level user turn. Compaction, session title, Timeline report, auto-review and other auxiliary requests use separate ephemeral agents, never the live conversation.
6. The SDK's own transport retries are disabled (`enableAgentRetries: false`), so one DSH adapter call is one provider attempt and DSH's retry policy and failure accounting stay in control.

## Models

The adapter reads the SDK's local-session model catalog from
`AiService/AvailableModels` for the active account, after exchanging its SDK
user key for an access token. It does not use `Cursor.models.list()`: that is
the Cloud Agents API and rejects accounts without Cloud Agent access,
including the legacy SuperGrok account.

The adapter flattens each model family and parameter variant into one DSH model
id that encodes the complete SDK `ModelSelection`, for example:

```text
grok-4.7[context=256k,reasoning_effort=xhigh,fast=true]
```

The picker name shows the readable combination. Existing DSH sessions may
still refer to model ids from the previous adapter; pick a current model or
start a new session after upgrading. For the SuperGrok route, the SDK catalog
is filtered to base model ids that pi-ai's xAI provider serves; the legacy
SuperGrok account's locked Grok 4.7 selection remains selectable and its stream
maps to xAI's `grok-4.7` with medium reasoning effort.

If the response includes `displayConfiguration.lockedSelection`, the adapter
exposes only that model and its parameters and marks it `locked`, so old
hidden-model ids cannot hide it. On 2026-12-25 the legacy SuperGrok account's
raw response still contained 60 models (16 Grok 4.7 variants), but the lock
pinned Grok 4.7 to `context=256k`, `reasoning_effort=medium`, and `fast=false`.
Direct SDK requests with low/high/xhigh (Fast off) were rejected with `Model
unavailable on Free ... fixed settings`. That is a server-side entitlement
mapping for the SDK path, not a statement that the xAI subscription is free:
on the same check `/v1/settings` returned `subscription_tier_display: SuperGrok`
and the xAI account held an active `GROK_PRO` subscription while the weekly
GrokBuild quota continued to apply. `Free` is Grok Build's model-entitlement
tier label. The [official Grok 4.7
documentation](https://docs.grok.com/build/agents-window/help/models-and-usage/grok-4-7)
states that Plus and legacy Start also fix Grok 4.7 at medium; the official
Unify flow is the account-level path to a plan that offers all effort levels.
Switching accounts invalidates the cached catalog, including in-flight
responses from the previous account; the visible model list follows the active
account.

## Quota and limits

- Each account's card shows the meter its requests actually charge. Cursor
  accounts read the SDK included-usage quota through Cursor CLI's read-only
  `DashboardService/GetCurrentPeriodUsage` endpoint; the cycle length
  distinguishes a shared weekly pool from legacy monthly two-pool plans.
  Former Grok accounts matched to SuperGrok use xAI Responses and read the
  SuperGrok weekly quota from `cli-chat-proxy.grok.com/v1/billing?format=credits`
  with the same xAI OAuth token.
- Measured 2026-12-25/26: an SDK Grok 4.7 call raised Cursor included usage
  from total 0.5% to 3% and auto from 1% to 6% while the xAI weekly meter
  stayed at 78%. Measured 2026-12-28: the legacy SuperGrok account's Cursor
  auto pool was 100% and returned `You've hit your usage limit ... Get Cursor
  Pro`, while xAI billing reported 78% with `productUsage: GrokBuild = 78%`.
  After routing that account to xAI Responses, a real streamed request and a
  full DSH transcript with tools completed normally; the card shows the
  SuperGrok weekly quota as its main meter.
- The quota endpoints are not documented public SDK APIs and may change.
  Failed reads are per account and never block model calls. Quota is cached
  for about a minute; **Refresh catalog** forces a refresh.
- Model discovery uses the SDK local-session `AiService/AvailableModels`
  catalog for both routes (filtered to xAI-served ids on SuperGrok).
- Accounts are selected explicitly. There is no automatic failover or quota
  rotation between accounts; an in-flight turn stays on its starting account.
- The SDK route receives a serialized DSH transcript per user turn; DSH's
  `temperature` and `stop` controls are not forwarded there. The xAI route
  uses pi-ai's normal request options.
- Unit tests use a fake SDK, fake xAI host and stubbed DSH packages and never
  contact Grok Build or xAI. Live checks were run manually against the local
  account on 2026-12-28.
