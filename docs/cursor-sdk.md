# Grok Build (Cursor) local SDK adapter

**Grok Build (Cursor)** is the Cursor SDK provider. It is separate from
**SuperGrok (xAI)** (see [supergrok.md](supergrok.md)): Cursor accounts use
Cursor included usage, while SuperGrok uses the xAI subscription. The
reverse-engineered Cursor client protocol is gone.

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
switch or sign out of accounts. Switching affects the next new user turn; a
running turn keeps the account it started with.

The previous Cursor OAuth credential is not accepted by the SDK. The SDK store
overwrites the old value at the same credential reference.

## How a turn runs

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
start a new session after upgrading. Sessions from the earlier merged-card
version retain provider `cursor-subscription` and therefore stay on the Cursor
SDK route; select a SuperGrok (xAI) model to use the subscription quota.

If the response includes `displayConfiguration.lockedSelection`, the adapter
exposes only that model and its parameters and marks it `locked`, so old
hidden-model ids cannot hide it. On 2026-12-25 the legacy SuperGrok SDK
account's raw response had 60 models (16 Grok 4.7 variants), but the lock pinned
Grok 4.7 to `context=256k`, `reasoning_effort=medium`, and `fast=false`; direct
SDK requests with low/high/xhigh (Fast off) were rejected with `Model
unavailable on Free ... fixed settings`. That is a server entitlement mapping
for the SDK route, not a statement that the xAI subscription is free; the
SuperGrok provider serves the same subscription separately through xAI's
official Responses API. Switching accounts invalidates the cached catalog,
including in-flight responses from the previous account.

## Quota and limits

- Cursor accounts read the SDK included-usage quota through Cursor CLI's
  read-only `DashboardService/GetCurrentPeriodUsage` endpoint after exchanging
  the SDK user key. The cycle length distinguishes a shared weekly pool from
  legacy monthly two-pool plans. The quota endpoint is not a documented public
  SDK API and may change. Failed reads are per account and never block model
  calls. Quota is cached for about a minute; **Refresh catalog** forces a
  refresh.
- On 2026-12-26 a 22,642-input-token Grok 4.7 SDK call raised Cursor included
  usage from total 0.5% to 3% and auto from 1% to 6%. On 2026-12-28 the
  Gmail Cursor auto pool reached 100% and returned `You've hit your usage limit
  ... Get Cursor Pro`; SuperGrok (xAI) was 78% on its own provider and its
  stream succeeded separately.
- Accounts are selected explicitly. There is no automatic failover or quota
  rotation between accounts; an in-flight turn stays on its starting account.
- The SDK route receives a single serialized DSH transcript per user turn;
  DSH's `temperature` and `stop` controls are currently not forwarded.
- Unit tests use a fake SDK and stubbed DSH packages and never contact Grok
  Build.
