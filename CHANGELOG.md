# Changelog

## 0.6.0 – 2026-12-29

- Publish newer package versions from `main` automatically after the publish workflow's tests pass; existing tag and GitHub Release triggers remain.
- Published to npm for DeepSeek Harness 0.4.0-rc.1 and later compatible 0.4 releases. Both READMEs now show the npm install command, with the version named for immediate installation through pnpm.
- Fixed Grok Build (Cursor) tool calls stalling when no other active handle kept the Node.js process alive: the tool-call handoff timer now keeps the process alive until the active stream hands the call to DSH.
- Split the merged Grok Build card into two independent providers and settings cards: **SuperGrok (xAI)** (provider `xai-sub`) owns xAI device login, pi-ai's official xAI catalogue and Responses inference, and the SuperGrok weekly quota; **Grok Build (Cursor)** (provider `cursor-subscription`) owns Cursor SDK browser accounts, the local SDK catalog and Cursor included usage. Removed the implicit email-based SuperGrok routing; sessions from the merged version stay on the Cursor SDK provider, so choose a SuperGrok (xAI) model to use the xAI subscription. Settings gain a separate `xai` provider/hidden-model namespace.
- Grok Build settings card: signing out of a Cursor account now uses the same **Sign out** wording as SuperGrok, and the SuperGrok login button reads **xAI sign-in**.
- Grok Build: matched former Grok / SuperGrok accounts now route model requests through pi-ai's official xAI Responses provider using the saved xAI OAuth login, charging the SuperGrok weekly quota instead of Cursor's included-usage pool. Cursor-origin accounts continue using the official local `@cursor/sdk`. Account routing requires both the `grok|` SDK token origin and a matching xAI userinfo email; a saved but broken or mismatched xAI login reports an error rather than silently falling back to Cursor included usage. The Grok Build card shows the charged meter per account (SuperGrok weekly quota for matched Grok accounts, Cursor pools for Cursor accounts) and has SuperGrok (xAI) device sign-in/sign-out controls. Live verified on 2026-12-28: the legacy SuperGrok account's Cursor auto pool was 100% and returned Cursor's usage-limit error while xAI billing showed 78%; after routing, real xAI Responses streams and a DSH transcript with tool history succeeded.
- DSH 0.4.0-rc.1 compatibility: raised `engines.dsh` and the DSH peer dependency ranges from `^0.3.0-rc.2` to `^0.4.0-rc.1`. Checked the 0.4.0-alpha.1 through alpha.3 upgrade guides; none of their changed surfaces are used by this plugin.

- Grok Build: replaced the reverse-engineered Cursor adapter with local agents from the official `@cursor/sdk` 1.7.0. The SDK and its per-platform runtime are installed as npm dependencies, so the plugin stays self-contained and does not require a separate Cursor or Grok Build CLI.
- Grok Build: browser sign-in now uses the official SDK flow and stores the per-account user API keys it mints in DSH credentials. The card can hold multiple accounts (former Cursor and former Grok accounts both work), add more with **Browser sign-in / Add account**, switch the active account and remove one. Accounts that share an email but have different SDK user ids stay separate instead of replacing each other. The old Cursor OAuth credential and old model ids are not reused; sign in again and start a new session after upgrading.
- Grok Build: DSH tools are exposed to the SDK run as in-process custom tools. A tool call is handed to DSH as a normal tool-call block; the next DSH step returns its result to the same waiting SDK run, preserving DSH sandbox, approval and tool cards.
- Grok Build: each new user turn builds a fresh local SDK agent from the DSH transcript, so compaction, history edits and branches are reflected automatically; auxiliary calls are isolated. The local SDK session catalog's parameter variants become selectable DSH model ids, subject to an account's server-side lockedSelection.
- Grok Build: the settings card shows quota per account. All accounts read Cursor CLI's read-only `DashboardService/GetCurrentPeriodUsage` included-usage meter after exchanging their SDK user API key; this is the meter local SDK calls charge. Legacy monthly plans show Grok / Composer and Other-models pools, while a weekly shared-pool plan shows one pool. After confirming a `grok|` exchange-token origin and matching the xAI email, original Grok / SuperGrok accounts also show the separate xAI CLI-proxy weekly quota; the xAI token refreshes automatically. Measured 2026-12-26: a 22,642-input-token Grok 4.7 call raised Cursor total usage 0.5%→3% and auto 1%→6%, while the xAI weekly meter stayed 78%. The card also lists account emails and key expiries, and switches the active account explicitly (no automatic failover). The official SDK is separately licensed (not MIT); see `THIRD_PARTY_NOTICES`.
- Removed the retired separate xAI device-code Grok provider (`xai-sub`) and reverse-engineered Cursor adapter source, plus their obsolete tests. The saved `$DSH_HOME/subscriptions-lite/xai.json` OAuth file is read only for SuperGrok quota. Both former account types sign in to Grok Build, so there is one Grok model provider and one account list.
- Grok Build: model discovery reads the SDK's local session `AvailableModels` catalog for the active account instead of the Cloud Agents-gated `Cursor.models.list`. A `displayConfiguration.lockedSelection` limits the legacy SuperGrok account to its locked Grok 4.7 selection (256k context, medium effort, Fast off as of 2026-12-25), while the Cursor account keeps its full catalog; switching accounts switches the list. The full SuperGrok catalog is still present in the raw response; non-medium effort requests are rejected with `Model unavailable on Free ... fixed settings`. The xAI subscription stays active SuperGrok; `Free` is only the Grok Build model-entitlement tier. See the README troubleshooting entry.
- OpenCode lists distinct accounts stored by the local OpenCode CLI and lets the user select one in the card. OpenRouter and Agnes now store multiple API keys in DSH credentials, with add, use, and remove controls per provider.
- Account switches now discard in-flight refresh work from the previous account: OpenCode refreshes are per-account and cannot reuse or cache the old account's token after a switch, and a Grok Build model-list response for the old account cannot overwrite the new account's cached catalog.
- The separate SuperGrok weekly field now requires the exchanged token's `grok|` origin before matching the xAI email, so same-email Cursor and Grok accounts do not share it. Concurrent xAI reads share one refresh attempt. The SuperGrok account's locked model is shown as checked and cannot be hidden by legacy Cursor model selections.
- Removed the CommandCode provider.
- The provider and settings-card display name is now simply **Grok Build**; the parenthesized SDK qualifier was removed.
- The earlier unreleased fixes to the reverse-engineered Cursor adapter are superseded by this SDK migration.

## 0.5.4 – 2026-12-16

- npm publishing is set up for `dsh-subscriptions-lite`. The README lists `dsh plugin --profile web add dsh-subscriptions-lite` as the main install method; the GitHub tag and local checkout stay as alternatives.
- Added a publish workflow that publishes GitHub releases to npm through trusted publishing, with provenance.

## 0.5.3 – 2026-12-16

- README: how to get the `dsh` command (`npm install -g @deepseek-ai/dsh` or `npx`), Node.js 24.22.3 as Harness requires, install pinned to the `v0.5.3` tag, opening the `?token=` address, where Settings is, and why the `missing peer` lines are harmless.
- Settings page: **Refresh catalog** now shows how many models it found, or asks you to sign in or save a key first. The Grok button reads **Get sign-in code** to match the device-code flow. Card text no longer uses internal terms.
- Log files under `$DSH_HOME/subscriptions-lite/` and `/tmp/dsh-plugin-load-err.log` are created with mode 0600.

## 0.5.2 – 2026-12-16

- README: `dsh plugin add` needs `--profile`; the commands now include it. A local install needs `npm ci --omit=dev` in the checkout. New troubleshooting section (pnpm `ERR_PNPM_IGNORED_BUILDS`, load errors, OpenCode 429, Cursor preset). Corrected the OpenRouter and Agnes rows: both accept image input.
- package.json: ship README.zh.md and docs/; declare Node.js 22.19 or later.
- CI: pin actions to commit SHAs, stop persisting the checkout token, run `npm audit`; Dependabot for actions and npm. Issue and pull request templates.

## 0.5.1

- Removed unused code paths. No behaviour change.

## 0.5.0

- First public release. The OpenCode modules are written from a protocol spec (docs/opencode-protocol.md).
