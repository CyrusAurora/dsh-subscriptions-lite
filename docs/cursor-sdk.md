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
browser page; API keys never leave the host. A sign-in adds an account, updates
it if the same `userId`/email signs in again, and makes it active. The card can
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

`Cursor.models.list()` returns model families with parameter variants. The
adapter flattens each variant into one DSH model id that encodes the complete
SDK `ModelSelection`, for example:

```text
grok-4.7[context=256k,reasoning_effort=xhigh,fast=true]
```

The picker name shows the readable combination. Existing DSH sessions may
still refer to model ids from the previous adapter; pick a current model or
start a new session after upgrading.

## Limits

- Local SDK mode only. This adapter does not create cloud agents.
- **Old Grok model lane retired:** the separate xAI OAuth / `xai-sub` provider
  is no longer registered. The saved `xai.json` OAuth file is used only to read
  the SuperGrok weekly quota; it does not register a model provider. Both old
  account types use this SDK card and one account list.
- The SDK itself has no plan-quota method. For Cursor-login accounts the
  settings card exchanges the SDK user API key for an access token and reads
  Cursor CLI's `DashboardService/GetCurrentPeriodUsage` endpoint. A weekly
  cycle means The X Subscription's single shared weekly pool. A monthly cycle
  belongs to a legacy Cursor plan (Grok / Composer and Other models). Former
  Grok / SuperGrok accounts are matched by the xAI userinfo email and read the
  previous `cli-chat-proxy.grok.com/v1/billing?format=credits` weekly quota;
  that xAI token refreshes automatically. These quota endpoints are not
  documented public SDK APIs and may change. Failed reads are per account and
  never block model calls. Quota is cached for about a minute; Refresh catalog
  forces a refresh.
- Model discovery reads the SDK local-session `AiService/AvailableModels`
  catalog for the active account (after exchanging its SDK user key). It does
  not use the Cloud Agents-only `Cursor.models.list`, which rejects accounts
  without Cloud Agent access. A `displayConfiguration.lockedSelection` limits
  the list to that exact model and parameters (the SuperGrok account exposes
  only its locked Grok 4.7 selection). A locked model is always selected and
  old hidden model ids cannot hide it. Switching accounts invalidates the cached
  catalog; the visible model list follows the active account.
- Accounts are selected explicitly. There is no automatic failover or quota
  rotation between accounts; an in-flight run stays on its starting account.
- The SDK receives a single serialized DSH transcript per user turn; DSH's
  `temperature` and `stop` controls are currently not forwarded.
- Unit tests use a fake SDK and never contact Grok Build.
