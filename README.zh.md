# Plugin kit

[English](README.md) · [Русский](README.ru.md) · [简体中文](README.zh.md)

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE) [![DSH >= 0.2.2-rc.1](https://img.shields.io/badge/DSH-%3E%3D0.2.2--rc.1-blue.svg)](package.json)

Plugin kit 用于生成 DeepSeek Harness 插件包（bundle）并按打包约定检查它。它在会话中注册斜杠命令 `/new-plugin` 和 `/verify-plugin`、模型工具 `plugin_kit`，以及同样两项操作的 Node CLI（`bin/plugin-kit.mjs`）。它作用于会话工作目录里的普通文件。它没有 Client 半边：不添加侧边栏行、面板或设置页，也从不把插件包安装到配置档案里——把插件包加进配置始终是 **Plugins → Add plugin** 里的显式操作。

## 添加内容

| 行 | 作用 |
| --- | --- |
| `/new-plugin <package-name> [flags]` | 斜杠命令。在会话工作目录写入 `<package-name>/`：`package.json`、`cordis.patch.yml`、`index.js`、`locale/en.json`、`locale/ru.json`、`icon.svg`、`README.md`，加 `--client` 时还有 `client.js`。 |
| `/verify-plugin [path]` | 斜杠命令。对一个插件包或某个目录里的每个插件包运行打包检查清单，结果不是 ok 时（插件包里有错误，或没有找到插件包）以错误作答。 |
| `plugin_kit` | 模型工具，两个动作：`scaffold` 与 `verify`。只在会话工作区内生成插件包，并拒绝解析到工作区外的 `dir`；`verify` 只读。操作失败时返回 `ok: false` 和原因，而不是抛出异常。 |
| `bin/plugin-kit.mjs` | CLI：`new`/`scaffold`、`verify`/`check`、`help`。`verify` 在结果不是 ok 时（插件包里有错误，或没有找到插件包）以退出码 1 结束，调用有误时以 2 结束。 |
| Loader 行 `plugin-kit` | `cordis.patch.yml` 里插入的一行，只有 Host 半边。没有 Client 半边，也没有 `dsh.client` 声明。 |

## 安装

DSH 0.2.2-rc.1 或更新版本。

**在 DSH 中。** 用 **Plugins → Add plugin**，安装规格为 `github:maxisoft-git/dsh-plugin-kit`。插件管理器会为整个配置档案安装它；新会话会加载它。

**从本地检出。** 先 `git clone https://github.com/maxisoft-git/dsh-plugin-kit.git`，然后用 **Plugins → Add plugin** 安装这个绝对目录。

## 使用

1. 按上面的方式安装插件包，并确认它已在 **Plugins** 中启用。
2. 新建一个会话。两条命令都可在输入框里使用；它们不会产生模型消息，因为生成和检查都是文件操作。
3. `/new-plugin` 创建一个插件包目录。包名必需，可用的参数：

   - `--title "…"` — 显示标题，默认由包名生成；
   - `--description "…"` — 插件管理器里的描述；
   - `--command <name>` — 新插件包的斜杠命令，默认是去掉 `dsh-` 的包名；
   - `--client` — 同时写入 Client 半边，带一个 `conversation.composer.dock` 占位；
   - `--dir <parent>` — 在另一个父目录下创建，默认是会话工作目录。

   生成不会并入已存在的非空目录：`--force` 只在 CLI 上提供。

   ```text
   /new-plugin dsh-my-plugin --title "My plugin" --description "Adds one command." --command my-plugin
   /new-plugin @local/dsh-my-panel --client
   ```

4. `/verify-plugin` 对给定路径运行检查清单（默认是会话工作目录）。指向一个装着多个插件包的目录，一次调用就会逐个检查。

   ```text
   /verify-plugin dsh-my-plugin
   /verify-plugin .
   ```

   检查分组：`manifest`、`bundle`、`commands`（空的 `input.hint` 会被这个版本拒绝注册，整个插件无法激活）、`inject`（对象形式的 `inject` 会被当作服务名读取，检查失败）、`exports`、`patch`、`icon`（字节与扩展名一致、256 KiB 上限、SVG 需有 `viewBox`、不得含 script/foreignObject/image）、`locale`（`meta.title`、`meta.description`、`meta.detail` 必须位于包内、1 MiB 上限）、`files`、`client`、`syntax`（`node --check`）以及 `profile`（信息行）。

5. 也可以让模型执行同样的操作，无需人工命令，每个动作一次调用。工具只在会话工作区内写入：`dir` 相对它解析，指向工作区外的路径会被拒绝。`verify` 从不写入。

   ```json
   { "action": "scaffold", "name": "dsh-my-plugin", "title": "My plugin", "command": "my-plugin" }
   ```

   ```json
   { "action": "verify", "dir": "dsh-my-plugin" }
   ```

6. 在 shell 里，于本仓库的检出目录中：

   ```sh
   node bin/plugin-kit.mjs new dsh-my-plugin --title "My plugin"
   node bin/plugin-kit.mjs verify dsh-my-plugin   # exit 1 on errors
   node bin/plugin-kit.mjs verify .               # every bundle in the folder
   ```

## 配置

没有配置键。Loader 行没有 `config` 块，命令和 CLI 需要的全部来自参数和会话工作目录。

| 键 | 默认值 | 含义 | 存放位置 |
| --- | --- | --- | --- |
| — | — | 没有配置键。 | `cordis.patch.yml` 的 `plugin-kit` 行（无 `config`） |

## 数据与网络

没有任何数据离开这台机器。插件包不发起网络请求、不做遥测、不联系任何主机。它会接触：

- **读取**要检查的目录：`package.json`、`cordis.patch.yml`、`locale/*.json`、图标、`README.md` 与详情文档，以及它解析的 runtime JavaScript 文件。
- **写入**只限生成的插件包文件。`plugin_kit` 工具在会话工作区内写入，拒绝解析到工作区外的 `dir`；`/new-plugin` 和 CLI 写入交给它们的目录。除非 CLI 带 `--force`，已存在的目录不会被改动。
- **每个 runtime 文件启动一个子进程**：`syntax` 分组用 `node --check --input-type=module`。不启动其他进程。
- **读取 `$DSH_PROFILE_DIR/package.json`**（该变量已设置时），仅用于说明包是否已安装在当前配置档案里（`profile` 行）。
- 在以上目录之外不保存任何内容，也不在两次运行之间保留缓存。

要关闭它，在 **Plugins** 里停用插件包：命令和工具会随该行一起消失。CLI 是普通的 Node 脚本，从检出目录仍可继续使用。

## 安全

[SECURITY.md](SECURITY.md) 说明如何报告漏洞、支持哪些版本以及处理流程。这个插件的专项报告——它读取什么、什么离开机器、使用哪些服务和路径——在 [SECURITY-AUDIT.md](SECURITY-AUDIT.md)。

生成的插件包文件会把显示标题嵌入文档注释；写入前标题会被清理，因此其中的 `*/` 无法提前结束生成的注释。模型工具只在会话工作区内写入，`verify` 从不修改它检查的插件包。

请通过 GitHub Security Advisories 私下报告：<https://github.com/maxisoft-git/dsh-plugin-kit/security/advisories/new>。请不要为漏洞开公开 issue。

## 要求

- DSH 0.2.2-rc.1 或更新版本（`package.json` 里的 `engines.dsh`）。
- Node.js 22.19.0 或更新版本（`engines.node`），用于 CLI 和脚本。
- 没有与操作系统相关的代码：文件和路径处理在 macOS、Linux 和 Windows 上一致。
- 没有依赖，也不需要外部工具。

## 开发

```sh
npm test             # node scripts/smoke.mjs
npm run verify       # node scripts/verify-bundle.mjs
```

`scripts/smoke.mjs` 在临时目录里生成测试样例，并检查：干净的插件包通过检查且没有警告；损坏的插件包会失败 `locale`、`icon`、`syntax`、`patch` 分组；CLI 退出码为 1 和 0；模型工具声明两个动作；一个目录会被逐个插件包检查；第二次在同一目录生成会被拒绝。`scripts/verify-bundle.mjs` 是 CI 关卡：清单结构、`dsh.bundle.patch`、`locale/en.json`、`locale/ru.json` 和 `locale/zh.json`、README、`LICENSE`、`CHANGELOG.md`、`SECURITY.md`、`SECURITY-AUDIT.md`、Client 半边声明，以及绝对家目录路径检查。

要在本地使用检出目录，用 **Plugins → Add plugin** 安装它的绝对路径；没有构建步骤，也不需要 `node_modules`。仓库结构：

- `index.js` — Host 半边：两条命令和 `plugin_kit` 工具定义；
- `lib/kit.mjs` — 生成与检查的核心，命令、工具和 CLI 共用；
- `lib/templates.mjs` — 生成插件包时写入的文件；
- `bin/plugin-kit.mjs` — CLI 入口；
- `scripts/smoke.mjs`、`scripts/verify-bundle.mjs` — 测试与 CI 检查；
- `cordis.patch.yml`、`locale/`、`icon.svg` — 插件包封装。

## 许可

MIT © 2026 maxisoft-git
