# dsh-subscriptions-lite

A plugin for [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) that adds your Grok, Cursor and OpenCode subscriptions, plus free models from OpenRouter, CommandCode and Agnes, as model providers on one settings page.

[中文](README.zh.md)

## Providers

| Provider | Sign-in | Models |
|---|---|---|
| Grok | xAI device code | Official xAI catalogue with thinking levels; weekly quota shown on the card |
| Cursor | Browser login | Models available to your Cursor plan; reasoning depth is part of the model id |
| OpenCode | Your OpenCode CLI login, or the anonymous free pool | OpenCode's free models; image input where the catalogue allows it |
| OpenRouter | API key | Models with zero prompt and completion price; image input where OpenRouter lists it |
| CommandCode | API key | Models whose id ends in `:free` |
| Agnes | API key | Agnes models, text and image input |

> **Risk notice:** The Cursor and OpenCode lanes use unofficial, reverse-engineered client interfaces. They may stop working at any time and may conflict with those services' terms. Use them at your own discretion, with your own accounts.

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

Or from GitHub, pinned to a release tag so a later push cannot change what you run:

```sh
dsh plugin --profile web add github:CyrusAurora/dsh-subscriptions-lite#v0.5.4
```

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

- **Grok:** click **Get sign-in code**, open the xAI page and enter the code. The provider route is `xai-sub`, so an existing `xai` provider in your profile keeps working.
- **Cursor:** click **Browser sign-in**. Use the **standard** agent preset. Under the PTC preset the model only sees `run_code` and tries to call Cursor's own tools, which this plugin refuses.
- **OpenCode:** if the OpenCode CLI is signed in on this machine, the plugin uses and refreshes that login. Otherwise it uses the anonymous free pool, which is smaller and rate-limited per IP address.
- **OpenRouter, CommandCode, Agnes:** paste an API key on the card. OpenRouter's free catalogue is visible before you add a key; chatting needs one.

Changes to checkboxes and switches save automatically after a short pause.

## Use

Choose a workspace, then pick a model from the model picker as usual. Each provider shows only the models checked on its card; unchecked models stay on the settings page so you can turn them back on. Refreshing a catalogue keeps your selections. After changing the model list, start a new session to be sure the picker has the update.

Grok and Cursor models appear in the picker before you sign in. Sign in on their cards before using them, or uncheck them there to hide them.

Tool calls always run through DeepSeek Harness. The Cursor provider refuses Cursor's own Read, Write and Shell tools so the model uses the host's tools instead.

## Where your credentials live

- API keys are stored in DeepSeek Harness credentials, not in the settings file.
- Subscription tokens and the plugin's logs are stored under `$DSH_HOME/subscriptions-lite/` (default `~/.dsh`); the directory is created with mode `0700` and the files with `0600`. Do not share or commit that directory.
- Nothing is sent anywhere except the provider you are calling.

## Limitations

- Disabling one provider does not affect the others.
- Some OpenRouter free models are limited to approved clients and return 403 or 429.
- CommandCode and OpenCode requests carry the client version those services expect; a change on their side can reject requests until the plugin is updated.
- OpenCode token refresh uses the CLI's device-grant endpoint. If refresh fails, the stored token is used, then the anonymous pool.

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
- **A Cursor model only calls `run_code` or Cursor's own tools:** switch the agent preset to standard.
- **A long Cursor session keeps compacting, or the model says `Tool result not provided`:** update the plugin and restart DeepSeek Harness. Cursor's compaction, Timeline report, title and review calls no longer share the main conversation's Cursor run. If a session already contains a corrupted summary, start a new session for it.
- **A Cursor model says it is about to write or call a tool, then the turn ends without doing it:** the progress watchdog used to end a step after 60 seconds of heartbeats. A slow model can still be generating a large tool call. Update the plugin; it now waits for Cursor's explicit turn end after partial output.
- **A newly checked model is not in the picker:** start a new session.

## Development

```sh
npm ci
npm test
```

Tests run without DeepSeek Harness installed; host modules are stubbed. See [CONTRIBUTING.md](CONTRIBUTING.md).

## License

MIT. Copyright 2026 CyrusAurora. Third-party code and its licenses are listed in [THIRD_PARTY_NOTICES](THIRD_PARTY_NOTICES).

The OpenCode protocol details this plugin relies on (endpoints, headers, the session id format, which tool declarations the free tier accepts) were first documented by [Ebony-Vinyl/dsh-our-free-model](https://github.com/Ebony-Vinyl/dsh-our-free-model). No code from that project is used here; the OpenCode modules are written from [docs/opencode-protocol.md](docs/opencode-protocol.md).
