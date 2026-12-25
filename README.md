# dsh-subscriptions-lite

A plugin for [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) that adds your Grok Build and OpenCode subscriptions, plus free models from OpenRouter, CommandCode and Agnes, as model providers on one settings page. Grok Build (former Cursor and former Grok accounts alike) runs locally through the official `@cursor/sdk`; no separate Cursor or Grok Build CLI is required.

[中文](README.zh.md)

## Providers

| Provider | Sign-in | Models |
|---|---|---|
| Grok Build | Browser login via the official `@cursor/sdk` | Models and variant combinations from the SDK catalog; context, reasoning effort and fast mode are part of the model id |
| OpenCode | Your OpenCode CLI login, or the anonymous free pool | OpenCode's free models; image input where the catalogue allows it |
| OpenRouter | API key | Models with zero prompt and completion price; image input where OpenRouter lists it |
| CommandCode | API key | Models whose id ends in `:free` |
| Agnes | API key | Agnes models, text and image input |

> **Risk notice:** The OpenCode lane uses unofficial, reverse-engineered client interfaces. It may stop working at any time and may conflict with that service's terms. The Grok Build lane uses the official `@cursor/sdk`; that SDK is **not** MIT-licensed and is governed by its own license and Cursor's terms. See [THIRD_PARTY_NOTICES](THIRD_PARTY_NOTICES).

**Grok Build is now the only Grok connection.** After Grok and Cursor merged, former Cursor accounts and former Grok accounts can both sign in to Grok Build. The card can hold several accounts; sign in once per account and choose which one is active. The old xAI device-code Grok lane (`xai-sub`) is retired and is no longer registered.

## Install

You need Node.js 24.22.3 or later (DeepSeek Harness requires it). The GitHub and local installs also need git.

**1. Get the `dsh` command.** Install DeepSeek Harness 0.3.0-rc.2 or later from npm and check the version:

```sh
npm install -g @deepseek-ai/dsh
dsh --version
```

To skip the global install, replace `dsh` with `npx -y @deepseek-ai/dsh` in every command below.

**2. Add the plugin.** Plugins are installed per profile. `web` is the profile `dsh web` starts; the DSH Desktop app uses the `desktop` profile. In DSH Desktop, add the plugin from its built-in **Plugins** page (for a local install, choose the checkout directory). In a terminal, use `--profile desktop` instead of `--profile web` for Desktop. From npm:

```sh
dsh plugin --profile web add dsh-subscriptions-lite
```

Or from GitHub's `main` branch, which installs the latest commit at install time:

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

- **Grok Build:** click **Browser sign-in** and authorize on the Grok Build page. Either a former Cursor account or a former Grok account works. The official SDK mints a user API key and the plugin stores it in DeepSeek Harness's credential store; each sign-in adds an account to the card. Use **Add account** for the second account, and **Use** to switch the active one. Each account row shows its own total, Auto and API pool usage and reset date; **Refresh catalog** also refreshes quota. No Cursor or Grok Build CLI is needed. Previous Cursor OAuth and xAI device-code logins are not reused; sign in again after upgrading. DSH tools are offered through the SDK's custom-tool bridge, so they still run through DSH's sandbox, approval and tool cards.
- **OpenCode:** if the OpenCode CLI is signed in on this machine, the plugin uses and refreshes that login. Otherwise it uses the anonymous free pool, which is smaller and rate-limited per IP address.
- **OpenRouter, CommandCode, Agnes:** paste an API key on the card. OpenRouter's free catalogue is visible before you add a key; chatting needs one.

Changes to checkboxes and switches save automatically after a short pause.

## Use

Choose a workspace, then pick a model from the model picker as usual. Each provider shows only the models checked on its card; unchecked models stay on the settings page so you can turn them back on. Refreshing a catalogue keeps your selections. After changing the model list, start a new session to be sure the picker has the update.

Grok Build models appear after the official SDK sign-in. With several accounts, the picker shows the catalog of the active account. Use **Refresh catalog** after adding or switching accounts, and start a new session to refresh the picker.

Tool calls always run through DeepSeek Harness. For Grok Build, the plugin exposes the active DSH tools to the local SDK run as in-process custom tools. When the model calls one, DSH receives a normal tool call, executes it under the usual sandbox and approval rules, and returns the result to the same SDK run.

## Where your credentials live

- API keys are stored in DeepSeek Harness credentials, not in the settings file. That includes every user API key minted by the official Grok Build SDK sign-in. Only account ids, emails and expiry dates go to the browser settings page.
- Subscription tokens and the plugin's logs are stored under `$DSH_HOME/subscriptions-lite/` (default `~/.dsh`); the directory is created with mode `0700` and the files with `0600`. Do not share or commit that directory.
- Nothing is sent anywhere except the provider you are calling.

## Limitations

- Disabling one provider does not affect the others.
- Some OpenRouter free models are limited to approved clients and return 403 or 429.
- CommandCode and OpenCode requests carry the client version those services expect; a change on their side can reject requests until the plugin is updated.
- OpenCode token refresh uses the CLI's device-grant endpoint. If refresh fails, the stored token is used, then the anonymous pool.
- Grok Build uses the official SDK's **local** mode, not its cloud or CLI mode. The `@cursor/sdk` package and its platform runtime are installed as npm dependencies under their own license (not MIT); they are not vendored into this MIT project.
- The official SDK itself has no plan-quota method. The Grok Build card uses the Cursor CLI's read-only `DashboardService/GetCurrentPeriodUsage` dashboard endpoint with each account's own SDK user key to read total, Auto-pool and API-pool usage plus the reset date (not a documented public SDK API; it may change). A failed read is shown per account and does not affect other accounts or model calls. Quota is cached for about a minute; **Refresh catalog** forces a refresh.
- Account switching is explicit. It affects the next SDK run; an already running turn keeps the account it started with. There is no automatic account failover.
- A fresh local SDK agent is built from the DSH transcript for each new user turn. Compaction, history edits and branches are therefore reflected automatically. Model ids saved by the previous reverse-engineered Cursor adapter or the retired `xai-sub` provider may not exist in the new catalog; start a new session or pick a current Grok Build model after upgrading.
- The old xAI OAuth file (`$DSH_HOME/subscriptions-lite/xai.json`) is no longer read. It can be removed after signing in with the SDK.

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
- **After upgrading, Grok Build shows as signed out, or my old Grok card disappeared:** the old Cursor OAuth login and xAI device-code login cannot be used by the official SDK, and the old Grok card has been retired. Click **Browser sign-in** once for each account (former Cursor and former Grok); the new SDK keys replace the old stored credential. No separate CLI sign-in is needed.
- **How do I add my second account?** Click **Add account**. If the browser reuses the previous sign-in, switch accounts there (or use another browser profile) and complete the page; the account is added when it returns. Select **Use** beside the account that should serve new turns.
- **Grok Build has no models after signing in or switching accounts:** click **Refresh catalog**, then start a new session so the model picker reloads. If the catalog still fails, remove and add that account again.
- **A Grok Build run says `not signed in` or the model provider is unavailable:** confirm the Grok Build card is enabled and signed in, and that the SDK dependency installed with the plugin. Do not install a Cursor CLI to fix it.
- **A newly checked model is not in the picker:** start a new session.

## Development

```sh
npm ci
npm test
```

Tests run without DeepSeek Harness installed; host modules and the official SDK's network side are stubbed or faked. The real `@cursor/sdk` is installed by `npm ci`, so the module-load tests also verify that dependency is present. See [CONTRIBUTING.md](CONTRIBUTING.md) and [docs/cursor-sdk.md](docs/cursor-sdk.md).

## License

MIT. Copyright 2026 CyrusAurora. Third-party code and its licenses are listed in [THIRD_PARTY_NOTICES](THIRD_PARTY_NOTICES). The official `@cursor/sdk` dependency has its own non-MIT license; this project does not relicense or vendor its code.

The OpenCode protocol details this plugin relies on (endpoints, headers, the session id format, which tool declarations the free tier accepts) were first documented by [Ebony-Vinyl/dsh-our-free-model](https://github.com/Ebony-Vinyl/dsh-our-free-model). No code from that project is used here; the OpenCode modules are written from [docs/opencode-protocol.md](docs/opencode-protocol.md).
