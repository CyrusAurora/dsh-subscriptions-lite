# dsh-subscriptions-lite

A plugin for [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) that adds your Grok Build and OpenCode subscriptions, plus free models from OpenRouter and Agnes, as model providers on one settings page. Former Cursor accounts run Grok Build locally through the official `@cursor/sdk`; former Grok accounts use the xAI subscription once matched to SuperGrok sign-in. No separate Cursor or Grok Build CLI is required.

[中文](README.zh.md)

## Providers

| Provider | Sign-in | Models |
|---|---|---|
| Grok Build | Cursor accounts: browser login via the official `@cursor/sdk`; SuperGrok: device-code xAI sign-in on the card | Models and variant combinations from the SDK catalog; context, reasoning effort and fast mode are part of the model id |
| OpenCode | Your OpenCode CLI login, or the anonymous free pool | OpenCode's free models; image input where the catalogue allows it |
| OpenRouter | API key | Models with zero prompt and completion price; image input where OpenRouter lists it |
| Agnes | API key | Agnes models, text and image input |


## Install

You need Node.js `^24.22.3` or `>=26.13.1` (DeepSeek Harness 0.4.0-rc.1's engines; the plugin package itself supports `>=22.19`). The GitHub and local installs also need git.

**1. Get the `dsh` command.** Install DeepSeek Harness 0.4.0-rc.1 or later from npm and check the version:

```sh
npm install -g @deepseek-ai/dsh
dsh --version
```

To skip the global install, replace `dsh` with `npx -y @deepseek-ai/dsh` in every command below.

**2. Add the plugin.** Plugins are installed per profile. `web` is the profile `dsh web` starts; the DSH Desktop app uses the `desktop` profile. In DSH Desktop, add the plugin from its built-in **Plugins** page (for a local install, choose the checkout directory). In a terminal, use `--profile desktop` instead of `--profile web` for Desktop. DSH 0.4.0-rc.1 requires the GitHub `main` branch: as of 2026-12-28, npm's 0.5.4 still supports DSH 0.3 only:

```sh
dsh plugin --profile web add github:CyrusAurora/dsh-subscriptions-lite
```

In DSH Desktop the same source can be entered in **Plugins → Add plugin**. No release tag is required. The profile lockfile records the commit that was installed, so later pushes do not change it; remove and reinstall the plugin from the same GitHub source to pick up newer commits.

Or from a local checkout. A local install links to the checkout, so its dependencies must be installed there:

```sh
git clone https://github.com/CyrusAurora/dsh-subscriptions-lite
(cd dsh-subscriptions-lite && npm ci --omit=dev)
dsh plugin --profile web add "$PWD/dsh-subscriptions-lite"
```

The install prints a list of `missing peer @deepseek-ai/...` lines and may warn about `protobufjs` build scripts. Both are expected: DeepSeek Harness provides those packages itself, and the plugin does not need the protobufjs script. The plugin needs no build step.

**3. Start Harness and open it.** For DSH Desktop, open the app instead of running `dsh web`.

```sh
dsh web
```

Open the address it prints, `http://127.0.0.1:3080/?token=...`, including the token; the bare address returns 401. If Harness was already running, refresh the page after installing or updating the plugin; no restart is needed. **Plugins** in the sidebar should list **Subscriptions** under installed plugins.

## Set up

Open **More** (bottom left) → **Settings** → **Subscriptions**. Each provider has its own card with a sign-in or API key field, an enable switch and a model list. **Refresh catalog** reports how many models it found, or asks you to sign in or save a key first.

- **Grok Build:** click **Browser sign-in** and authorize on the Grok Build page. Either a former Cursor account or a former Grok account works. The official SDK mints a user API key and the plugin stores it in DeepSeek Harness's credential store; each sign-in adds an account to the card. Use **Add account** for the second account, and **Use** to switch the active one. Sign in to **SuperGrok (xAI)** at the bottom of the card with the xAI device code. Former Cursor accounts use Cursor included usage through the official SDK (legacy monthly plans show the Grok / Composer and Other-models pools; a shared weekly plan shows one pool). When a former Grok account's email matches the SuperGrok sign-in, its model requests go to xAI Responses and charge the SuperGrok weekly quota; the card shows that charged weekly meter directly. A broken or mismatched xAI sign-in reports an error instead of silently spending Cursor included usage. **Refresh catalog** also refreshes quota. No Cursor or Grok Build CLI is needed. A previous Cursor OAuth login cannot be used by the SDK, so sign in again after upgrading. DSH tools are offered through the SDK's custom-tool bridge or xAI Responses function tools, so they still run through DSH's sandbox, approval and tool cards.
- **OpenCode:** reads the login state saved by the local OpenCode CLI (no CLI process is started), lists its distinct accounts, and lets you switch with **Use**. Without a login it uses the smaller anonymous free pool, rate-limited per IP address.
- **OpenRouter, Agnes:** paste an API key on the card to add an account; each provider can hold several keys with **Add key**, **Use** and **Remove**. OpenRouter's free catalogue is visible before you add a key; chatting needs one.

Changes to checkboxes and switches save automatically after a short pause.

## Use

Choose a workspace, then pick a model from the model picker as usual. Each provider shows only the models checked on its card; unchecked models stay on the settings page so you can turn them back on. Refreshing a catalogue keeps your selections. After changing the model list, start a new session to be sure the picker has the update.

Grok Build models appear after the official SDK sign-in. Each account uses the local SDK session catalog for its own login, and available models can differ (the SuperGrok account has only its locked Grok 4.7: 256k context, medium reasoning effort, Fast off). Former Grok accounts list only models the xAI endpoint serves. The picker shows the active account's catalog. Use **Refresh catalog** after adding or switching accounts, and start a new session to refresh the picker.

Tool calls always run through DeepSeek Harness. For Cursor accounts, the plugin exposes the active DSH tools to the local SDK run as in-process custom tools. For former Grok accounts, the SuperGrok route sends the tools to xAI Responses as regular function tools. When the model calls one, DSH receives a normal tool call, executes it under the usual sandbox and approval rules, and returns the result to the model.

## Where your credentials live

- API keys are stored in DeepSeek Harness credentials, not in the settings file. That includes every user API key minted by the official Grok Build SDK sign-in. Only account ids, emails and expiry dates go to the browser settings page.
- The SuperGrok / xAI OAuth token, subscription tokens and the plugin's logs are stored under `$DSH_HOME/subscriptions-lite/` (default `~/.dsh`); the directory is created with mode `0700` and the files with `0600`. Do not share or commit that directory.
- Nothing is sent anywhere except the provider you are calling.

## Limitations

- Disabling one provider does not affect the others.
- Some OpenRouter free models are limited to approved clients and return 403 or 429.
- OpenCode requests carry the client version that service expects; a change on its side can reject requests until the plugin is updated.
- OpenCode token refresh uses the CLI's device-grant endpoint. If refresh fails, the stored token is used, then the anonymous pool.
- Cursor accounts use the official SDK's **local** mode, not its cloud or CLI mode; former Grok / SuperGrok accounts use pi-ai's official xAI provider Responses API. The `@cursor/sdk` package and its platform runtime are installed as npm dependencies under their own license (not MIT); they are not vendored into this MIT project.
- Each Grok Build account shows the meter its requests actually charge. Cursor accounts read the SDK included-usage quota through Cursor CLI's read-only `DashboardService/GetCurrentPeriodUsage` endpoint; the account key is exchanged for an access token and the cycle length distinguishes a shared weekly pool from legacy monthly two-pool plans. When a former Grok / SuperGrok account has an SDK access token with the `grok|` origin and its email matches the saved xAI login, requests go through xAI Responses and charge the SuperGrok weekly quota; the same xAI login reads the CLI-proxy billing API. On 2026-12-28 the SuperGrok weekly meter was 78% while the Cursor auto pool was 100% and returned Cursor's usage-limit error; routing to xAI then completed a real stream. The xAI token and email lookup refresh automatically. These are not documented public SDK APIs and may change. A failed read is shown per account and does not affect other accounts or model calls. Quota is cached for about a minute; **Refresh catalog** forces a refresh.
- Account switching is explicit. It affects the next turn; an already running turn keeps the account it started with. There is no automatic account failover.
- A fresh local SDK agent is built from the DSH transcript for each new user turn; former Grok / SuperGrok turns send the full DSH transcript to xAI Responses. Compaction, history edits and branches are therefore reflected automatically. Model ids saved by the previous reverse-engineered Cursor adapter or the retired `xai-sub` provider may not exist in the new catalog; start a new session or pick a current Grok Build model after upgrading.
- The xAI OAuth file (`$DSH_HOME/subscriptions-lite/xai.json`) authenticates SuperGrok model calls and reads the SuperGrok weekly quota. Its token refreshes automatically, and the bottom of the Grok Build card can sign it in again or out.

## Troubleshooting

- **`dsh: command not found`:** install Harness with `npm install -g @deepseek-ai/dsh`, or put `npx -y @deepseek-ai/dsh` in place of `dsh`.
- **`error: required option '--profile <name>' not specified`**: `--profile` goes between `plugin` and `add`, as in the commands above.
- **`ERR_PNPM_IGNORED_BUILDS` for `protobufjs` on a GitHub install:** recent pnpm versions stop on dependencies with install scripts. The plugin does not need that script. Add these lines to `~/.dsh/profiles/web/pnpm-workspace.yaml` (DSH Desktop uses `~/.dsh/profiles/desktop/pnpm-workspace.yaml`; with `DSH_HOME` set, use `$DSH_HOME/profiles/...`) and run the same command again:
  ```yaml
  allowBuilds:
    protobufjs: false
  ```
- **`Cannot find package '@earendil-works/pi-ai'` after a local install:** run `npm ci --omit=dev` in the checkout.
- **The page says it cannot create a default workspace:** that is Harness itself; pick a folder with **Choose workspace**.
- **No Subscriptions page after installing:** refresh the page. If it is still missing, the plugin failed to load; the error is appended to `/tmp/dsh-plugin-load-err.log`.
- **OpenCode answers 429 (`FreeUsageLimitError`):** the anonymous pool is limited per IP address. Sign in with the OpenCode CLI (`opencode auth login`) or wait and try again.
- **After upgrading, Grok Build shows as signed out, or my old Grok card disappeared:** the old Cursor OAuth login cannot be used by the official SDK, and the old Grok card is now part of Grok Build. Click **Browser sign-in** once for each account (former Cursor and former Grok); the new SDK keys replace the old stored credential. A former Grok account also needs **SuperGrok (xAI)** signed in at the bottom of the card to use the SuperGrok weekly quota. No separate CLI sign-in is needed.
- **How do I add my second account?** Click **Add account**. If the browser reuses the previous sign-in, switch accounts there (or use another browser profile) and complete the page; the account is added when it returns. Select **Use** beside the account that should serve new turns.
- **Grok Build has no models after signing in or switching accounts:** click **Refresh catalog**, then start a new session so the model picker reloads. If the catalog still fails, sign out of that account and add it again.
- **A session says `You've hit your usage limit ... Get Cursor Pro` while SuperGrok still has quota:** that request used Cursor SDK included usage. A former Grok account must also be added as a Grok Build account, have **SuperGrok (xAI)** signed in at the bottom of the card, and have a matching email before the plugin routes its model requests to xAI Responses; the card then shows the SuperGrok weekly meter as its main quota. Cursor-only accounts still charge only Cursor included usage.
- **Why does my SuperGrok account show only Grok 4.7 at medium effort with no reasoning choices?** As measured on 2026-12-25/26: **your SuperGrok subscription is active; this is not a free account.** xAI's `/v1/settings` reports `subscription_tier_display: SuperGrok` and `/rest/subscriptions` is an active `GROK_PRO` subscription. The model catalogue still comes from the official SDK: the raw `AvailableModels` response had the full 60-model catalog (16 Grok 4.7 variants), but its `displayConfiguration.lockedSelection` pinned the usable choice to `grok-4.7`, `context=256k`, `reasoning_effort=medium`, `fast=false`; direct SDK requests with high / xhigh / low returned `Model unavailable on Free ... fixed settings`. `Free` here is only **Grok Build's model-entitlement tier**, not your xAI subscription status. Once matched to SuperGrok sign-in, actual requests for this model go through xAI Responses and charge the SuperGrok weekly quota. Getting more effort choices through the official service requires unifying the account to The X Subscription. See the [official Grok 4.7 docs](https://docs.grok.com/build/agents-window/help/models-and-usage/grok-4-7).
- **A Grok Build run says `not signed in` or the model provider is unavailable:** confirm the Grok Build card is enabled and its account is not expired; for a former Grok account also confirm **SuperGrok (xAI)** shows signed in and the card does not report an xAI sign-in failure or email mismatch. Confirm the SDK dependency installed with the plugin. Do not install a Cursor CLI to fix it.
- **A newly checked model is not in the picker:** start a new session.

## Development

```sh
npm ci
npm test
```

Tests run without DeepSeek Harness installed; host modules and the official SDK's network side are stubbed or faked. The real `@cursor/sdk` is installed by `npm ci`, so the module-load tests also verify that dependency is present. See [CONTRIBUTING.md](CONTRIBUTING.md) and [docs/cursor-sdk.md](docs/cursor-sdk.md).

## License

MIT. Copyright 2026 CyrusAurora. Third-party code and its licenses are listed in [THIRD_PARTY_NOTICES](THIRD_PARTY_NOTICES). The official `@cursor/sdk` dependency has its own non-MIT license; this project does not relicense or vendor its code.
