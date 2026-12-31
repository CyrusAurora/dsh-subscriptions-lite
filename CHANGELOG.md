# Changelog

## 0.6.4 – 2026-12-31

- Removed the plugin-side image-budget guard from the OpenCode and free API routes. The host sizes request images itself; a check that throws while the plugin loads can only take the whole plugin down. The budget fields are the same on all three routes.
- A test now checks that every route's image budget fields are complete, so a bad constant fails in CI instead of at load.

## 0.6.3 – 2026-12-31

- Fixed a load failure introduced in 0.6.1. The OpenCode profile omitted `requestImageBudgetCount`, so the image-budget guard added in 0.6.1 threw while the plugin was loading and the whole plugin row failed to register. 0.6.1 and 0.6.2 are affected; 0.6.0 and earlier are not.
- Added a test that builds the OpenCode adapter. The existing load check only imported the module, so it stayed green.

## 0.6.2 – 2026-12-31

- The repository lockfile now resolves the transitive `ws` dependency to 8.23.4 instead of 8.23.2, which has high-severity advisories. Installs resolve `ws` through `@earendil-works/pi-ai`'s `^8.21.0` range; the override applies to this repository's own install and audit only.
- The publish workflow audits production dependencies before publishing, and creates a GitHub Release for the version it publishes.

## 0.6.1 – 2026-12-31

- Plugin manager descriptions in English and Chinese now match the split providers: SuperGrok (xAI) and Grok Build (Cursor) are separate, with where to open the page and the main limits.
- Install docs name the published npm package for DSH `^0.4.0-rc.1`, including a version pin for pnpm's 24-hour delay, and keep GitHub `main` for unreleased commits.
- Free API and OpenCode profiles now run the image-budget guard before they are handed to PiAiAdapter. The free-api guard was previously unreachable code after a return.
- The 0.6.0 notes below were rewritten so they describe the split that shipped, not the intermediate one-provider design. The npm publish, automatic publish-from-main, and tool-handoff timer fixes stay.

## 0.6.0 – 2026-12-29

- Published to npm for DeepSeek Harness `^0.4.0-rc.1`. Pushes to `main` publish a newer package version after tests pass; tag and GitHub Release triggers remain.
- Fixed Grok Build (Cursor) tool calls stalling when no other active handle kept the Node.js process alive: the tool-call handoff timer now keeps the process alive until the active stream hands the call to DSH.
- Split Grok into two independent providers and settings cards. **SuperGrok (xAI)** (`xai-sub`) owns xAI device login, pi-ai's official xAI catalogue and Responses inference, and the SuperGrok weekly quota. **Grok Build (Cursor)** (`cursor-subscription`) owns Cursor SDK browser accounts, the local SDK catalog, and Cursor included usage. Sessions saved by the earlier merged card stay on the Cursor SDK provider.
- Grok Build uses local agents from the official `@cursor/sdk` 1.7.0. The SDK is an npm dependency, so no separate Cursor or Grok Build CLI is required. Browser sign-in stores the per-account user API keys in DSH credentials. The card can hold multiple accounts, switch the active one, and sign one out. DSH tools are exposed to the local SDK run as in-process custom tools, so sandbox, approval, and tool cards stay with DSH. Each new user turn builds a fresh local agent from the DSH transcript.
- Model discovery reads the SDK local-session `AvailableModels` catalog. A `lockedSelection` can limit an account's usable variants. Quota reads Cursor's included-usage meter. These are undocumented endpoints and can change; a failed read affects only that account.
- SuperGrok stores one xAI login in `$DSH_HOME/subscriptions-lite/xai.json` (mode 0600). Signing in again replaces it. Model calls and the weekly quota check use that OAuth token, which refreshes automatically.
- DSH compatibility is `engines.dsh: ^0.4.0-rc.1`. Peer dependency ranges were raised to the same line.
- OpenCode lists distinct accounts stored by the local OpenCode CLI and lets the user select one. OpenRouter and Agnes store multiple API keys in DSH credentials. Switching accounts discards in-flight refresh work from the previous account.
- Removed the reverse-engineered Cursor adapter and the CommandCode provider. The official SDK is separately licensed; see `THIRD_PARTY_NOTICES`.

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
