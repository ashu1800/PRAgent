# SDK 变更日志

## 0.1.0（插件协议 v1）

### 插件运行时

- **一次性命令与常驻服务**：统一命令输入和结果校验，提供冻结的输入与配置快照。常驻服务支持激活、停用、工具、钩子、事件、面板调用和按请求取消。
- **错误处理**：普通异常不再把底层消息透传给宿主。需要公开的业务提示使用 `PluginError`；新增只读 `RPC_ERROR_CODES`，保留协议数值和自定义整数错误码。反向调用失败可读取 `HostCallError.method` 和 `code`。
- **面板**：`/ui` 的 RPC 失败现在是 `PanelCallError`，保留原消息，提供桥接方法与分类码。发送失败的原异常改从 `cause` 获取。窗口注入、一次性 `command` 和服务 `run` 的声明与现有行为对齐。

### 清单与交付

- **预检与配置**：提供离线 Schema、`/manifest` 静态预检、宿主及 SDK 最低版本检查、显式权限和声明式设置。省略权限的旧插件保留 v1 行为。
- **分发**：`pack` 仅收集固定文件，`check` 支持目录与 `.pragent-plugin`。包与原地升级要求稳定版本号，旧目录仍可运行。内容摘要不验证作者身份。
- **指令宿主接口**：服务可通过 `host.instructions.overview` 读取 AGENTS.md 指令链，并通过 `saveGlobalFile` / `deleteGlobalFile` 维护全局 AGENTS.md 与 AGENTS.override.md；对应权限为 `instructions/get-overview`、`instructions/save-global-file`、`instructions/delete-global-file`。

### 开发工具

- **项目**：新增命令、服务、工具、富面板的 JS/TS 模板，支持 `doctor`、`build --watch`、`--version`。无选项 `init` 仍生成带 `build.mjs` 的平铺示例。
- **测试**：`dev` 与 `/testing` 可模拟宿主、权限检查、配置和取消。修复在上层 `node --test` 中调用 `pragent-plugin test` 时可能跳过全部测试并误报成功的问题。
- **发布检查**：对照公开 API 基线检查四个模块的运行时值与类型声明，从真实 npm 包离线安装并验收模板。

升级步骤与破坏性变更规则见[迁移指南](./MIGRATING.md)。
