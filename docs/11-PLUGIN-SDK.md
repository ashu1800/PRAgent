# PRAgent 插件 SDK 与扩展开发（v1）

PRAgent 支持从本地 `.pragent-plugin` 文件或构建目录安装插件，提供两种运行时。宿主不会执行 `npm install`。所有 Node 插件都使用 stdin/stdout 上的 JSON-RPC 2.0，日志只能写 stderr。

| 需求 | 清单 | SDK 入口 |
| --- | --- | --- |
| 斜杠命令、命令面板、声明式表单 | `runtime: "command"`（默认） | `runExtension`，每次命令新建进程，见第 3 节 |
| 常驻状态、Agent 工具与钩子、事件、宿主 API、交互面板 | `runtime: "service"` | `runService`，双向通信，见第 11 节 |

[`@pragent/extension-sdk`](../packages/extension-sdk) 是零运行时依赖的 ESM 包，附 TypeScript 类型，要求 Node.js `>=20`。第一次开发建议按 [SDK 快速开始](../packages/extension-sdk/README.md#从零跑通示例) 生成并构建一个完整的服务插件。升级已有项目请看[版本兼容与迁移指南](../packages/extension-sdk/MIGRATING.md)及[变更日志](../packages/extension-sdk/CHANGELOG.md)。

> **安全边界（先读）**
>
> 插件安装默认禁用。启用插件等于信任其 `bundle.mjs` 以**当前用户的 OS 权限**执行任意 Node.js 代码：可读写文件、访问网络、启动子进程；PRAgent **不提供 OS 级沙箱**。只启用你审查过来源的插件，不要把插件等同于不可信内容隔离机制。

---

## 1. 分发与安装模型

- 推荐以 **`.pragent-plugin` 单文件包**分发。用户在「设置 → 插件管理 → 选择插件包」中查看清单、版本和权限，确认后安装。原有「安装本地插件」仍可选择构建目录。
- 两种方式都只安装固定文件名的 `plugin.json` 和预先构建的 `bundle.mjs`，声明富面板时还会安装 `ui.html`。其余文件不打包、不复制。
- 宿主不会执行 `npm install`、`pnpm install`，也不会在运行时解析 `node_modules`。所有业务依赖必须在构建时打进 `bundle.mjs`。
- 插件安装后默认禁用，需用户显式启用；启用状态按插件记录。一次性命令超时、插件禁用或卸载时宿主会尽力终止对应进程树。
- **开发链接**是单独的显式模式：开发者可在设置里连接外部构建目录；PRAgent 不复制文件，每次调用都会重新读取并验证该目录中的 `plugin.json` 与 `bundle.mjs`。保存构建产物后，下一次调用就使用新版本。链接默认禁用，启用前需确认代码会以当前用户权限运行；断开只删除链接记录，不会删除源码。
- 对已连接且启用的开发插件，工作台可查看单次调用的受限 stderr 尾段与错误摘要（最多各 4 KiB）；普通已安装插件的 stderr 不会通过 IPC 回传。
- 宿主在真正调用命令时才探测并缓存 Node（`>=20`）；仅检查/列出插件时不做探测。

推荐目录结构：

```text
my-plugin/
  plugin.json          # 固定文件名，宿主校验并复制
  bundle.mjs           # 固定文件名，预打包入口，宿主复制
  ui.html              # 声明富面板时需要，样式与脚本内联（脚本按静态哈希放行）
  src/                 # 开发期源码，不随安装复制
  package.json         # 开发期依赖与构建脚本，不随安装复制
```

固定文件必须是普通文件，不能是符号链接。`plugin.json` ≤256 KiB、`bundle.mjs` ≤8 MiB、`ui.html` ≤2 MiB。

### 1.1 打包与交付

以下命令使用第 5 节示例已构建的 `dist` 目录：

```bash
npx pragent-plugin pack dist --host-version 1.0.9
npx pragent-plugin check example.session-status-1.0.0.pragent-plugin --host-version 1.0.9
```

`pack` 默认读取当前目录，先做静态预检，再在当前工作目录生成 `<id>-<version>.pragent-plugin`。也可以用 `--out ./session-status.pragent-plugin` 指定文件名。输出已存在时不会覆盖。`check` 既能检查目录，也能检查包文件。两条命令都不执行插件代码；打包不是构建，必须先把依赖和面板资源内联。

把这一个文件交给用户即可。`pack` 和包文件的 `check` 会打印相同的**内容摘要**，它绑定安装的原始字节，和直接对包文件运行 `sha256sum` 得到的值不同。摘要可以检测损坏，**不能证明发布者身份**；更新已启用的插件前也必须核对来源。

### 1.2 升级和失败处理

发布新版本时保持 `id` 不变，递增 `version` 后重新构建、打包。用户再次选择插件包，预览会列出旧版和新版、完整权限及新增能力。此时确认的是替换现有代码，旧进程和在途请求会停止，未完成的操作不会重放。

- 只有安装副本可以通过包升级，原先从目录安装的副本也可以。新旧版本都必须为 `X.Y.Z`（每段 1–9 位数字，无前导零），按数字比较，例如 `1.10.0` 高于 `1.9.0`。同版、降级、内置 ID、开发链接和摘要异常的副本不能直接覆盖。旧版非标准版本号仍可从目录安装和运行，不参与自动比较。
- 原先停用的插件保持停用。已启用的插件如果新增了实际可用的受控接口，或从显式 `permissions` 变为不声明权限的兼容模式，升级后会停用，需重新审查并启用。其余升级保留启用状态。服务在下次需要时才启动。
- 升级只替换安装副本。`host.settings` 的 `.data/<id>.json` 和声明式配置的 `.config/<id>.json` 不会被覆盖；字段变更见第 2.6 节。不要把要保留的数据写入插件安装目录。
- 确认时重新检查包内容、已安装副本摘要和启用状态。任一变化都需重新预览。宿主先在同一卷暂存并复查内容，再备份旧目录、切换目录并原子写入安装记录。切换或记录写入失败时尝试还原旧目录；若文件系统阻止还原，错误会报告保留的备份位置。这是**安装阶段**的回滚，不会运行新代码做探测，也不会在后续业务调用报错时自动降级。

### 1.3 `.pragent-plugin` 文件格式 v1

无压缩、无路径表。所有长度均为字节数，按下列顺序连续写入，不允许尾随数据：

| 区段 | 内容 |
| --- | --- |
| 标识（16 字节） | ASCII `PRAGENT-PLUGIN` 后接 `00 01` 两个字节（十六进制） |
| 长度（12 字节） | 三个大端 `uint32`，依次为 `plugin.json`、`bundle.mjs`、`ui.html` 的长度；未声明 UI 时最后一项为 0 |
| 内容 | 按上述顺序放置原始文件字节，不重写 JSON、BOM 或换行 |
| 摘要（64 字节） | 安装内容的 SHA-256 小写十六进制 ASCII |

摘要与目录安装复用相同算法：先输入 ASCII `pragent-plugin-files-v1` 和一个零字节，声明 UI 时改用 `pragent-plugin-files-v2` 和一个零字节。再按表中顺序为每个文件输入大端 `uint64` 长度和原始字节。未声明 UI 时只有两个文件；声明了空 `ui.html` 时仍计入第三个长度。相同的安装文件会打出逐字节相同的包。

---

## 2. `plugin.json` manifest

字段统一使用 **camelCase**。未知顶层字段允许存在（便于向前兼容），但已知字段会被严格校验；不合法时宿主拒绝安装/加载。

编辑器可引用 SDK 自带的 [Draft 7 JSON Schema](../packages/extension-sdk/plugin.schema.json)。`init` 自动复制该文件并设置 `"$schema": "./plugin.schema.json"`；已有项目可改用相对于清单的 `./node_modules/@pragent/extension-sdk/plugin.schema.json`。它只用于补全与提示，宿主不解析此引用。Schema 按规范写法提示枚举和文本长度，跨项唯一性、命令引用、精确字节数及实际文件仍由预检与宿主检查。

```json
{
  "apiVersion": 1,
  "id": "example",
  "name": "示例扩展",
  "version": "0.1.0",
  "description": "一个最小 manifest 形状示例",
  "commands": [
    { "id": "greet", "title": "生成问候" }
  ],
  "prompts": [
    { "id": "review", "title": "评审清单", "text": "请按以下清单评审当前改动：\n\n1. 正确性\n2. 边界条件\n3. 回归风险" }
  ],
  "panels": [
    {
      "id": "greet-panel",
      "title": "问候面板",
      "text": "填写名字后运行；命令结果中的 prompt 只作为预览/草稿，需用户显式发送。",
      "fields": [
        { "id": "name", "label": "名字" }
      ],
      "actions": [
        { "command": "greet", "label": "运行" }
      ]
    }
  ]
}
```

### 2.1 顶层字段

| 字段 | 类型 | 约束 |
| --- | --- | --- |
| `apiVersion` | number | 必须精确为 `1`。 |
| `id` | string | 插件唯一 id。小写 ASCII，首字符 `[a-z0-9]`，其余 `[a-z0-9._-]`，长度 ≤64；禁止冒号、路径分隔符、连续点、首尾点，禁止 Windows 保留名（`CON`、`PRN`、`AUX`、`NUL`、`COM1`–`COM9`、`LPT1`–`LPT9`），并保留 `state.json` 给宿主。 |
| `name` | string | 非空，≤120 字符。 |
| `version` | string | 插件自身版本。目录安装接受 ≤64 字符的非空文本；分发包和原地升级要求稳定版本 `X.Y.Z`。 |
| `minHostVersion` | string | 可选，最低 PRAgent 桌面端版本；示例中 `1.0.9` 指首次引入声明式配置、受控权限与单文件包的最低版本（当前仓库桌面端为 `1.1.1`）。 |
| `minSdkVersion` | string | 可选，最低开发工具版本，如 `0.1.0`。 |
| `permissions` | string[] | 可选，允许使用的宿主能力，详见第 2.5 节。 |
| `configuration` | array | 可选，1–32 个设置项，按声明顺序生成原生设置表单，详见第 2.6 节。 |
| `description` | string | 可选，≤4096 字符。 |
| `commands` | array | 可选，≤64 项，`id` 必须唯一。 |
| `prompts` | array | 可选，≤64 项，`id` 必须唯一、`text` 非空且 ≤64 KiB UTF-8 字节；`text` 是多行模板，保留原始换行/缩进，仅拒绝 `\n`/`\r`/`\t` 之外的控制字符。 |
| `panels` | array | 可选，≤32 项，`id` 必须唯一。 |
| `runtime` | string | `command`（默认）或 `service`。 |
| `tools` / `agent` | array / object | 模型工具、系统提示与动态钩子，使用规则见第 11 节。 |

外部安装或开发链接不能使用宿主内置的 `pragent.progress-rules`、`pragent.instructions` 或已退役的 `pragent.timeline` 插件 id。

`commands`、`prompts`、`panels`、`panels[].fields` 的 `id` 使用同一套规则：小写 ASCII，首字符 `[a-z0-9]`，其余 `[a-z0-9._-]`，≤64 字符，禁止连续点和首尾点。`commands` 与 `prompts` 是独立命名空间，允许同名。

`id`、`name`、`version`、`title`、`label` 等字段会去掉首尾空白后再校验；`prompt.text` **不做 trim**（全空白仍视为空并拒绝），保留原始缩进与换行。`title`、`label` 不允许控制字符；`description`、`prompt.text`、`panels[].text` 允许换行/回车/制表符，其余控制字符拒绝。

### 2.2 `commands[]`

```json
{ "id": "greet", "title": "生成问候" }
```

- `id`：命令短 id；宿主通过 JSON-RPC 的 `params.command` 原样发送该短 id。
- `title`：非空，≤120 字符，用于界面展示。

命令会以斜杠命令 `/plugin:<pluginId>:<commandId>` 出现在用户可调用的命令中，例如 `/plugin:example:greet`。同一命令也会出现在**命令面板**（command palette）中；从命令面板触发时，宿主传入空参数：`args` 为 `""`、`inputs` 为 `{}`。各入口共享同一个 `command/run` 调用：

| 入口 | `args` | `inputs` |
| --- | --- | --- |
| 斜杠命令 | 命令名后的参数，去掉首尾空白 | 空对象 |
| 命令面板 | 空字符串 | 空对象 |
| 工作台命令选择器 | 参数输入框中的文本，保留首尾空白 | 空对象 |
| 插件面板按钮 | 空字符串 | 面板字段的字符串值 |

### 2.3 `prompts[]`

```json
{ "id": "review", "title": "评审清单", "text": "请按以下清单评审当前改动……" }
```

- `id` 为 prompt 短 id；`title` 非空、≤120 字符，用于界面展示。
- 以 `/plugin:<pluginId>:prompt:<promptId>` 暴露。
- 用户从自动补全选择该模板时，输入框得到斜杠命令 `/plugin:<pluginId>:prompt:<promptId>`；**用户提交后**，宿主按既有 prompt template 规则展开 `text`（支持 `$ARGUMENTS` / `$@`、`$1`–`$9`、`${@:N}`），并作为**用户主动发送的消息**进入对话。
- 这是用户发起的模板展开，不是插件自动发送；没有用户提交就不会产生消息。`text` 是多行模板：保留原始换行与缩进，≤64 KiB UTF-8 字节；全空白或含 `\n`/`\r`/`\t` 之外的控制字符会被拒绝。

### 2.4 `panels[]`

未指定 `ui` 时，宿主按下面的 schema 渲染声明式表单。指定 `ui: "ui.html"` 时改为加载沙箱 iframe，布局与桥接见第 11 节。

| 字段 | 约束 |
| --- | --- |
| `id` | 唯一，id 规则同上。 |
| `title` | 非空，≤120 字符。 |
| `text` | 可选，≤64 KiB，纯文本说明。 |
| `fields` | 可选，≤32 项；每项 `{ id, label }`，`id` 唯一且符合 id 规则，`label` 非空、≤120 字符。 |
| `actions` | 可选，≤32 项（缺省为空）；每项 `{ command, label }`，`label` 非空、≤120 字符，`command` 必须引用本 manifest `commands[]` 中已声明的短 id。 |

用户点击 action 时，宿主把当前面板所有字段值作为字符串放入 `params.inputs`（键为 field id），并调用对应命令。所有字段值在 wire 上都是字符串，即使界面看起来像数字或布尔值。

### 2.5 权限与版本要求

以只读取已加载会话数量的服务为例：

```json
{
  "apiVersion": 1,
  "id": "example.stats",
  "name": "会话统计",
  "version": "1.0.0",
  "runtime": "service",
  "minHostVersion": "1.0.9",
  "minSdkVersion": "0.1.0",
  "permissions": ["sessions/loaded"],
  "commands": [{ "id": "stats", "title": "查看会话数量" }]
}
```

**新插件建议从 `permissions: []` 开始，按需添加。** 省略 `permissions` 表示 v1 兼容模式，保留原有调用能力——**但 `instructions/*` 是例外，桌面宿主强制要求显式声明，省略时仍默认拒绝**（见 `src-tauri/src/plugins/manifest.rs` 的 `allows`）。本地 `dev` 与 `createPluginTest` 的 `local-host.js` 目前未实现这一例外，因此调试时建议始终显式声明 `permissions`。空数组则不允许下表中的任何操作。`null`、重复项、未知名称、错误的运行时或面板类型都不通过校验。名称严格匹配协议方法，不使用通配符。

| 适用范围 | 权限 | 用途 |
| --- | --- | --- |
| 服务 | `sessions/loaded`、`session/info` | 列出已加载会话、读取会话信息 |
| 服务 | `session/messages`、`session/entries` | 读取会话消息或历史条目 |
| 服务 | `session/plugin-log`、`session/plugin-append` | 读取或追加本插件的会话数据 |
| 服务 | `session/enqueue` | 向运行中的会话加入消息 |
| 服务 | `llm/complete` | 调用会话模型，可能产生费用 |
| 服务 | `settings/get`、`settings/set` | 读取或保存插件私有设置、声明式配置 |
| 服务 | `workspace/read-text` | 通过宿主读取工作区文本 |
| 服务 | `instructions/get-overview` | 扫描当前生效的 AGENTS.md 指令链与全局文件槽位 |
| 服务 | `instructions/save-global-file`、`instructions/delete-global-file` | 写入或删除全局 AGENTS.md / AGENTS.override.md |
| 服务 | `ui/publish` | 向面板发布状态 |
| 服务 | `event/notify` | 接收运行、回合和消息事件 |
| `ui.html` 面板 | `session.sendPrompt` | 直接向当前会话发送提示 |
| `ui.html` 面板 | `shell.setMainView`、`shell.openSettings`、`shell.toast` | 切换主视图、打开设置、显示通知 |

服务反向调用缺少权限时，宿主返回 `-32003`，SDK 抛出 `HostCallError`。本地 `dev` 在查找 `mock` 前也会检查权限。未获事件权限的服务不会因事件启动或收到通知。面板父窗口在执行受控操作之前检查权限，拒绝时面板 RPC 的 Promise 会失败。握手、`host.getInit`、`plugin.call`、布局调整及错误报告不需要额外权限。命令、模型工具、提示、钩子仍按各自的清单声明提供。

版本下限采用 `X.Y.Z`，每段为 1–9 位十进制数字，除 `0` 外不带前导零，不接受范围、预发布或构建后缀。三段逐一按数字比较，等于下限即可。新宿主在读取清单时检查 `minHostVersion`；`minSdkVersion` 由开发期 SDK 工具检查，桌面端只校验格式，不会安装或探测 SDK。旧版宿主会忽略不认识的字段，**不能依赖新字段约束未实现本协议的旧版本**。

### 2.6 声明式配置 `configuration[]`

需要几个普通设置项时，不必开发 `ui.html`。在 `plugin.json` 中加入以下字段，启用后进入「设置 → 插件管理」，打开该插件的详情页即可编辑。表单和已有的 `placement: "settings"` 自定义面板可以同时使用。

```json
{
  "configuration": [
    { "key": "prefix", "type": "string", "title": "标题前缀", "default": "报告", "maxLength": 24 },
    { "key": "count", "type": "number", "title": "显示条数", "default": 5, "min": 1, "max": 50, "renamedFrom": "limit" },
    { "key": "showTime", "type": "boolean", "title": "显示时间", "default": true },
    { "key": "mode", "type": "enum", "title": "显示模式", "options": ["精简", "完整"], "default": "精简" }
  ]
}
```

`key`、`type`、`title` 和 `default` 必填；可选 `description`、`renamedFrom`。`key` 和 `renamedFrom` 使用 `^[a-z][a-zA-Z0-9_-]{0,63}$`，禁止 `constructor` 和 `prototype`，新旧键之间也不能重复。标题最多 120 个字符，说明最多 512 个字符；二者与枚举选项都须非空、单行、不含控制字符或首尾空白。不要添加未定义或与字段类型无关的属性。

| 类型 | 默认值和输入约束 |
| --- | --- |
| `string` | 单行字符串，不含控制字符。`minLength` / `maxLength` 是 0–256 的整数，默认 0 / 256，按 Unicode 码点计算。 |
| `number` | 有限数字，可含小数。可指定 `min` / `max`，包含端点。 |
| `boolean` | `true` 或 `false`，不能用字符串、0 或 1 代替。 |
| `enum` | 必须提供 `options`（1–32 个互不相同的字符串，每项 ≤120 字符）。值必须等于其中一项。 |

**读取与写入**：一次性命令和服务命令都可以直接使用 `ctx.config.count`，它是本次调用的只读快照，不修改 `inputs`。一次性命令不需要额外权限。服务声明配置且显式列出权限时，必须包含 `settings/get`；只有插件主动写入时才需要 `settings/set`。用户在设置页修改配置不需要赋予插件写权限。

```js
// 服务处理器中，三种操作均返回完整的配置对象。
const config = await host.config.get();
await host.config.update({ count: 10 }); // 合并补丁；未知键或非法值会拒绝整个补丁
await host.config.reset();               // 恢复所有声明项的默认值
```

**变更通知**：如需跟踪变化，再声明 `event/notify`。只有有效值发生变化才通知本插件正在运行的服务，不会为此启动插件，也不会广播给其他服务。订阅前的配置可在 `activate` 中读取。

```js
await runService({
  onEvent({ event, payload, log }) {
    if (event === "config/changed") log("显示条数已改为", payload.config.count);
  }
});
```

**升级与持久化**：宿主按插件 id 把非默认值保存在 `<agent_dir>/plugins/.config/<id>.json`，与 `host.settings` 使用的 `.data/<id>.json` 分开。新增键使用新默认值，现有合法值继续生效。改名时在新字段上写 `renamedFrom`，仅当新键不存在时才读取旧键；原值不符合新约束时回退到默认值。读取不重写旧文件，下一次成功保存才清理旧键及已移除的项。恢复默认值不会清除插件私有设置。配置是本地明文数据，不用于保存密钥。

---

## 3. 一次性命令运行时契约（`runtime: "command"`）

### 3.1 一次调用一个子进程

每次用户触发插件命令时，宿主都会：

1. 启动一个新的 Node 子进程，工作目录 `cwd` 为插件目录（已安装插件为副本目录，开发链接为用户选定的构建目录；两者的 `bundle.mjs` 都在该目录）。
2. 向 stdin 写入**恰好一行** JSON-RPC 2.0 请求，然后关闭 stdin。
3. 读取 stdout 上**恰好一行** JSON 响应；stderr 被持续读取以防阻塞，但默认不进入 IPC。
4. 进程结束。没有长连接、事件推送或流式结果。

宿主限制：单次调用总预算 **30 秒**（含 Node 探测、启动、写入 stdin、读取 stdout 与退出等待）；总并发 **4**，单插件并发 **2**。并发槽位最多等待 10 秒，等待超时则本次调用失败。超时、禁用或卸载时，宿主会**尽力**终止进程树：Unix 使用独立进程组终止，Windows 使用 `taskkill /T` 并为清理命令和直接终止后的进程等待分别设置 3 秒上限；已自行脱离进程组的后代不保证被回收。长时间工作必须在此范围内完成，且只能在结束时返回一次结果。

宿主对 stdout 的读取上限为 **1 MiB**，超过即失败并终止子进程。stderr 会被持续读取以防管道写满，但**默认丢弃**：只有设置环境变量 `PRAGENT_PLUGIN_DEBUG` 时，才把末尾约 4 KiB 写入 `<agent_dir>/logs/pragent-<日期>.log`；stderr 不会拼进 Tauri IPC 错误，也不会直接展示给用户。

子进程环境会先清空：不继承 `NODE_OPTIONS`、`NODE_PATH` 或用户环境变量；只提供 Node 所在目录与系统目录组成的 `PATH`、`TEMP`/`TMP`、`HOME`/`USERPROFILE`、`NO_COLOR` 等最小项。不要依赖用户安装的外部命令或 shell，需要外部能力时请用 Node 内置模块或把依赖打进 bundle。

### 3.2 请求（stdin）

```json
{"jsonrpc":"2.0","id":1,"method":"command/run","params":{"command":"greet","args":"张三 --short","inputs":{"name":"张三"}}}
```

| 字段 | 说明 |
| --- | --- |
| `jsonrpc` | 固定 `"2.0"`。 |
| `id` | 固定数字 `1`；SDK 只接受 `id === 1`，响应固定回显 `id: 1`。 |
| `method` | 固定 `"command/run"`。 |
| `params.command` | manifest 中的**短命令 id**（如 `greet`），不带 `/plugin:` 前缀。 |
| `params.args` | 用户在命令名之后的**原始参数文本**，是单个字符串；宿主不拆分参数，也不做 shell 解析。空参数为 `""`。 |
| `params.inputs` | 字符串键值对象，来自面板字段或调用方；键和值都由宿主保证为字符串。 |
| `params.config` | 仅声明 `configuration` 时提供。当前有效配置，与其他参数一起计入请求行的 64 KiB 限制。 |

请求边界（宿主校验，SDK 再防御性校验）：

| 项目 | 上限 |
| --- | --- |
| 整行请求（含结尾换行） | 64 KiB |
| `params.command` | 64 字符 |
| `params.args` | 16 KiB（原始 UTF-8 文本） |
| `params.inputs` 项数 | 64 |
| `inputs` 键长 | 64 字符，不能为空，不能含冒号或控制字符 |
| `inputs` 单值 | 16 KiB |
| `inputs` 总量 | 64 KiB，仍受编码后整行 64 KiB 的限制 |

SDK 要求 stdin 只有一行非空请求。行尾可省略，也可使用 LF 或 CRLF。空 stdin、额外行（含空行）、非 UTF-8、非法 JSON、错误 `id`/`method`/字段类型都会被视为协议失败：**stdout 留空、退出码非 0、stderr 一行简短诊断**，不会伪造半合法 JSON-RPC 响应。

### 3.3 响应（stdout）

成功：

```json
{"jsonrpc":"2.0","id":1,"result":{"message":"完成","prompt":"请把这段文字作为草稿预览","data":{"ok":true}}}
```

失败：

```json
{"jsonrpc":"2.0","id":1,"error":{"code":-32603,"message":"插件执行失败"}}
```

| `result` 字段 | 类型 | 行为 |
| --- | --- | --- |
| `message` | string，可选 | 宿主在插件结果/面板区域展示，≤64 KiB。 |
| `prompt` | string，可选 | 由前端作为**预览/草稿追加到 composer（输入框）**，不会自动发送；必须由用户检查并显式发送，≤64 KiB。命令返回的 `prompt` 不是 manifest prompt 模板，不参与 `$ARGUMENTS` 展开。 |
| `data` | 任意可序列化 JSON，可选 | 传给前端调用方，工作台以纯文本提供预览。保持精简。 |

- `id` 固定为数字 `1`。响应须包含 `result` 或 `error` 之一。`error` 必须包含整数 `code` 和字符串 `message`。
- stdout 必须**恰好一行** JSON。行尾可省略，也可使用 LF 或 CRLF。日志、Banner、进度条和额外空行都会导致协议错误。
- 响应整体上限 **1 MiB**（含结尾换行）；超过时宿主直接失败，SDK 会在写出前把结果替换为 `error` 响应。
- `message` / `prompt` 各自上限 64 KiB；宿主会去除 ANSI/控制字符（保留换行与制表符）。
- 未知 `result` 字段不会传给宿主；只保留 `message`、`prompt`、`data`。
- 处理器返回 `undefined` 时按空结果 `{}` 处理。

宿主报错包含插件返回的 `error.message` 和 `error.code`。主入口导出只读 `RPC_ERROR_CODES`，完整分类见 [SDK 错误处理](../packages/extension-sdk/README.md#错误处理)。以下是一次性命令常见的三类响应：

| code | 场景 |
| --- | --- |
| `-32602` | 未知命令（没有匹配的命令处理器或兜底处理器）。 |
| `-32603` | 处理器抛出普通异常、返回值/字段非法、结果过大。 |
| `-32000` | 主动抛出 `new PluginError("可公开的提示")`，可用第二个参数指定整数错误码。 |

**退出码约定：**

- 正常结果或业务错误：stdout 写一行合法 JSON-RPC 响应，进程退出码 `0`。
- 协议/解析失败：stdout 为空，退出码 `1`，stderr 保留简短诊断。宿主看到无合法 stdout 响应会报告协议/响应错误；stderr 默认不会进入 IPC，需要时用 `PRAGENT_PLUGIN_DEBUG` 查看应用日志。

---

## 4. 使用 SDK

使用声明式配置、受控权限或单文件安装包时，目标桌面端应为 PRAgent 1.0.9 或更高版本。SDK 与桌面端独立编号。可在插件项目中执行 `npm install -D @pragent/extension-sdk@0.1.0`。如果 npm 源中还没有目标版本，或要验证本地源码，使用以下方式安装：

```bash
# 在 PRAgent 检出目录内
cd packages/extension-sdk
npm pack
# 生成 pragent-extension-sdk-0.1.0.tgz（版本号以 package.json 为准）

# 在外部插件项目中安装该本地 tarball
npm install --save-dev /path/to/pragent-extension-sdk-0.1.0.tgz
```

也可以使用 `pnpm add -D file:/path/to/pragent-extension-sdk-0.1.0.tgz`。SDK 是开发期依赖，必须被打进最终 `bundle.mjs`，不要指望宿主安装它。

### 4.1 最小入口（一次性命令）

```js
import { runExtension } from "@pragent/extension-sdk";

await runExtension({
  commands: {
    async greet({ args, inputs, log }) {
      log("greet invoked", args); // 只写 stderr
      if (!inputs.name) {
        throw new Error("缺少 name"); // 对宿主只显示通用错误
      }
      return {
        message: `你好，${inputs.name}`,
        prompt: `请继续补充关于「${inputs.name}」的细节。`,
        data: { args, name: inputs.name }
      };
    }
  }
});
```

### 4.2 处理器形式

`runExtension` 接受三种形式：

```js
// 1) 单函数：所有命令都进入它
await runExtension(async (context) => ({ message: "ok" }));

// 2) 按命令短 id 分派
await runExtension({
  commands: {
    greet: async (context) => ({ message: "ok" }),
    inspect: async (context) => ({ data: { ok: true } })
  },
  fallback: async (context) => ({ message: "未知命令" }) // 可选
});

// 3) 单一 run 函数
await runExtension({
  run: async (context) => ({ message: "ok" })
});
```

`commands` 采用短命令 id 匹配。SDK 额外容忍 `/plugin:<id>:<commandId>` 形式（会去掉前缀后再匹配），但宿主当前发送的是短 id；文档和测试以短 id 为准。

### 4.3 `context`

| 字段 | 说明 |
| --- | --- |
| `command` | 宿主传入的原始命令值，当前为短 id。 |
| `commandId` | 去掉 `/plugin:<pluginId>:` 前缀后的短 id。 |
| `args` | 命令名之后的原始参数文本（字符串），宿主不做拆分。 |
| `inputs` | 只读字符串对象，来自面板字段/调用方。 |
| `config` | 只读配置快照，值为字符串、数字或布尔值，未声明配置时为空对象。 |
| `log(...)` / `warn(...)` / `error(...)` | 写入 **stderr** 的日志辅助函数，已加 `[pragent-extension-sdk]` 前缀。 |

`process.cwd()` 是已安装插件目录。`process.env` 是最小白名单；不要依赖未声明的环境变量。Node 内置能力（`node:fs`、`node:path`、`node:child_process`、网络等）可用，但受当前用户 OS 权限约束，且没有沙箱。

### 4.4 结果与错误

- 返回值必须是对象或 `undefined`；未知字段被忽略。
- `message` 和 `prompt` 必须是字符串。`data` 需由标准 JSON 类型组成，包括普通对象和数组。SDK 拒绝 `Date` 等类实例、循环引用、过深嵌套和非法 JSON 值。结果中所有字符串及 `data` 的对象键都必须包含合法的 Unicode 文本。
- 插件执行失败的异常消息和堆栈不会返回普通安装插件的 IPC 错误。已启用的开发链接会在插件工作台展示最多 4 KiB 的错误摘要与 stderr 尾段。不要在日志中打印 token、密钥或用户隐私。
- 返回非法结果时，SDK 用 `error` 响应替代；不会部分发送 `message`/`prompt`/`data`。

### 4.5 命令编排

命令处理器内可以执行任意开发者 JS 编排：读取文件、解析参数、调用 Node 内置模块、组合多个步骤，最后只返回一次结果。适合把复杂操作封装为一个命令；不适合实现常驻服务、交互式多轮协议或需要流式推送的 UI。

`args` 是原始文本，是否按空格/引号拆分由插件自行决定；需要可靠结构化输入时，优先使用面板 `fields` 对应的 `inputs`。

---

## 5. 构建 `bundle.mjs`

宿主只读取固定文件名 `bundle.mjs`，不会安装依赖。标准模板直接使用 `npx pragent-plugin build`（见 5.1）；已有项目也可以自行用 esbuild 生成单文件 ESM bundle：

```bash
npx esbuild src/index.js \
  --bundle \
  --platform=node \
  --format=esm \
  --target=node20 \
  --outfile=dist/bundle.mjs
```

- `--platform=node` 保留 Node 内置模块为外部依赖（如 `node:fs`），这是允许的；第三方依赖会被内联。
- 输出必须是 ESM `.mjs`，Node.js `>=20`。
- `plugin.json` 与 `dist/bundle.mjs` 一起放入分发目录，并将 `bundle.mjs` 重命名/输出为固定文件名。
- 不需要、也不应该附带 `node_modules`。
- 一次性命令每次重新执行入口；服务插件的入口只在进程启动时执行，关闭时需释放定时器和句柄。

TypeScript 项目可直接使用包内 `.d.ts` 类型（`ExtensionContext`、`ExtensionResult`、`ServiceHandlers`、`PluginManifest` 等）。

### 5.1 模板、构建与预检

先按 [SDK 快速开始](../packages/extension-sdk/README.md#从零跑通示例) 在外部项目安装 SDK 和开发依赖 `esbuild`；TypeScript 项目还需安装 `typescript`。例如：

```bash
npx pragent-plugin init session-status --template panel --ts
cd session-status
npm run doctor
npm run typecheck
npm run build
npx pragent-plugin check dist --host-version 1.0.9
npm test
```

`--template` 可选 `command`（一次性命令 `count`）、`service`（常驻服务命令 `info`）、`tool`（Agent 工具 `text_stats`）、`panel`（会话概览 `stats`）。默认生成 JavaScript，附加 `--ts` 生成 TypeScript，单独传 `--ts` 时默认使用 `panel`。`init` 不下载依赖，不覆盖已有目录。不带选项的 `init <目录>` 保留原有平铺示例和 `node build.mjs`。

```text
session-status/
  plugin.json            # 清单，分发前修改 id、name 和版本
  plugin.schema.json     # 本地编辑器提示
  package.json           # 开发依赖、构建和测试脚本
  tsconfig.json          # 仅 TypeScript 项目
  src/index.ts           # JavaScript 项目为 index.mjs
  src/panel.ts           # 仅富面板，扩展名与入口一致
  src/ui.html            # 仅富面板，恰好一个 <!-- pragent:script --> 插槽
  test/plugin.test.mjs   # 在真实构建产物上运行
  dist/                  # 运行 build 后生成，安装、开发链接、分发均用此目录
```

`pragent-plugin --version` 只打印正在执行的 SDK 包版本，不是桌面端或插件版本。`doctor` 会列出项目中实际解析到的 SDK、esbuild 和 TypeScript（如适用）的版本。若全局 CLI 和项目依赖版本不同，请统一使用项目本地 CLI。

`pragent-plugin doctor [项目目录]` 检查 Node.js、项目可解析的 SDK 与 esbuild、入口文件、清单及面板插槽，TypeScript 项目还检查编译器和 `tsconfig.json` 是否存在。已有 `dist` 时一起预检；尚未构建时给出提示。诊断不加载插件或项目脚本，也不代替类型检查。

`pragent-plugin build [项目目录]` 使用项目安装的 esbuild。Node 入口只选 `src/index.mjs`、`src/index.js`、`src/index.ts` 之一；富面板脚本以浏览器为目标单独打包并内联到 HTML。分发清单不保留 `$schema`。源码编译或暂存产物预检失败时不替换原有产物。esbuild 仅转译 TypeScript，使用 `npm run typecheck` 单独检查类型。

`pragent-plugin build --watch`（或 `npm run watch`）先构建一次，再监听 `src/`、`plugin.json`、`package.json`、`tsconfig.json`。可在另一终端用 `pragent-plugin dev dist` 或将 `dist` 连接为开发目录；修改源码并保存后，下次调用使用新构建。构建出错后仍继续监听，按 Ctrl+C 结束。

`check` 默认检查当前目录；失败时按 `plugin.json#panels[0].actions[0].command` 等路径报告问题并设置非零退出码，适合构建后检查。它不运行插件、不分析 bundle 依赖，也不能代替宿主安装验证。

`@pragent/extension-sdk/manifest` 的 `validateManifest(value)` 检查已解析的清单，允许仓库内置插件 id；`await checkPluginDirectory(dir)` 还会检查固定文件、清单编码及大小、外部安装保留 id。二者均返回 `{ path, message }[]`，空数组表示通过。需要同时获取清单时用 `await inspectPluginDirectory(dir)`，仅预检通过时才在 `issues` 之外返回原始 `manifest` 和基于文件元数据的 `revision`；后者供开发工具判断是否重载，不是安装摘要。

`doctor`、`build`、`check`、`pack` 和 `dev` 可用 `--host-version X.Y.Z` 指定目标桌面端版本。省略时只检查 `minHostVersion` 格式，不能据此判断目标宿主是否满足要求。`validateManifest`、`checkPluginDirectory` 和 `inspectPluginDirectory` 均可传第二个参数 `{ hostVersion: "1.0.9" }`。例如发布前用 `npx pragent-plugin check dist --host-version 1.0.8` 核对某个旧版宿主。若插件要求 `1.0.9`，命令会非零退出。

### 5.2 本地模拟宿主

`npx pragent-plugin dev dist --run "command stats"` 执行一条指令后退出。省略 `--run` 从终端或管道逐行读取；省略目录时使用当前目录。**`dev` 会启动真实的 `bundle.mjs`，只应用于可信插件。** 它不会安装、启用插件或访问桌面端数据。

| 指令 | 说明 |
| --- | --- |
| `command stats` | 按清单中的短 id 执行命令，id 后可带原始参数文本 |
| `mock sessions/loaded {"sessions":[]}` | 为反向调用指定固定的 JSON 返回值，直到再次设置或退出 |
| `ui stats` | 调用面板后端，可附 JSON 参数；不渲染 `ui.html` |
| `config get` | 查看生效的配置，含默认值 |
| `config set {"onlyRunning":true}` | 模拟用户修改会话概览示例的配置，不要求插件写权限 |
| `config reset` | 模拟用户恢复默认值，配置操作本身不启动插件 |
| `tool example_ping {}` | 调用已声明的工具 |
| `hook afterStep {"hasText":true}` | 调用已启用的钩子 |
| `event run/started {}` | 发送无 id 通知；`{"notified":true}` 仅表示已写入，不保证处理完成 |
| `reload` / `help` / `exit` | 手动重载、查看用法、退出 |

也可每行传一个 `{method, params}` 对象，例如 `{"method":"command/run","params":{"command":"greet","args":"","inputs":{"name":"小王"}}}`。调试器依次执行，负责协议编号。调用结果是单行 `{"result":...}` 或 `{"error":{"code":...,"message":...}}`；控制指令不产生结果。日志和宿主调用记录写 stderr。脚本中任一调用失败会设置非零退出码，但不阻止后续行执行。

服务请求默认 `sessionId: "dev"`，可用 JSON 参数覆盖。内置模拟包括 `sessions/loaded`（一个运行中的会话）、`session/info`、内存 `settings/get`、`settings/set` 和只输出到 stderr 的 `ui/publish`。对于已获允许的其他方法，如 `llm/complete`、`workspace/read-text`，需要先 `mock`，否则返回 `-32601`。插件自己的 Node 代码仍有当前用户的系统权限。

要验证取消处理，可为下面 11.3 节的服务声明 `wait` 命令，构建后运行 `npx pragent-plugin dev dist --run "command wait" --cancel-after 500`。如果 500 毫秒后请求仍在执行，调试器会发送 `$/cancelRequest`，返回 `-32800`，脚本退出码为 1。服务处理器可通过 `signal.reason` 分辨模拟取消（`cancelled`）和正常超时（`timeout`）。该选项不延长原有超时，也不适用于一次性命令。

修改代码后在另一终端构建。下一次调用前会重新预检固定文件，检测到变更则先关闭旧服务，再按需启动新进程，不重放上一次操作。`reload` 可强制重载。模拟设置和 `mock` 按当前插件 id 在内存保留，换 id 或退出时清空。重载或退出时调试器先关闭 stdin，给插件 1 秒清理；超时将强制终止并报错。

### 5.3 自动化测试（Test Kit）

`npx pragent-plugin test [项目目录]` 以项目目录为工作目录运行 `node --test`。默认当前目录；只查找项目根目录和 `test/`、`tests/` 的直接子文件 `*.test.mjs`、`*.test.cjs`、`*.test.js`。找不到文件或运行失败时返回非零退出码。命令不安装依赖、不自动构建。CI 可依次执行 `npm run typecheck`（仅 TypeScript）、`npx pragent-plugin build`、`npx pragent-plugin check dist --host-version 1.0.9`、`npx pragent-plugin test`，通过后再打包。

`init` 生成的 [plugin.test.mjs](../packages/extension-sdk/examples/session-status/plugin.test.mjs) 使用独立入口 [`@pragent/extension-sdk/testing`](../packages/extension-sdk/src/testing.d.ts)。例如，在会话概览项目中测试配置变化：

```js
import test from "node:test";
import assert from "node:assert/strict";
import { createPluginTest } from "@pragent/extension-sdk/testing";

test("面板读取与命令相同的配置", async (t) => {
  const plugin = await createPluginTest("dist", { sessionId: "a", hostVersion: "1.0.9" });
  t.after(plugin.close);
  plugin.mock("sessions/loaded", { sessions: [{ sessionId: "a", isRunning: false }] });
  assert.equal((await plugin.command("stats")).data.total, 1);
  plugin.config.update({ onlyRunning: true });
  const panel = plugin.panel("stats");
  panel.ready();
  assert.equal((await panel.call("stats")).total, 0);
  assert.ok(plugin.calls.some(call => call.method === "settings/get"));
});
```

`createPluginTest(dir = "dist", options)` 先静态检查目录，按需比对 `options.hostVersion`，首次请求才启动真实的 `bundle.mjs`。每个实例使用独立的内存宿主，默认会话为 `test`，可传 `sessionId`、初始配置补丁 `config`、私有设置 `settings`。只在测试文件导入该入口。**测试文件和插件代码都以当前用户权限运行，不是沙箱。**

| 调用 | 行为 |
| --- | --- |
| `await plugin.command("greet", { args: "你好", inputs: { name: "小王" } })` | 按清单短 id 调用，返回 `ExtensionResult`；自动注入当前配置 |
| `await plugin.tool("echo", { n: 1 }, { toolCallId: "t1" })` | 调用已声明的工具，返回 `ServiceToolResult` |
| `await plugin.hook("afterStep", { hasText: false })` | 仅允许清单启用的 `beforeTurn`、`requestContext`、`afterStep`，传入相应钩子参数 |
| `await plugin.event("run/started", {})` | 需要 `event/notify`；仅等待通知写入，不代表异步处理已完成 |
| `await plugin.ui("stats", {})` | 直接调用服务的 `ui/call`；业务错误以带 `code` 的 `PluginError` 拒绝 |
| `plugin.panel("stats", "a")` | 为已声明的富面板创建 SDK 通信桥。`ready()` 握手，`call()` 调用后端，`onState()` 接收匹配面板和会话的 `ui/publish`；不执行 `ui.html`，不模拟 DOM 或实际桌面操作 |
| `plugin.mock(method, result)` | 设置固定 JSON 返回值，省略 `result` 可撤销。权限检查优先，配置读写不受 mock 影响 |
| `plugin.config.get()` / `update(patch)` / `reset()` | 同步模拟用户操作，按清单校验并在有效值变化时通知有权限的运行中服务 |
| `plugin.calls` / `plugin.settings` / `plugin.stderr` | 读取反向调用及受控面板操作记录（含拒绝错误）、私有设置快照和插件日志尾段 |

同一实例按提交顺序串行调用（一次仅一个在途请求），不像桌面宿主那样并发调度（`perPluginConcurrency: 2`、`totalConcurrency: 4`）；因此并发竞态仍需在真实服务或桌面端另行验证。命令运行时每次创建进程，服务运行时复用进程；对服务请求可传 `cancelAfter`（毫秒）模拟取消，例如 `await assert.rejects(plugin.command("wait", { cancelAfter: 100 }), { code: -32800 })`。`await plugin.close()` 销毁面板桥并等待服务退出，可在关闭后检查停用日志。更改构建产物后需重新创建实例。

---

## 6. stdout 保留规则

stdout 是协议通道，只能由 `runExtension` 或 `runService` 写入 JSON-RPC 消息。以下做法会破坏调用：

```js
console.log("debug");           // ❌ 污染 stdout
process.stdout.write("...");    // ❌ 污染 stdout
```

请改用：

```js
await runExtension(async ({ log, warn, error }) => {
  log("debug");                 // ✅ stderr
  warn("注意");                 // ✅ stderr
  error("失败细节");             // ✅ stderr
  return { message: "对用户展示的结果" };
});
```

第三方库如果直接写 stdout，也会破坏协议；需要检查或在 bundle 中替换其输出目标。宿主把整条 stdout 作为响应校验，前缀日志会使调用失败。

---

## 7. 安全模型与信任

- **安装默认禁用**。用户必须显式启用插件。
- **启用 = 信任**：启用前核对权限列表及版本要求。启用是对整个插件的确认，不是逐项弹窗授权。声明只限制上表中的宿主接口；`bundle.mjs` 仍以当前用户身份执行，具备当前用户的文件、网络、进程权限，没有 OS 沙箱。
- 安装副本的权限声明包含在摘要中，不能直接修改。使用新版插件包升级或重新安装。开发链接信任的是持续变化的目录，重建时可以更改声明；只连接自己控制的目录。
- 宿主只复制 `plugin.json`、`bundle.mjs` 和按需提供的 `ui.html`，使用最小环境变量并把 cwd 设为插件目录；这些措施减少意外耦合，但**不是安全边界**。
- 插件可以读取其有权访问的文件、发起网络请求、启动子进程；恶意插件与用户自己的脚本等价。只启用可信来源，并在启用前审查代码或 bundle。
- 不要通过插件处理你不信任的第三方内容并赋予其高权限操作；需要隔离时请使用操作系统级沙箱/容器（PRAgent 本身不提供）。
- stderr 默认被丢弃；开启 `PRAGENT_PLUGIN_DEBUG` 时宿主会把末尾约 4 KiB 写入 `<agent_dir>/logs/pragent-<日期>.log`。不要在其中写入密钥、令牌、Cookie 或用户隐私。

---

## 8. 限制与不支持项

- 一次性命令没有事件或宿主反向调用。需要这些能力时请使用 `service`；服务插件也只能通过宿主已支持的方法和钩子交互。
- 富面板使用沙箱 iframe，不能直接访问 Tauri IPC 或加载外部脚本；页面中的内联脚本按静态哈希白名单放行，运行时插入的脚本与内联事件属性会被 CSP 拦截。
- 不支持宿主代装 npm 依赖；插件必须自包含。
- 命令结果中的 `prompt` 不自动发送：它只作为预览/草稿追加到 composer，由用户决定是否发送。manifest 的 `prompts[]` 不同：用户提交该斜杠命令时，模板会展开并作为用户消息发送。
- 只接受用户选择的本地插件包或目录，不提供插件市场、自动更新或远程下载。
- 命令结果只有一个最终响应；一次性命令超时会终止进程，服务请求超时则不等于服务已停止或副作用已撤销。

---

## 9. 一次性命令协议速查

请求：

```json
{"jsonrpc":"2.0","id":1,"method":"command/run","params":{"command":"greet","args":"原始 参数","inputs":{"name":"值"}}}
```

成功响应：

```json
{"jsonrpc":"2.0","id":1,"result":{"message":"可选","prompt":"可选","data":{"任意":"JSON"}}}
```

错误响应：

```json
{"jsonrpc":"2.0","id":1,"error":{"code":-32603,"message":"插件执行失败"}}
```

协议失败：stdout 空、stderr 一行 `[pragent-extension-sdk] ...`、退出码 `1`。

### 本地试跑

在插件分发目录中运行下列命令，把 `greet` 换成清单声明的命令。管道结束后 SDK 会处理请求并写出一行响应。

```bash
node -e 'console.log(JSON.stringify({jsonrpc:"2.0",id:1,method:"command/run",params:{command:"greet",args:"hello",inputs:{}}}))' | node bundle.mjs
```

### SDK 自测与打包

```bash
cd packages/extension-sdk
npm test            # 命令、服务、清单、CLI、面板桥
npm run pack:dry    # npm pack --dry-run，检查发布内容
```

测试夹具只存在于 `packages/extension-sdk/test/fixtures`，不属于可分发包，也不是业务插件模板。在仓库根目录执行 `pnpm test` 也会运行 SDK 测试（根 `package.json` 已显式加入该测试文件）。

---

## 10. 故障排查

| 现象 | 原因与处理 |
| --- | --- |
| 宿主报“无合法响应” | 可能用了 `console.log`/第三方库写 stdout。改用 `ctx.log`/`console.error`，确保 stdout 只有一行 JSON。需要看 stderr 时设置 `PRAGENT_PLUGIN_DEBUG` 并查看应用日志。 |
| 插件包内容摘要不匹配 | 用 `pragent-plugin check 文件.pragent-plugin` 复查；从可信来源重新获取完整文件，不要手动编辑包内容。 |
| 插件安装状态已变化 | 预览后启停状态或已安装版本发生了变化，请重新选择包并审查新版信息。 |
| 安装记录缺失或文件已变化 | 从可信来源重新检查插件。卸载旧副本并通过「设置 → 插件管理」重新安装，以建立新的安装摘要。 |
| 调用 30 秒后被杀 | 命令超时。缩小工作范围或拆分命令；不要启动常驻进程。 |
| 返回 `插件执行失败` | 处理器抛错且 SDK 已隐藏细节。在处理器内 `try/catch` 后用 `ctx.error` 输出安全诊断，或按上一节的管道示例向 `node bundle.mjs` 传入一行请求。 |
| `result.data` 报错 | 数据不是合法 JSON：去掉 `undefined`、函数、BigInt、循环引用或过深结构。 |
| 面板 action 无响应 | `actions[].command` 必须引用已声明的 `commands[].id`；同时确认插件已启用。 |
| 命令面板触发后参数为空 | 设计如此：命令面板不传参数，`args === ""` 且 `inputs === {}`。需要结构化输入时请提供面板或检查 `args` 的非空分支。 |
| `prompt` 没被发送 | 命令结果中的 `prompt` 设计如此：只作为预览/草稿追加到输入框，需用户显式发送。manifest 的 `prompts[]` 则在用户提交对应斜杠命令时正常作为用户消息发送。 |
| 找不到外部命令 | 子进程环境是最小白名单，不应依赖 `PATH`；使用 Node 内置 API 或绝对路径/自包含实现。 |

---

## 11. 服务插件、Agent 能力与富 UI（`runtime: "service"`）

一次性命令插件适合短小的用户触发操作。需要常驻状态、订阅运行事件、向模型注册工具或提供完整交互界面的扩展，应在 `plugin.json` 中声明 `"runtime": "service"`。服务插件仍由本地 `bundle.mjs`（外加可选 `ui.html`）组成，安装、摘要校验、默认禁用与开发链接规则与第 1 节一致。

### 11.1 清单扩展字段

```json
{
  "apiVersion": 1,
  "id": "example.advanced",
  "name": "Advanced",
  "version": "1.0.0",
  "runtime": "service",
  "permissions": ["session/info", "settings/get", "event/notify"],
  "commands": [{ "id": "ping", "title": "Ping" }],
  "tools": [
    {
      "name": "example_ping",
      "title": "Ping",
      "description": "Demo tool registered with the agent.",
      "parameters": { "type": "object", "properties": {}, "additionalProperties": false },
      "scope": "root",
      "mutating": false
    }
  ],
  "agent": {
    "systemPrompt": "Extra instructions for the root agent.",
    "workerSystemPrompt": "Extra instructions for delegated agents.",
    "beforeTurn": true,
    "requestContext": true,
    "afterStep": true
  },
  "panels": [
    { "id": "main", "title": "Main", "ui": "ui.html", "placement": "workbench" },
    { "id": "dock", "title": "Dock", "ui": "ui.html", "placement": "chat-dock" },
    { "id": "settings", "title": "Settings", "ui": "ui.html", "placement": "settings" }
  ]
}
```

- `runtime`：`command`（缺省，一次性调用）或 `service`。声明 `tools`、`agent` 时需要 `service`。
- `tools[]`：≤64 项，`name` 仅允许小写 ASCII、数字、`_`、`-`，不得与宿主保留工具冲突；`parameters` 是 JSON Schema 对象（≤64 KiB）；`scope` 为 `root`（缺省）、`subagent` 或 `all`。当前 `manifest.rs` 与 `manifest-core.js` 共同保留的工具名为：`read`、`write`、`edit`、`bash`、`grep`、`code_navigate`、`code_structure`、`code_refactor`、`code_advisor`、`code_graph`、`code_debug`、`team_coordination`、`find`、`ls`、`web_search`、`web_fetch`、`record_verification`、`context_search`、`ask_user`、`exit_plan_mode`、`get_goal`、`create_goal`、`update_goal`、`subagent`、`subagent_fork`、`list_subagent_models`、`list_agents`、`send_message`、`wait_agent`、`interrupt_agent`、`team_task_create`、`team_task_list`、`team_task_get`、`team_task_update`（注：`todo_write` 与 `cua_repl` / `computer_*` 目前尚未加入该校验集合，插件命名仍应主动避开）。
- `agent`：`systemPrompt` / `workerSystemPrompt` 追加到对应系统提示（各 ≤64 KiB）；`beforeTurn: true` 时每回合向插件请求动态提醒；`requestContext: true` 时每次模型请求前调用 `hook/requestContext`，可返回临时系统提示词段落与临时提醒；`afterStep: true` 时每个助手步骤结束后调用 `hook/afterStep`，可返回 `blockTools` 拦截该步骤待执行的整批工具调用。`requestContext` / `afterStep` 的“根智能体/子智能体是否生效”由插件依据 `isSubagent` 自行决定，宿主只做通用调度。
- `panels[].ui`：目前仅支持固定文件名 `ui.html`；面板不再只渲染表单 schema，而是加载沙箱 iframe。`placement`：`workbench`（缺省，插件工作台）、`tool-tab`（通过 `ui: "ui.html"` 声明的工具标签，由宿主动态加入标题栏标签栏和添加菜单，并以整页 iframe 渲染）、`chat-dock`（聊天底部 Dock）、`settings`（设置页，从「设置 → 插件管理」中该插件的卡片进入）。安装时宿主会复制 `ui.html` 并把它计入摘要；`ui.html` ≤2 MiB。

### 11.2 常驻进程与双向协议

宿主为每个已启用的服务插件按需启动一个常驻 Node 子进程（Node ≥20），通过**换行分隔的 JSON-RPC 2.0**双向通信。stdout 只用于协议，stderr 用于诊断；单行上限 16 MiB。停用、卸载、重载和正常退出时优先关闭 stdin，等待插件清理。

宿主 → 插件请求：

| method | params | 返回 |
| --- | --- | --- |
| `command/run` | `{command, args, inputs, config?, sessionId?}` | `{message?, prompt?, data?}` |
| `tool/call` | `{tool, sessionId, toolCallId, arguments}` | `{content?: [{type:"text",text}], text?, isError?, details?}` |
| `hook/beforeTurn` | `{sessionId, includePlanSnapshot}` | `{reminder?}` |
| `hook/requestContext` | `{sessionId, runId, isSubagent}` | `{systemPrompt?, reminder?}` |
| `hook/afterStep` | `{sessionId, runId, isSubagent, hasText, hasToolCalls, toolCalls, stopReason?}` | `blockTools` 可为 `true` 或 `{message?}`；省略或 `false` 时放行 |
| `ui/call` | `{sessionId, method, params}` | 任意可序列化 JSON |
| `event/notify`（通知，无 id） | `{event, sessionId?, payload}` | 无响应 |
| `$/cancelRequest`（控制通知，无 id） | `{id, reason}`，`id` 是原请求编号，`reason` 为 `cancelled` 或 `timeout` | 无响应，不要求 `event/notify` |

插件 → 宿主请求：

- `session/info`、`session/messages`、`session/entries`、`sessions/loaded`
- `session/plugin-log`、`session/plugin-append`（通用插件会话数据，随会话 JSONL 保存为 `plugin_data`）
- `session/enqueue`（向运行中会话入队 steer/followUp 文本）
- `llm/complete`（使用当前会话模型完成一次文本调用并记录 auxiliary usage）
- `ui/publish`（向指定面板发布状态并推送前端）
- `settings/get`、`settings/set`：默认读写插件私有 JSON 设置。声明式配置使用 `settings/get {scope:"config"}`、`settings/set {scope:"config",patch:{...}}` 或 `settings/set {scope:"config",reset:true}`，结果为 `{config:完整配置}`，SDK 的 `host.config` 自动解包。
- `workspace/read-text`（会话工作区边界内的只读文本读取）
- `instructions/get-overview`（按传入的 `cwd`、`maxBytes`、`fallbackFilenames`、`codexGlobalEnabled` 扫描指令链，并受项目信任约束）
- `instructions/save-global-file`、`instructions/delete-global-file`（写入或删除 PRAgent / Codex 全局 AGENTS.md 与 AGENTS.override.md）

### 11.3 SDK `runService`

```js
import { runService } from "@pragent/extension-sdk";

await runService({
  commands: {
    async ping({ args }) { return { message: `pong ${args}` }; }
  },
  tools: {
    async example_ping({ sessionId, host }) {
      if (!sessionId) return { isError: true, text: "请先打开会话" };
      const info = await host.session.info(sessionId);
      return { text: `cwd=${info.cwd}`, details: { ok: true } };
    }
  },
  hooks: {
    async beforeTurn({ sessionId, includePlanSnapshot }) {
      return { reminder: "Check the task tree before finishing." };
    },
    async requestContext({ sessionId, runId, isSubagent }) {
      if (isSubagent) return {};
      return { systemPrompt: "Follow the project workflow.", reminder: "" };
    },
    async afterStep({ hasText, hasToolCalls, toolCalls, isSubagent }) {
      if (!isSubagent && !hasText && hasToolCalls && toolCalls.every((call) => call.name !== "ask_user")) {
        return { blockTools: { message: "Narrate progress before calling tools." } };
      }
      return {};
    }
  },
  ui: {
    async call({ sessionId, method, params, host }) {
      if (method === "getState") return { sessionId: sessionId ?? "", view: {}, settings: {} };
      return {};
    }
  },
  events: {
    async onEvent({ event, sessionId, payload }) {
      // 宿主会在 run/turn/message 生命周期转发运行事件
    }
  }
});
```

`context.host` 提供 `session`、`sessions`、`llm`、`ui`、`settings`、`config`、`workspace`、`instructions` 命名空间。服务并发处理请求，双向请求编号独立，回复次序不固定。事件包括 `run/started`、`run/finished`、`turn/started`、`message/end`。

**服务生命周期**是 SDK 本地机制，无需在清单声明，也不会新增 RPC 方法。例如：

```js
let timer;
await runService({
  async activate({ host, signal, log }) {
    const { settings } = await host.settings.get();
    if (!signal.aborted && settings.debug) timer = setInterval(() => log("服务运行中"), 60_000);
  },
  deactivate() { clearInterval(timer); }
});
```

`activate` 每个进程只执行一次，可反向调用宿主。期间到达的请求和事件在激活成功后分派。stdin 关闭时，SDK 拒绝未完成的宿主调用，中止服务和正在处理的请求，不等待这些处理器完成。如果激活成功或省略了 `activate`，SDK 会等待 `deactivate` 清理本地资源；此时不能再调用 `host`。激活未完成或失败时不调用 `deactivate`，初始化过程需自行清理部分资源。激活或停用抛错时，SDK 记录简短诊断并设置非零退出码。桌面宿主与 PRAgent CLI 在正常关闭时给服务 **750 毫秒**退出，超时会尝试强制终止进程树。因此重要数据应在变更时保存。

**单次请求取消**：命令、工具、钩子和面板请求各有独立的 `ctx.signal`。宿主中止等待或超时时，会尽力发送 `$/cancelRequest`。SDK 跳过仍在等待激活的对应请求，或中止已开始处理该请求的信号；其他请求、事件及服务生命周期信号不受影响。把 `signal` 传给支持取消的 API，并在提交结果前检查它：

```js
import { setTimeout as delay } from "node:timers/promises";
import { runService } from "@pragent/extension-sdk";

await runService({
  commands: {
    async wait({ signal }) {
      await delay(2000, undefined, { signal });
      signal.throwIfAborted();
      return { message: "等待完成" };
    }
  }
});
```

这是协作式取消，不能抢占同步循环，也不会撤回已提交的写入或反向调用。旧版插件可以忽略该通知，宿主会丢弃迟到的响应。一次性命令仍使用独立进程的终止机制。

**恢复与运行诊断**：在「设置 → 插件管理」展开已启用插件的运行诊断。查看状态不会启动插件。可查看正在处理的请求数、最近一次调用耗时和最近错误类别；常驻服务还会显示退避时间、重启次数和最近重启时间。数据仅保留在本次启用期间的内存中，不包含参数、结果或 stderr。运行中表示进程已启动，不代表 `activate` 已完成。

- 启动失败、意外退出、协议损坏或管道故障时，仅此服务进入退避。等待时间依次为 1、2、4、8、16、30 秒，之后保持 30 秒。稳定运行 60 秒后，再次失败从 1 秒开始。
- 等待期内调用快速失败；到期后由下一次调用或已订阅事件重新拉起，不后台循环重启，**不重放失败操作**。普通处理器报错或单次请求超时不会重启整个进程。
- 手动重启和新的开发构建可跳过退避，仍需通过启用状态及文件校验。重启会打断当前服务的在途调用，丢失只存在于进程内的状态，不重置配置。

- **超时**：宿主等待每次钩子 5 秒，命令、工具、面板调用 30 秒。SDK 的反向调用默认等待 30 秒（后台 `llm.complete` 为 95 秒，宿主模型输出收集上限为 90 秒）；`runService(handlers, { hostCallTimeoutMs: 5000 })` 可统一覆盖反向调用等待时间，不会延长外层请求期限，也不会撤销已提交的写操作。
- **失败处理**：`HostCallError` 提供 `method` 和 `code`，后者是宿主 JSON-RPC 数值错误码或 SDK 的 `TIMEOUT`、`CLOSED`、`INVALID_RESPONSE`、`WRITE_FAILED`。超时后忽略迟到响应，连接关闭时拒绝尚未完成的反向调用。服务结果超出单行上限时，SDK 改回一条短错误响应。
- **升级提醒**：服务现在和一次性命令一样，不再直接转发普通异常的 `message`。允许用户看到的错误请显式 `throw new PluginError("请先选择会话")`（从 SDK 主入口导入），不要包装底层异常或令牌。

钩子语义：`hook/requestContext` 每次模型请求前调用，返回的 `systemPrompt` 追加到该次请求的系统提示，`reminder` 作为临时用户上下文注入且不写入会话记录；宿主会清除并限制返回文本长度。`hook/afterStep` 在每个助手步骤保存后调用（即使没有工具调用），返回非空 `blockTools` 时该步骤的全部待执行工具调用不会运行，而是各自收到一条包含 `message` 的错误工具结果；是否只对根智能体生效由插件自行判断。旧版全局设置中的 `progressRules` 会在首次启动时迁移到内置插件 `pragent.progress-rules` 的私有设置，随后以插件设置为准；旧的指令上限、回退文件名与 Codex 全局开关会迁移到 `pragent.instructions` 的私有设置，该插件默认停用。

### 11.4 插件 UI 桥接与沙箱

推荐使用独立的浏览器入口 `@pragent/extension-sdk/ui`，不需要在面板里直接管理请求编号、监听器和超时。示例中的 `getState` 对应上一节的 `ui.call`：

```js
import { createPanelBridge } from "@pragent/extension-sdk/ui";

const panel = createPanelBridge();
panel.onInit(({ resolvedTheme }) => { document.documentElement.style.colorScheme = resolvedTheme; });
panel.onState((state) => { /* 接收 host.ui.publish 推送 */ });
panel.ready();
const state = await panel.call("getState", {});
window.addEventListener("pagehide", () => panel.dispose());
```

先订阅再 `ready()`。`onInit` 和 `onState` 返回取消订阅函数；`dispose()` 移除监听并拒绝未完成的请求。桥只接受父窗口的消息，可用 `targetOrigin` 限制精确来源，`timeoutMs` 默认 60 秒。还有 `getInit()`、`resize(height)`、`reportError(message)`、`toast(text, level?)`、`setMainView(view)`、`openSettings(section?)` 和 `sendPrompt(text)`；最后一个会真正发送消息，只应在用户明确触发时调用。

`createPanelBridge(options, win?)` 默认使用当前窗口，测试可注入只有父窗口和消息监听的 `PanelWindow`。RPC 失败可用 `/ui` 导出的 `PanelCallError` 判断，`method` 是桥接方法，`code` 为 `TIMEOUT`、`CLOSED`、`WRITE_FAILED` 或 `RPC_ERROR`。宿主只通过面板通道返回错误文本，不能把 `RPC_ERROR` 当成明确的权限拒绝。

宿主通过自定义协议 `pragent-plugin` 加载已启用插件的 `ui.html`；iframe 带 `sandbox="allow-scripts allow-forms allow-downloads"`（禁止 same-origin），响应头 CSP 禁止外部网络与脚本资源。脚本策略不使用 `'unsafe-inline'`：宿主按 HTML 解析规则提取页面中静态 `<script>` 元素的内联内容（统一换行并忽略带 `src` 属性的标签），为每个内容生成 `'sha256-…'` 哈希写入 `script-src`；页面没有内联脚本时使用 `script-src 'none'`。构建产物因此应保持样式与脚本自包含，例如 `pragent-plugin build` 会把面板脚本内联进 `ui.html`。运行时动态插入的内联脚本、内联事件处理器（如 `onclick`）、`javascript:` 地址和 `eval` 均被禁止，交互请使用 `addEventListener` 与桥接 API；样式仍允许内联（`style-src 'unsafe-inline'`）以兼容自包含页面与动态样式属性，网络连接保持 `connect-src 'none'`。底层 `postMessage` 契约如下：

iframe → parent：

- `{type:"pragent:ready"}`：初始化后发送一次
- `{type:"pragent:resize", height}`：上报内容高度
- `{type:"pragent:rpc", id, method, params}`：请求宿主，parent 回 `{type:"pragent:rpc-result", id, result}` 或 `{type:"pragent:rpc-error", id, error}`
- `{type:"pragent:error", message}`：可选错误提示

parent → iframe：

- `{type:"pragent:init", pluginId, panelId, placement, sessionId, locale, theme, resolvedTheme, hasSession, isRunning, cwd, activeMainView, toolTabId}`
- `{type:"pragent:state", payload}`：插件后端 `ui.publish` 的状态推送

宿主 bridge RPC：`plugin.call`（转发到插件后端 `ui/call`）、`session.sendPrompt`、`shell.setMainView`（内置主视图或已启用的 `tool-tab` 插件标签 ID，如 `plugin:<plugin-id>:<panel-id>`）、`shell.openSettings`、`shell.toast`、`host.getInit`。插件 UI 不能直接访问 Tauri IPC，所有副作用经宿主父容器转发。

内置的过程纪律插件（`pragent.progress-rules`）与自定义指令插件（`pragent.instructions`）均使用服务运行时、`ui.html` 和本节全部能力实现。过程纪律插件通过 `requestContext` / `afterStep` 钩子提供提示词段落、临时提醒与硬闸，并通过 `settings/get`、`settings/set` 保存私有设置。自定义指令插件默认停用，启用后通过 `requestContext` 注入 AGENTS.md 指令链，并通过 `instructions/*` 宿主 RPC 管理全局指令文件。

## 12. SDK 维护与候选版验收

以下命令在已安装工作区开发依赖的仓库根目录运行。它们不会更改版本号、创建标签或发布 npm 包。

```bash
pnpm lint
pnpm test
npm test --prefix packages/extension-sdk
npm run api:check --prefix packages/extension-sdk
npm run release:check --prefix packages/extension-sdk
```

- **公开 API**：`api:check` 也在两套测试中执行。它比对 `test/public-api.json` 中的包入口、CLI 路径、Node 下限、四个模块的运行时导出、固定常量和去注释的类型签名。`pnpm lint` 另以严格 NodeNext 模式编译 `test/types.mts` 中的合法和非法用法。快照只能提示差异，不能证明运行行为兼容。
- **更新基线**：先检查差异和旧用法，按[变更规则](../packages/extension-sdk/MIGRATING.md#公开范围与变更规则)补回归用例、迁移步骤和变更日志。仅在决定接受变更后运行 `npm run api:update --prefix packages/extension-sdk`，人工核对 `packages/extension-sdk/test/public-api.json` 的差异并复跑检查。CI 不更新基线。
- **npm 包**：`release:check` 用 `npm pack --offline --ignore-scripts` 生成临时 `.tgz`，核对文件清单，在外部空目录离线安装并调用安装后的 CLI。它复用工作区的 TypeScript 和 Vite 所用的 esbuild，不链接源码 SDK，也不需要预热 npm 缓存。随后验证已安装的导出、声明、四类 JS/TS 模板和旧版平铺示例，涵盖构建、诊断、测试、打包、复检和面板调试。只在可信检出目录运行；结束时删除本次临时目录。
- **发布决策**：确认包名、许可证、文件范围和版本策略；在支持的 Node 版本上运行 SDK 测试，在目标桌面端复核旧插件、开发链接和升级行为。核对未发布变更与已知不兼容项。通过这些检查不代表已经发布 `1.0.0`。
