# Changelog

## Unreleased

- Cursor: compaction, Timeline report, title and auto-review calls are isolated from the main conversation. They no longer resume or close its live tool bridge, overwrite its checkpoint, or inherit its history as a new user turn. Compaction sees the full transcript without DSH tool schemas.
- Cursor: a pending tool call resumes only when its own DSH tool result is present; an unmatched bridge is closed and rebuilt instead of sending a fabricated `Tool result not provided` result.
- Cursor: refreshed the vendored adapter from `@xcli-code/dsh-cursor-subscription` 0.6.12-mod.6. Native Cursor Read/Write/Grep/Shell/Web Fetch calls are translated to DSH tools and answered in Cursor's native result format; a heartbeat-only stall resumes from the Cursor checkpoint instead of ending the turn on the preamble text.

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
