# dsh-subscriptions-lite

[DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) 插件：把你的 Grok、Cursor、OpenCode 订阅，以及 OpenRouter、CommandCode、Agnes 的免费模型，作为模型提供方接进来，在同一个设置页管理。

[English](README.md)

## 支持的提供方

| 提供方 | 登录方式 | 模型 |
|---|---|---|
| Grok | xAI 设备码 | xAI 官方模型目录和思考档位，卡片上显示周额度 |
| Cursor | 浏览器登录 | 你的 Cursor 套餐可用的模型，思考强度包含在模型 id 里 |
| OpenCode | 本机 OpenCode CLI 的登录，或匿名免费池 | OpenCode 的免费模型，目录标明支持图片的模型可以传图 |
| OpenRouter | API Key | 输入和输出价格都为 0 的模型，OpenRouter 标明支持图片的可以传图 |
| CommandCode | API Key | id 以 `:free` 结尾的模型 |
| Agnes | API Key | Agnes 的模型，支持文本和图片输入 |

> **风险提示：** Cursor 和 OpenCode 两条通道使用的是非官方、逆向得到的客户端接口，随时可能失效，也可能与这些服务的条款冲突。是否使用请自行判断，并使用你自己的账号。

## 安装

需要 Node.js 24.22.3 及以上（DeepSeek Harness 的要求）。从 GitHub 或本地目录安装时还需要 git。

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

也可以从 GitHub 安装，固定到发布 tag，之后的提交不会改变你运行的代码：

```sh
dsh plugin --profile web add github:CyrusAurora/dsh-subscriptions-lite#v0.5.4
```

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

- **Grok：** 点 **获取登录码**，打开 xAI 页面输入这个码。路由名是 `xai-sub`，profile 里已有的 `xai` 提供方不受影响。
- **Cursor：** 点 **浏览器登录**。请使用**标准**代理预设。PTC 预设下模型只能看到 `run_code`，会去调用 Cursor 自己的工具，本插件会拒绝这些调用。
- **OpenCode：** 本机 OpenCode CLI 已登录时，插件读取并自动续期这份登录；否则使用匿名免费池，额度更小，并按 IP 地址限流。
- **OpenRouter、CommandCode、Agnes：** 在卡片上填 API Key。OpenRouter 的免费模型目录不填 Key 也能看到，对话需要 Key。

勾选和开关的改动会在短暂停顿后自动保存。

## 使用

先选一个工作区，再像平常一样在模型选择器里选模型。每个提供方只显示卡片上勾选的模型；取消勾选的模型仍留在设置页，随时可以再打开。刷新模型目录不会清掉你的勾选。改完模型列表后，开一个新会话最稳妥。

Grok 和 Cursor 的模型在登录前就会出现在选择器里。用之前先在卡片上登录，或者在卡片上取消勾选把它们藏起来。

工具调用始终由 DeepSeek Harness 执行。Cursor 提供方会拒绝 Cursor 自带的 Read、Write、Shell 工具，让模型改用宿主的工具。

## 凭据保存在哪里

- API Key 存在 DeepSeek Harness 的凭据里，不写入设置文件。
- 订阅令牌和插件日志存在 `$DSH_HOME/subscriptions-lite/`（默认 `~/.dsh`），目录权限 `0700`，文件权限 `0600`。不要分享或提交这个目录。
- 除了你正在调用的提供方，插件不向任何地方发送数据。

## 限制

- 停用一个提供方不影响其他提供方。
- OpenRouter 的部分免费模型只对获准的客户端开放，会返回 403 或 429。
- CommandCode 和 OpenCode 的请求带有这些服务要求的客户端版本，对方一改，请求可能被拒，直到插件更新。
- OpenCode 令牌续期使用 CLI 的设备授权接口。续期失败时先用已保存的令牌，再退回匿名免费池。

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
- **Cursor 模型只调用 `run_code` 或 Cursor 自己的工具：** 把代理预设换成标准。
- **Cursor 长会话反复压缩，或模型说 `Tool result not provided`：** 更新插件并重启 DeepSeek Harness。Cursor 的压缩、Timeline 摘要、标题和审查调用不再共用主对话的 Cursor run。已经写坏摘要的旧会话，请新开会话继续。
- **Cursor 模型说“现在去写/去调用工具”后轮次直接结束、没有实际动手：** 旧版进度看门狗会在 60 秒只有心跳时结束这一步，但慢模型此时可能仍在生成很大的工具调用。更新插件后，已有部分输出时会继续等 Cursor 明确结束本轮，不再把 60 秒静默当成最终答复。
- **新勾选的模型不在选择器里：** 开一个新会话。

## 开发

```sh
npm ci
npm test
```

测试不需要安装 DeepSeek Harness，宿主模块用桩代替。见 [CONTRIBUTING.md](CONTRIBUTING.md)。

## 许可证

MIT，Copyright 2026 CyrusAurora。第三方代码及其许可证见 [THIRD_PARTY_NOTICES](THIRD_PARTY_NOTICES)。

插件依赖的 OpenCode 协议细节（端点、请求头、session id 格式、免费档接受哪些工具声明）最早由 [Ebony-Vinyl/dsh-our-free-model](https://github.com/Ebony-Vinyl/dsh-our-free-model) 记录。本插件没有使用它的代码，OpenCode 相关模块按 [docs/opencode-protocol.md](docs/opencode-protocol.md) 编写。
