# Grok Build local SDK adapter

The former Cursor lane is now **Grok Build (SDK)**. It uses the official
[`@cursor/sdk`](https://www.npmjs.com/package/@cursor/sdk) local Agent instead
of a reverse-engineered Cursor client protocol.

## Packaging and license

- `@cursor/sdk` is pinned in `package.json` (`1.7.0`) and installed by `npm ci` with the plugin. Its per-platform runtime package is installed too.
- Users do **not** install a Cursor or Grok Build command-line program.
- The SDK is **not MIT**. It is © Anysphere Inc., all rights reserved, and use is subject to Cursor's Terms of Service. Its license is recorded in `THIRD_PARTY_NOTICES`; no SDK source is copied into this repository.
- `zod` is a direct dependency because it is the SDK's peer dependency.

## Sign-in and credentials

`Cursor.auth.login()` runs the official browser sign-in and mints a user API
key. `lib/cursor-sdk/index.js` handles the URL/status flow for the settings
page and stores only the minted key, account email and expiry in DeepSeek
Harness credentials. The key never goes to the browser page.

The old Cursor OAuth credential is not accepted by the SDK. On upgrade the lane
shows as signed out until the user clicks **Browser sign-in** again. The new
SDK credential overwrites the old value at the same credential reference.

## How a turn runs

1. `SdkCursorAdapter.stream()` turns DSH's messages, system prompt and
   transcript into one prompt for a fresh local SDK agent. Every new user turn
   starts from DSH's current transcript, so DSH compaction, edits and branches
   do not leave a second stale copy of the conversation.
2. The only SDK tools enabled are in-process custom tools. DSH's active tools
   are passed as `local.customTools`; the SDK runs with `tools: ['mcp']`.
3. When the model calls a custom tool, the adapter parks its callback, emits a
   normal DSH `tool-call` block and finishes the step with `tool-calls`.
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
- The SDK does not expose remaining weekly plan quota; the settings card shows
  the account email and key expiry. Use https://grok.com/dashboard for usage.
- The SDK receives a single serialized DSH transcript per user turn; DSH's
  `temperature` and `stop` controls are currently not forwarded.
- Unit tests use a fake SDK and never contact Grok Build.
