# Grok Build local SDK adapter

**Grok Build** is the single local Grok connection after the Cursor and
Grok products merged. Both former Cursor accounts and former Grok accounts
sign in here. It uses the official
[`@cursor/sdk`](https://www.npmjs.com/package/@cursor/sdk) local Agent instead
of a reverse-engineered Cursor client protocol or the retired xAI device-code
Grok lane.

## Packaging and license

- `@cursor/sdk` is pinned in `package.json` (`1.7.0`) and installed by `npm ci` with the plugin. Its per-platform runtime package is installed too.
- Users do **not** install a Cursor or Grok Build command-line program.
- The SDK is **not MIT**. It is © Anysphere Inc., all rights reserved, and use is subject to Cursor's Terms of Service. Its license is recorded in `THIRD_PARTY_NOTICES`; no SDK source is copied into this repository.
- `zod` is a direct dependency because it is the SDK's peer dependency.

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
switch or remove accounts. Switching affects the next new user turn; a running
SDK run keeps the account it started with.

The 0.6.0 single-account JSON shape is still read as a one-account store. The
previous Cursor OAuth credential and the retired xAI device-code credential are
not accepted by the SDK. The new SDK store overwrites the old value at the same
credential reference.

## How a turn runs

1. `SdkCursorAdapter.stream()` turns DSH's messages, system prompt and
   transcript into one prompt for a fresh local SDK agent. Every new user turn
   starts from DSH's current transcript, so DSH compaction, edits and branches
   do not leave a second stale copy of the conversation.
2. The only SDK tools enabled are in-process custom tools. DSH's active tools
   are passed as `local.customTools`; the SDK runs with `tools: ['mcp']`.
3. When the model calls a custom tool, the adapter parks its callback, emits a
   normal DSH `tool-call` block and finishes the step with `tool-calls`.
   Parallel calls that arrive late are kept and handed to DSH in the next
   segment rather than dropped or rolled into a fabricated error.
4. DSH executes the tool (sandbox and approval stay in DSH) and calls
   `stream()` again with the tool result. The adapter resolves the parked
   callback and the same SDK run continues in the same turn.
5. A fresh SDK agent is created for each new top-level user turn. Compaction,
   session title, Timeline report, auto-review and other auxiliary requests
   use separate ephemeral agents, never the live conversation.
6. The SDK's own transport retries are disabled (`enableAgentRetries: false`),
   so one DSH adapter call is one provider attempt and DSH's retry policy and
   failure accounting stay in control.

## Models

The adapter reads the SDK's local-session model catalog from
`AiService/AvailableModels` for the active account, after exchanging its SDK
user key for an access token. It does not use `Cursor.models.list()`: that is
the Cloud Agents API and rejects accounts without Cloud Agent access,
including the SuperGrok account.

The adapter flattens each model family and parameter variant into one DSH
model id that encodes the complete SDK `ModelSelection`, for example:

```text
grok-4.7[context=256k,reasoning_effort=xhigh,fast=true]
```

The picker name shows the readable combination. Existing DSH sessions may
still refer to model ids from the previous adapter; pick a current model or
start a new session after upgrading.

If the response includes `displayConfiguration.lockedSelection`, the adapter
exposes only that model and its parameters and marks it `locked`, so old
hidden-model ids cannot hide it. On 2026-12-25 the legacy SuperGrok account's
raw response still contained 60 models (16 Grok 4.7 variants), but the lock
pinned Grok 4.7 to `context=256k`, `reasoning_effort=medium`, and `fast=false`.
Direct requests with low/high/xhigh (Fast off) were rejected with `Model
unavailable on Free ... fixed settings`. That is a server-side entitlement
mapping, not missing model discovery, and it is not a statement that the xAI
subscription is free: on the same check `/v1/settings` returned
`subscription_tier_display: SuperGrok` and the xAI account held an active
`GROK_PRO` subscription while the weekly GrokBuild quota continued to apply.
`Free` is Grok Build's model-entitlement tier label. The [official Grok 4.7
documentation](https://docs.grok.com/build/agents-window/help/models-and-usage/grok-4-7)
states that Plus and legacy Start also fix Grok 4.7 at medium; the official
Unify flow is the account-level path to a plan that offers all effort levels.
Switching accounts invalidates the cached catalog, including in-flight
responses from the previous account; the visible model list follows the active
account.

## Limits

- Local SDK mode only. This adapter does not create cloud agents.
- **Old Grok model lane removed:** the separate xAI OAuth / `xai-sub` provider
  source and its tests were removed. The saved `xai.json` OAuth file is used
  only to read the xAI SuperGrok weekly meter; it does not register a model
  provider. Both old account types use this SDK card and one account list.
- The SDK itself has no plan-quota method. All accounts read the Grok Build
  included-usage meter through Cursor CLI's read-only
  `DashboardService/GetCurrentPeriodUsage` endpoint after exchanging the SDK
  user key. A weekly cycle means The X Subscription's single shared weekly
  pool. A monthly cycle uses the two-pool presentation (Grok / Composer and
  Other models). This included-usage meter is what the local SDK calls charge:
  on 2026-12-26 a 22,642-input-token Grok 4.7 call moved the legacy SuperGrok
  account from total 0.5% to 3% (auto 1% to 6%) while the xAI weekly meter
  stayed at 78%. After the exchanged token confirms a `grok|` origin and the
  xAI userinfo email matches the saved login, the card also shows the separate
  xAI `cli-chat-proxy.grok.com/v1/billing?format=credits` weekly quota. That is
  an independent xAI meter, not the charge for current SDK calls; the SuperGrok
  subscription itself remains active (`subscription_tier_display: SuperGrok`).
  The xAI token refreshes automatically. These quota endpoints are not
  documented public SDK APIs and may change. Failed reads are per account and
  never block model calls. Quota is cached for about a minute; Refresh catalog
  forces a refresh.
- Model discovery uses the SDK local-session `AiService/AvailableModels` catalog, not
the Cloud Agents-only `Cursor.models.list`. See **Models** for the
`lockedSelection` behavior and the current legacy SuperGrok entitlement.
- Accounts are selected explicitly. There is no automatic failover or quota
  rotation between accounts; an in-flight run stays on its starting account.
- The SDK receives a single serialized DSH transcript per user turn; DSH's
  `temperature` and `stop` controls are currently not forwarded.
- Unit tests use a fake SDK and never contact Grok Build.
