# dsh-subscriptions-lite

A plugin for [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) that adds your SuperGrok, Grok Build (Cursor) and OpenCode subscriptions, plus free models from OpenRouter and Agnes, as model providers on one settings page. SuperGrok uses xAI sign-in and the official xAI Responses API; Cursor SDK accounts run Grok Build locally through the official `@cursor/sdk`. No separate Cursor or Grok Build CLI is required.

[中文](README.zh.md)

## Providers

| Provider | Sign-in | Models | Usage |
|---|---|---|---|
| SuperGrok (xAI) | xAI device-code sign-in on the card | Grok models from pi-ai's official xAI catalogue (Grok 4.3 / 4.5 / 4.6 / 4.7), with reasoning efforts | SuperGrok weekly quota |
| Grok Build (Cursor) | Browser login via the official `@cursor/sdk`, multiple accounts supported | Models and variant combinations from the SDK catalog; context, reasoning effort and fast mode are part of the model id | Cursor included usage |
| OpenCode | Your OpenCode CLI login, or the anonymous free pool | OpenCode's free models; image input where the catalogue allows it | OpenCode free pool |
| OpenRouter | API key | Models with zero prompt and completion price; image input where OpenRouter lists it | OpenRouter free models |
| Agnes | API key | Agnes models, text and image input | Agnes free models |


## Install

You need Node.js `^24.22.3` or `>=26.13.1` (DeepSeek Harness 0.4.0-rc.1's engines; the plugin package itself supports `>=22.19`). The GitHub and local installs also need git.

**1. Get the `dsh` command.** Install DeepSeek Harness 0.4.0-rc.1 or later from npm and check the version:

```sh
npm install -g @deepseek-ai/dsh
dsh --version
```

To skip the global install, replace `dsh` with `npx -y @deepseek-ai/dsh` in every command below.

**2. Add the plugin.** Plugins are installed per profile. `web` is the profile `dsh web` starts; the DSH Desktop app uses the `desktop` profile. In DSH Desktop, add the plugin from its built-in **Plugins** page (for a local install, choose the checkout directory). In a terminal, use `--profile desktop` instead of `--profile web` for Desktop.

The published npm package supports DeepSeek Harness `^0.4.0-rc.1`, including `0.4.0-rc.2`. Install the latest release:

```sh
dsh plugin --profile web add dsh-subscriptions-lite
```

pnpm may skip a release published less than 24 hours ago unless the version is named. To install 0.6.1 immediately:

```sh
dsh plugin --profile web add dsh-subscriptions-lite@0.6.1
```

In DSH Desktop, enter the same package name and version in **Plugins → Add plugin**.

To install this repository's latest commit instead:

```sh
dsh plugin --profile web add github:CyrusAurora/dsh-subscriptions-lite
```

A GitHub install records the commit in the profile lockfile, so later pushes do not change it; remove and reinstall from the same source to pick up newer commits. Pushes to `main` publish a newer package version to npm after tests pass.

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

- **SuperGrok (xAI):** click **xAI sign-in** and enter the displayed code on the xAI page. One xAI login is stored; after sign-in the card shows the SuperGrok weekly quota. Model requests use pi-ai's official xAI Responses provider and charge that weekly quota. **Refresh catalog** refreshes models and quota.
- **Grok Build (Cursor):** click **Browser sign-in** and authorize on the Grok Build page. The official SDK mints a user API key and the plugin stores it in DeepSeek Harness's credential store; each sign-in adds an account to the card. Use **Add account** for the second account, **Use** to switch the active one and **Sign out** to remove one. Accounts show the Cursor included-usage quota: legacy Cursor plans show the two monthly Grok / Composer and Other-models pools, shared-weekly plans show one pool. **Refresh catalog** also refreshes quota. No Cursor or Grok Build CLI is needed. DSH tools are offered through the SDK's custom-tool bridge, so they still run through DSH's sandbox, approval and tool cards.
- **OpenCode:** reads the login state saved by the local OpenCode CLI (no CLI process is started), lists its distinct accounts, and lets you switch with **Use**. Without a login it uses the smaller anonymous free pool, rate-limited per IP address.
- **OpenRouter, Agnes:** paste an API key on the card to add an account; each provider can hold several keys with **Add key**, **Use** and **Remove**. OpenRouter's free catalogue is visible before you add a key; chatting needs one.

Changes to checkboxes and switches save automatically after a short pause.

## Use

Choose a workspace, then pick a model from the model picker as usual. The picker lists two independent Grok providers:

- **SuperGrok (xAI):** uses SuperGrok subscription quota; its models come from pi-ai's official xAI catalogue, with reasoning efforts selectable per model.
- **Grok Build (Cursor):** uses Cursor SDK accounts and Cursor included usage; its models come from the active account's SDK catalog.

Each provider shows only the models checked on its card; unchecked models stay on the settings page so you can turn them back on. Refreshing a catalogue keeps your selections. After changing the model list, start a new session to be sure the picker has the update.

Grok Build (Cursor) models appear after the official SDK sign-in. Each Cursor account uses the local SDK session catalog for its own login, and available models can differ (the old SuperGrok SDK login is locked to Grok 4.7: 256k context, medium reasoning effort, Fast off). The picker shows the active Cursor account's catalog. Sessions saved by the earlier merged-card version belong to the Cursor SDK route; to use SuperGrok quota, pick a **SuperGrok (xAI)** model in the picker or start a new session.

Tool calls always run through DeepSeek Harness. Grok Build (Cursor) exposes the active DSH tools to the local SDK run as in-process custom tools; SuperGrok (xAI) sends tools to xAI Responses as regular function tools. When the model calls one, DSH receives a normal tool call, executes it under the usual sandbox and approval rules, and returns the result to the model.

## Where your credentials live

- Cursor SDK user API keys are stored in DeepSeek Harness credentials, not in the settings file. Only account ids, emails and expiry dates go to the browser settings page.
- The SuperGrok / xAI OAuth token and the plugin's logs are stored under `$DSH_HOME/subscriptions-lite/` (default `~/.dsh`); the directory is created with mode `0700` and the files with `0600`. Do not share or commit that directory.
- Nothing is sent anywhere except the provider you are calling.

## Limitations

- Disabling one provider does not affect the others.
- SuperGrok currently stores one xAI login (`xai.json`); signing in to another account replaces it, so multiple SuperGrok logins cannot be kept at once.
- Some OpenRouter free models are limited to approved clients and return 403 or 429.
- OpenCode requests carry the client version that service expects; a change on its side can reject requests until the plugin is updated.
- OpenCode token refresh uses the CLI's device-grant endpoint. If refresh fails, the stored token is used, then the anonymous pool.
- Grok Build (Cursor) uses the official SDK's **local** mode, not its cloud or CLI mode. The `@cursor/sdk` package and its platform runtime are installed as npm dependencies under their own license (not MIT); they are not vendored into this MIT project.
- SuperGrok (xAI) uses pi-ai's official xAI provider and Responses API; both model calls and the weekly quota check read the OAuth token in `xai.json`. The xAI token refreshes automatically.
- Quota display: Grok Build (Cursor) reads Cursor CLI's read-only `DashboardService/GetCurrentPeriodUsage` included-usage endpoint; SuperGrok reads the xAI CLI-proxy billing endpoint. These are not documented public APIs and may change. A failed read only affects its account or card. Quota is cached for about a minute; **Refresh catalog** forces a refresh.
- Measured 2026-12-28: Gmail's Cursor auto pool was 100% and a session received `You've hit your usage limit ... Get Cursor Pro`, while xAI billing showed 78% SuperGrok weekly usage. With SuperGrok split into its own provider, a real xAI Responses stream succeeded and Cursor included usage did not move.
- Model catalogues: Grok Build (Cursor) reads the SDK local-session `AiService/AvailableModels` catalogue (`lockedSelection` limits the old SuperGrok SDK account's usable variants); SuperGrok uses pi-ai's official xAI model catalogue.
- Switching providers or Cursor accounts is explicit. It affects the next new turn; an already running turn keeps the provider and account it started with.
- A fresh local SDK agent is built from the DSH transcript for each new user turn; SuperGrok turns send the full DSH transcript to xAI Responses. Compaction, history edits and branches are therefore reflected automatically.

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
- **A session says `You've hit your usage limit ... Get Cursor Pro` while SuperGrok still has quota:** that session uses the **Grok Build (Cursor)** provider and Cursor included usage. Pick the **SuperGrok (xAI)** provider and model in the picker; they are now separate cards and providers.
- **After upgrading, SuperGrok sign-in is not in the Grok Build card:** the cards are split. Use **xAI sign-in** on the **SuperGrok (xAI)** card; **Grok Build (Cursor)** only manages Cursor SDK accounts. The old Cursor OAuth login cannot be used by the SDK, so Cursor accounts still need a fresh browser sign-in.
- **Can SuperGrok use multiple accounts?** Not currently: one xAI login is stored. Sign out and sign in with the other account.
- **Why does Grok 4.7 have different reasoning choices per provider?** Grok Build (Cursor)'s SDK catalogue locks the old SuperGrok login to medium; SuperGrok (xAI) uses the official xAI catalogue and offers low / medium / high / xhigh.
- **Grok Build has no models after signing in or switching accounts:** click **Refresh catalog**, then start a new session so the model picker reloads. If the catalog still fails, sign out of that account and add it again.
- **A Grok Build run says `not signed in` or the provider is unavailable:** confirm the relevant card is enabled and signed in; for SuperGrok confirm its xAI login is still valid, for Cursor confirm the account is not expired and the SDK dependency installed with the plugin. Do not install a Cursor CLI to fix it.
- **A newly checked model is not in the picker:** start a new session.

## Development

```sh
npm ci
npm test
```

Tests run without DeepSeek Harness installed; host modules and the official SDK's network side are stubbed or faked. The real `@cursor/sdk` is installed by `npm ci`, so the module-load tests also verify that dependency is present. See [CONTRIBUTING.md](CONTRIBUTING.md), [docs/cursor-sdk.md](docs/cursor-sdk.md) and [docs/supergrok.md](docs/supergrok.md).

## License

MIT. Copyright 2026 CyrusAurora. Third-party code and its licenses are listed in [THIRD_PARTY_NOTICES](THIRD_PARTY_NOTICES). The official `@cursor/sdk` dependency has its own non-MIT license; this project does not relicense or vendor its code.
