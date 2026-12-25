# dsh-subscriptions-lite

[DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) 插件：把你的 Grok Build、OpenCode 订阅，以及 OpenRouter、Agnes 的免费模型，作为模型提供方接进来，在同一个设置页管理。原来的 Cursor 账号和 Grok 账号都可以通过官方 `@cursor/sdk` 在本机运行 Grok Build，不需要单独安装 Cursor 或 Grok Build 命令行。

[English](README.md)

## 支持的提供方

| 提供方 | 登录方式 | 模型 |
|---|---|---|
| Grok Build | 通过官方 `@cursor/sdk` 进行浏览器登录 | SDK 模型目录中的模型和变体组合；上下文、思考强度和快速模式都包含在模型 id 里 |
| OpenCode | 本机 OpenCode CLI 的登录，或匿名免费池 | OpenCode 的免费模型，目录标明支持图片的模型可以传图 |
| OpenRouter | API Key | 输入和输出价格都为 0 的模型，OpenRouter 标明支持图片的可以传图 |
| Agnes | API Key | Agnes 的模型，支持文本和图片输入 |


## 安装

需要 Node.js `^24.22.3` 或 `>=26.13.1`（DeepSeek Harness 0.3.0-rc.5 的 engines 要求；插件包本身支持 `>=22.19`）。从 GitHub 或本地目录安装时还需要 git。

**1. 装好 `dsh` 命令。** 从 npm 安装 DeepSeek Harness 0.3.0-rc.2 或更新版本，并确认版本：

```sh
npm install -g @deepseek-ai/dsh
dsh --version
```

不想全局安装，就把下面每条命令里的 `dsh` 换成 `npx -y @deepseek-ai/dsh`。

**2. 安装插件。** 插件按 profile 安装：`web` 是 `dsh web` 使用的 profile，DSH 桌面版使用 `desktop` profile。桌面版在应用内的 **插件** 页安装（本地目录就选择 clone 出来的目录）；如果在终端里给桌面版安装，把下面命令的 `--profile web` 换成 `--profile desktop`。从 npm 安装：

```sh
dsh plugin --profile web add dsh-subscriptions-lite
```

也可以从 GitHub 的 `main` 分支安装，安装时会取当时最新的提交：

```sh
dsh plugin --profile web add github:CyrusAurora/dsh-subscriptions-lite
```

在 DSH 桌面版里，同样可以在 **插件 → 添加插件** 中填写这个 GitHub 来源。不需要发布 tag。profile 的锁文件会记录安装时的提交，之后 GitHub 上的新提交不会自动改变已安装版本；想更新时从同一个 GitHub 来源卸载后重新安装即可。

也可以从本地目录安装。本地安装是链接到这个目录，所以依赖要装在这个目录里：

```sh
git clone https://github.com/CyrusAurora/dsh-subscriptions-lite
(cd dsh-subscriptions-lite && npm ci --omit=dev)
dsh plugin --profile web add "$PWD/dsh-subscriptions-lite"
```

安装时会列出一串 `missing peer @deepseek-ai/...`，还可能提示 `protobufjs` 的构建脚本被忽略。这两种都正常：这些包由 DeepSeek Harness 自己提供，插件也用不到 protobufjs 的脚本。插件不需要构建。

**3. 启动并打开 Harness。** 用 DSH 桌面版的话直接打开桌面应用，不用运行 `dsh web`。

```sh
dsh web
```

打开它打印出来的地址 `http://127.0.0.1:3080/?token=...`，要带上 token，不带会返回 401。Harness 已经在运行时，装好或更新插件后刷新网页即可，不用重启。侧边栏 **插件** 页的已安装插件里能看到 **订阅接入**，就说明装好了。

## 配置

点左下角 **更多** → **设置** → **订阅接入**。每个提供方一张卡片，有登录或 API Key、启用开关和模型列表。点 **刷新目录** 后会显示找到了多少个模型，没登录或没填 Key 时会提示先登录或先保存 Key。

- **Grok Build：** 点 **浏览器登录**，在 Grok Build 页面授权。原来的 Cursor 账号或 Grok 账号都可以。官方 SDK 会签发一个用户 API Key，插件把它存进 DeepSeek Harness 的凭据库；每登录一次，卡片里就多一个账号。第二个账号点 **添加账号**，要用哪个账号就点它旁边的 **使用**。每个账号下面显示官方 SDK 调用实际扣费的 Grok Build included-usage 额度：旧版 Cursor 套餐显示 Grok / Composer 与“其他模型”两个池，共享周额度的套餐显示一个周池。原 Grok / SuperGrok 账号另外显示一行由已保存 xAI 登录读取的 SuperGrok 周额度；那是 xAI 的独立计量，当前官方 SDK 调用不扣它。点 **刷新目录** 会同时刷新额度。不需要安装 Cursor 或 Grok Build CLI。旧的 Cursor OAuth 登录不能用于 SDK，SDK 仍需要重新登录；原 Grok 账号的 xAI 登录只用于读取周额度。DSH 工具通过 SDK 的 custom-tool 桥提供，仍然经过 DSH 的沙箱、审批和工具卡片。
- **OpenCode：** 读取本机 OpenCode CLI 保存的登录（不启动 CLI 进程），列出不同账号，可用 **使用** 切换；没有登录时使用额度更小、按 IP 限流的匿名免费池。
- **OpenRouter、Agnes：** 在卡片上填入 API Key 添加账号；每个提供方可以保存多个 Key，用 **添加 Key**、**使用**、**移除** 管理。OpenRouter 的免费模型目录不填 Key 也能看到，对话需要 Key。

勾选和开关的改动会在短暂停顿后自动保存。

## 使用

先选一个工作区，再像平常一样在模型选择器里选模型。每个提供方只显示卡片上勾选的模型；取消勾选的模型仍留在设置页，随时可以再打开。刷新模型目录不会清掉你的勾选。改完模型列表后，开一个新会话最稳妥。

Grok Build 的模型在官方 SDK 登录后才会出现。每个账号用自己登录态的本地 SDK 会话模型目录；账号的可用模型可以不同（SuperGrok 账号只有它锁定的 Grok 4.7：256k 上下文、medium 思考强度、Fast 关闭）。选择器显示当前账号的模型目录。添加或切换账号后点 **刷新目录**，再新开会话刷新选择器。

工具调用始终由 DeepSeek Harness 执行。Grok Build 路径会把当前可用的 DSH 工具作为进程内 custom tool 交给本地 SDK 运行；模型调用工具时，DSH 收到正常的工具调用，在原有沙箱和审批规则下执行，再把结果交回同一个 SDK run。

## 凭据保存在哪里

- API Key 存在 DeepSeek Harness 的凭据里，不写入设置文件；Grok Build 官方 SDK 为每个账号签发的用户 API Key 都存在这里。设置页只会拿到账号 id、邮箱和有效期。
- 订阅令牌和插件日志存在 `$DSH_HOME/subscriptions-lite/`（默认 `~/.dsh`），目录权限 `0700`，文件权限 `0600`。不要分享或提交这个目录。
- 除了你正在调用的提供方，插件不向任何地方发送数据。

## 限制

- 停用一个提供方不影响其他提供方。
- OpenRouter 的部分免费模型只对获准的客户端开放，会返回 403 或 429。
- OpenCode 的请求带有该服务要求的客户端版本，对方一改，请求可能被拒，直到插件更新。
- OpenCode 令牌续期使用 CLI 的设备授权接口。续期失败时先用已保存的令牌，再退回匿名免费池。
- Grok Build 使用官方 SDK 的**本地**模式，不使用它的云端或 CLI 模式。`@cursor/sdk` 包和平台运行时作为 npm 依赖安装，遵循它们自己的许可证（不是 MIT），没有 vendor 进这个 MIT 项目。
- 官方 SDK 本身没有套餐额度方法。所有账号的 Grok Build included-usage 额度都通过 Cursor CLI 同款的只读 `DashboardService/GetCurrentPeriodUsage` 接口读取：用账号 Key 换取访问令牌，再由周期长度区分共享周池和旧版月套餐的两个池。原 Grok / SuperGrok 账号先确认 SDK token 的来源是 `grok|` 账号，再按 xAI 登录邮箱匹配；匹配后额外用之前的 CLI 代理账单接口显示一行 SuperGrok 周额度，这个 xAI 周额度是独立计量，当前官方 SDK 调用不扣它（2026-12-26 实测一次 22,642 输入 token 的 Grok 4.7 调用让 Cursor included usage 从 total 0.5% 增至 3%、auto 1% 增至 6%，xAI 周额度仍为 78%）。xAI token 和邮箱查询自动刷新。这些不是公开文档化的 SDK API，可能随上游变化；某个账号读取失败会单独显示，不影响其他账号或模型调用。额度有约 1 分钟缓存，点 **刷新目录** 会强制刷新。
- 切换账号是显式操作，只影响下一个 SDK run；已经开始的回合继续使用开始时选定的账号。没有自动换号。
- 每次新的用户回合都会根据 DSH 会话记录建立新的本地 SDK agent；压缩、历史编辑和分支会自动反映。旧版逆向 Cursor 适配器或已退役的 `xai-sub` 提供方保存的模型 id 在新目录中可能不存在；升级后请新开会话，或改选当前可用的 Grok Build 模型。
- 旧的 xAI OAuth 文件（`$DSH_HOME/subscriptions-lite/xai.json`）只用于读取原 Grok / SuperGrok 账号的周额度，不再注册模型提供方；保留它才能持续显示这份额度。

## 常见问题

- **`dsh: command not found`：** 用 `npm install -g @deepseek-ai/dsh` 安装 Harness，或者把 `dsh` 换成 `npx -y @deepseek-ai/dsh`。
- **`error: required option '--profile <name>' not specified`**：`--profile` 要写在 `plugin` 和 `add` 之间，照上面的命令写即可。
- **从 GitHub 安装时报 `ERR_PNPM_IGNORED_BUILDS`（`protobufjs`）：** 较新的 pnpm 遇到带安装脚本的依赖会停下来，本插件用不到这个脚本。在 `~/.dsh/profiles/web/pnpm-workspace.yaml`（DSH 桌面版用 `~/.dsh/profiles/desktop/pnpm-workspace.yaml`；设置了 `DSH_HOME` 就是 `$DSH_HOME/profiles/...`）里加上下面两行，再运行一次同样的命令：
  ```yaml
  allowBuilds:
    protobufjs: false
  ```
- **本地安装后报 `Cannot find package '@earendil-works/pi-ai'`：** 在克隆的目录里运行 `npm ci --omit=dev`。
- **页面提示无法创建默认工作区：** 这是 Harness 本身的提示，用 **选择工作区** 选一个文件夹即可。
- **装好后看不到订阅接入页面：** 先刷新网页。还没有，说明插件加载失败，错误会追加写入 `/tmp/dsh-plugin-load-err.log`。
- **OpenCode 返回 429（`FreeUsageLimitError`）：** 匿名免费池按 IP 限流。用 OpenCode CLI 登录（`opencode auth login`），或者过一会儿再试。
- **升级后 Grok Build 显示未登录，或者旧的 Grok 卡片不见了：** 旧的 Cursor OAuth 和 xAI 设备码登录都不能给官方 SDK 使用，旧的 Grok 卡片也已经退役。原来的 Cursor 账号和 Grok 账号各点一次 **浏览器登录** 即可，新的 SDK Key 会替换旧凭据。不需要单独登录任何 CLI。
- **怎么添加第二个账号？** 点 **添加账号**。如果浏览器沿用了上次的登录，请在浏览器里切换账号（或换一个浏览器配置）再完成页面；登录完成后账号会加进卡片。要用哪个账号，就点它旁边的 **使用**。
- **Grok Build 登录或切换账号后没有模型：** 先点 **刷新目录**，再新开会话刷新模型选择器。如果目录仍失败，先移除这个账号再重新添加。
- **SuperGrok 的 Grok 4.7 为什么只有 medium，选不了思考强度？** 2026-12-25/26 实测：**你的 SuperGrok 订阅有效，不是免费账号。** xAI 的 `/v1/settings` 返回 `subscription_tier_display: SuperGrok`，`/rest/subscriptions` 是 active 的 `GROK_PRO`。不过官方 SDK 的模型调用扣的是 Cursor/Grok Build 侧的 included-usage 额度（Free with SuperGrok），不是 SuperGrok 周额度；后者会单独显示，且不随 SDK 调用增加。这里的 `Free` 只是 **Grok Build 侧的模型权益档位**，不是你的 xAI 订阅状态。`AvailableModels` 的原始响应有完整的 60 个模型（Grok 4.7 有 16 个变体），但 `displayConfiguration.lockedSelection` 把可用选择锁为 `grok-4.7`、`context=256k`、`reasoning_effort=medium`、`fast=false`。直接发 high / xhigh / low 都返回 `Model unavailable on Free ... fixed settings`。插件的 `xai.json` 只用于读周额度，旧 xAI 模型通道已删除；想在官方拿回思考强度，需要在官方账号里 Unify / 切到 X Subscription。参见 [官方 Grok 4.7 文档](https://docs.grok.com/build/agents-window/help/models-and-usage/grok-4-7)。
- **Grok Build 运行提示 `not signed in` 或提供方不可用：** 确认 Grok Build 卡片已启用且当前账号未过期，同时确认 SDK 依赖已随插件安装；不要用安装 Cursor CLI 来排查。
- **新勾选的模型不在选择器里：** 开一个新会话。

## 开发

```sh
npm ci
npm test
```

测试不需要安装 DeepSeek Harness；宿主模块和官方 SDK 的网络侧用桩或 fake 代替。`npm ci` 会安装真正的 `@cursor/sdk`，因此模块加载测试也会检查该依赖存在。见 [CONTRIBUTING.md](CONTRIBUTING.md) 和 [docs/cursor-sdk.md](docs/cursor-sdk.md)。

## 许可证

MIT，Copyright 2026 CyrusAurora。第三方代码及其许可证见 [THIRD_PARTY_NOTICES](THIRD_PARTY_NOTICES)。官方 `@cursor/sdk` 依赖有其独立的非 MIT 许可证；本项目不重新许可也不 vendor 它的代码。
