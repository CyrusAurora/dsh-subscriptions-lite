# dsh-subscriptions-lite

[DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) 插件：把你的 SuperGrok、Grok Build (Cursor)、OpenCode 订阅，以及 OpenRouter、Agnes 的免费模型，作为模型提供方接进来，在同一个设置页管理。SuperGrok 使用 xAI 登录和官方 xAI Responses 接口；Cursor SDK 账号通过官方 `@cursor/sdk` 在本机运行 Grok Build。不需要单独安装 Cursor 或 Grok Build 命令行。

[English](README.md)

## 支持的提供方

| 提供方 | 登录方式 | 模型 | 使用额度 |
|---|---|---|---|
| SuperGrok (xAI) | 在卡片里用 xAI 登录码登录 | pi-ai 官方 xAI 目录中的 Grok 模型（Grok 4.3 / 4.5 / 4.6 / 4.7），支持思考强度 | SuperGrok 周额度 |
| Grok Build (Cursor) | 通过官方 `@cursor/sdk` 进行浏览器登录，可保存多个账号 | SDK 模型目录中的模型和变体组合；上下文、思考强度和快速模式都包含在模型 id 里 | Cursor included usage |
| OpenCode | 本机 OpenCode CLI 的登录，或匿名免费池 | OpenCode 的免费模型，目录标明支持图片的模型可以传图 | OpenCode 免费池 |
| OpenRouter | API Key | 输入和输出价格都为 0 的模型，OpenRouter 标明支持图片的可以传图 | OpenRouter 免费模型 |
| Agnes | API Key | Agnes 的模型，支持文本和图片输入 | Agnes 免费模型 |


## 安装

需要 Node.js `^24.22.3` 或 `>=26.13.1`（DeepSeek Harness 0.4.0-rc.1 的 engines 要求；插件包本身支持 `>=22.19`）。从 GitHub 或本地目录安装时还需要 git。

**1. 装好 `dsh` 命令。** 从 npm 安装 DeepSeek Harness 0.4.0-rc.1 或更新版本，并确认版本：

```sh
npm install -g @deepseek-ai/dsh
dsh --version
```

不想全局安装，就把下面每条命令里的 `dsh` 换成 `npx -y @deepseek-ai/dsh`。

**2. 安装插件。** 插件按 profile 安装：`web` 是 `dsh web` 使用的 profile，DSH 桌面版使用 `desktop` profile。桌面版在应用内的 **插件** 页安装（本地目录就选择 clone 出来的目录）；如果在终端里给桌面版安装，把下面命令的 `--profile web` 换成 `--profile desktop`。

npm 上已发布的版本支持 DeepSeek Harness `^0.4.0-rc.1`，其中包括 `0.4.0-rc.2`。安装最新发布版：

```sh
dsh plugin --profile web add dsh-subscriptions-lite
```

pnpm 可能跳过发布不满 24 小时的版本，除非写明版本号。要立刻安装 0.6.4：

```sh
dsh plugin --profile web add dsh-subscriptions-lite@0.6.4
```

在 DSH 桌面版里，**插件 → 添加插件** 填写相同的包名和版本。

要安装仓库里的最新提交，用：

```sh
dsh plugin --profile web add github:CyrusAurora/dsh-subscriptions-lite
```

从 GitHub 安装时，profile 的锁文件会记录当时的提交，之后的新提交不会自动改变已安装版本；想更新就从同一个来源卸载后重新安装。推送到 `main` 且测试通过后，会把更新的版本发布到 npm。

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

- **SuperGrok (xAI)：** 点 **xAI 登录**，打开 xAI 页面输入显示的登录码。当前只保存一份 xAI 登录，登录后卡片显示 SuperGrok 周额度；模型请求通过 pi-ai 官方 xAI provider 的 Responses 接口发出，扣 SuperGrok 周额度。点 **刷新目录** 同时刷新模型和额度。
- **Grok Build (Cursor)：** 点 **浏览器登录**，在 Grok Build 页面授权。官方 SDK 会签发一个用户 API Key，插件把它存进 DeepSeek Harness 的凭据库；每登录一次，卡片里就多一个账号。第二个账号点 **添加账号**，要用哪个账号就点它旁边的 **使用**，不用了就点 **退出登录**。每个账号下面显示 Cursor included-usage 额度：旧版 Cursor 套餐显示 Grok / Composer 与“其他模型”两个池，共享周池显示一个周额度。点 **刷新目录** 会同时刷新额度。不需要安装 Cursor 或 Grok Build CLI。DSH 工具通过 SDK 的 custom-tool 桥提供，仍然经过 DSH 的沙箱、审批和工具卡片。
- **OpenCode：** 读取本机 OpenCode CLI 保存的登录（不启动 CLI 进程），列出不同账号，可用 **使用** 切换；没有登录时使用额度更小、按 IP 限流的匿名免费池。
- **OpenRouter、Agnes：** 在卡片上填入 API Key 添加账号；每个提供方可以保存多个 Key，用 **添加 Key**、**使用**、**移除** 管理。OpenRouter 的免费模型目录不填 Key 也能看到，对话需要 Key。

勾选和开关的改动会在短暂停顿后自动保存。

## 使用

先选一个工作区，再像平常一样在模型选择器里选模型。模型选择器里有两个独立的 Grok 提供方：

- **SuperGrok (xAI)**：使用 SuperGrok 订阅额度，模型列表来自 pi-ai 官方 xAI 目录，可在模型上选思考强度。
- **Grok Build (Cursor)**：使用 Cursor SDK 账号和 Cursor included usage，模型列表来自当前账号的 SDK 模型目录。

每个提供方只显示卡片上勾选的模型；取消勾选的模型仍留在设置页，随时可以再打开。刷新模型目录不会清掉你的勾选。改完模型列表后，开一个新会话最稳妥。

Grok Build (Cursor) 的模型在官方 SDK 登录后才会出现。每个账号用自己登录态的本地 SDK 会话模型目录；账号的可用模型可以不同（SuperGrok 旧登录在 SDK 目录里锁定 Grok 4.7：256k 上下文、medium 思考强度、Fast 关闭）。选择器显示当前 Cursor 账号的模型目录。之前合并卡片版本保存的会话属于 Cursor SDK 通道；要使用 SuperGrok 额度，请在模型选择器改选 **SuperGrok (xAI)** 的模型，或新开会话。

工具调用始终由 DeepSeek Harness 执行。Grok Build (Cursor) 把当前可用的 DSH 工具作为进程内 custom tool 交给本地 SDK；SuperGrok (xAI) 把工具作为普通函数工具传给 xAI Responses。模型调用工具时，DSH 收到正常的工具调用，在原有沙箱和审批规则下执行，再把结果交回模型。

## 凭据保存在哪里

- Cursor SDK 的用户 API Key 存在 DeepSeek Harness 的凭据里，不写入设置文件；设置页只会拿到账号 id、邮箱和有效期。
- SuperGrok / xAI 的 OAuth 令牌和插件日志存在 `$DSH_HOME/subscriptions-lite/`（默认 `~/.dsh`），目录权限 `0700`，文件权限 `0600`。不要分享或提交这个目录。
- 除了你正在调用的提供方，插件不向任何地方发送数据。

## 限制

- 停用一个提供方不影响其他提供方。
- SuperGrok 目前只保存一份 xAI 登录（`xai.json`）；再登录另一个 SuperGrok 会替换旧的，不能同时保存多个。
- OpenRouter 的部分免费模型只对获准的客户端开放，会返回 403 或 429。
- OpenCode 的请求带有该服务要求的客户端版本，对方一改，请求可能被拒，直到插件更新。
- OpenCode 令牌续期使用 CLI 的设备授权接口。续期失败时先用已保存的令牌，再退回匿名免费池。
- Grok Build (Cursor) 使用官方 SDK 的**本地**模式，不使用它的云端或 CLI 模式；`@cursor/sdk` 包和平台运行时作为 npm 依赖安装，遵循它们自己的许可证（不是 MIT），没有 vendor 进这个 MIT 项目。
- SuperGrok (xAI) 使用 pi-ai 官方 xAI provider 和 Responses 接口，模型请求与周额度检查都读取 `xai.json` 里的 OAuth 令牌。xAI token 自动刷新。
- 额度显示：Grok Build (Cursor) 通过 Cursor CLI 同款的只读 `DashboardService/GetCurrentPeriodUsage` 接口读取 included usage；SuperGrok 通过 xAI CLI 代理账单接口读取周额度。这些不是公开文档化的接口，可能随上游变化；读取失败只影响对应账号或卡片。额度有约 1 分钟缓存，点 **刷新目录** 会强制刷新。
- 2026-12-28 实测：Gmail 的 Cursor auto 池已 100%，会话收到 `You've hit your usage limit ... Get Cursor Pro`，而 xAI 账单显示 SuperGrok 周额度 78%；把 SuperGrok 拆成独立提供方后，真实 xAI Responses stream 成功，期间 Cursor included usage 未变。
- 模型目录：Grok Build (Cursor) 读取 SDK 本地会话的 `AiService/AvailableModels` 目录（`lockedSelection` 会限制旧 SuperGrok SDK 账号的可用变体）；SuperGrok 使用 pi-ai 官方 xAI 模型目录。
- 账号切换是显式操作。切换提供方或 Cursor 账号只影响下一个新回合；已经开始的回合继续使用开始时选定的提供方和账号。
- 每次新的用户回合都会根据 DSH 会话记录建立新的本地 SDK agent；SuperGrok 回合把完整 DSH 记录交给 xAI Responses。压缩、历史编辑和分支会自动反映。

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
- **会话里报 `You've hit your usage limit ... Get Cursor Pro` 但 SuperGrok 还有额度：** 这个会话选的是 **Grok Build (Cursor)** 提供方，用的是 Cursor included usage。改选模型选择器里的 **SuperGrok (xAI)** 提供方和模型；两者现在是独立卡片和独立提供方。
- **升级后 Grok Build 卡片里找不到 SuperGrok 登录：** 现在拆成了两张卡片。**SuperGrok (xAI)** 卡片里用 **xAI 登录**；**Grok Build (Cursor)** 卡片只管理 Cursor SDK 账号。旧的 Cursor OAuth 登录不能给官方 SDK 使用，Cursor 账号仍需重新浏览器登录。
- **SuperGrok 能用多个账号吗？** 目前不能，只保存一份 xAI 登录；退出登录再登录另一个即可。
- **为什么 Grok 4.7 在不同提供方思考强度不一样？** Grok Build (Cursor) 的目录由 SDK 的 `lockedSelection` 限制为 medium（旧 SuperGrok 登录）；SuperGrok (xAI) 使用官方 xAI 目录，提供 low / medium / high / xhigh。
- **Grok Build 登录或切换账号后没有模型：** 先点 **刷新目录**，再新开会话刷新模型选择器。如果目录仍失败，先退出登录这个账号再重新添加。
- **Grok Build 运行提示 `not signed in` 或提供方不可用：** 确认对应卡片已启用且已登录；SuperGrok 再确认登录未过期，Cursor 再确认账号未过期、SDK 依赖已随插件安装。不要用安装 Cursor CLI 来排查。
- **新勾选的模型不在选择器里：** 开一个新会话。

## 开发

```sh
npm ci
npm test
```

测试不需要安装 DeepSeek Harness；宿主模块和官方 SDK 的网络侧用桩或 fake 代替。`npm ci` 会安装真正的 `@cursor/sdk`，因此模块加载测试也会检查该依赖存在。见 [CONTRIBUTING.md](CONTRIBUTING.md)、[docs/cursor-sdk.md](docs/cursor-sdk.md) 和 [docs/supergrok.md](docs/supergrok.md)。

## 许可证

MIT，Copyright 2026 CyrusAurora。第三方代码及其许可证见 [THIRD_PARTY_NOTICES](THIRD_PARTY_NOTICES)。官方 `@cursor/sdk` 依赖有其独立的非 MIT 许可证；本项目不重新许可也不 vendor 它的代码。
