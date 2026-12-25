# SDK 兼容性与迁移指南

## 分清四个版本

| 版本 | 谁检查 | 升级时怎么处理 |
| --- | --- | --- |
| SDK 包版本（`pragent-plugin --version`） | 开发工具按执行预检的 SDK 包版本比较 `minSdkVersion` | SDK 已打进插件产物；换包后要重新构建。宿主只检查此字段格式，不安装 SDK。 |
| PRAgent 桌面版本 | 宿主加载时比较 `minHostVersion`；开发期传 `--host-version` 或 `{ hostVersion }` 才比对 | 使用新宿主能力时填写实际验证过的最低版本。旧宿主可能忽略不认识的字段。 |
| 清单 `apiVersion` | 宿主、SDK 预检和 Schema | 当前只能写数字 `1`。SDK 升级或插件升版都不必修改它。 |
| 插件 `version` | 目录安装接受非空旧版文本；分发包和原地升级要求稳定版本 | 保持 `id`，按自己的发布节奏递增；原地升级要求新旧版本都可比较且新版更高。 |

两个最低版本均可省略。稳定版本为 `X.Y.Z`，每段 1–9 位十进制数字，除 `0` 外不带前导零。逐段按数值比较，等于下限通过；不接受范围、预发布或构建后缀。`.pragent-plugin` 的容器格式 v1 与上述版本独立，不在清单里填写。

## 迁移已有插件

1. **保留原项目布局**。旧版 `index.mjs`、`build.mjs`、目录安装和开发链接仍可用。不在已有目录运行 `init`。想改用模板时先生成到新目录，再迁入业务代码和清单，保留插件 `id`、命令名和配置键。
2. **升级开发依赖**。安装目标版本的 SDK（npm 包或本地 `.tgz`），用项目本地的 `npx pragent-plugin --version` 核对版本。Node 使用主入口，浏览器只用 `/ui`，测试只用 `/testing`。不要深层导入 `src/*`。TypeScript 和 esbuild 是开发依赖，用户无需安装它们。
3. **核对权限和配置**。清点服务、事件和面板的受控调用后一次性写全 `permissions`。省略表示 v1 兼容（桌面宿主中 `instructions/*` 例外，必须显式声明；本地 `dev` / `createPluginTest` 尚未同步该例外），`[]` 表示不授权。服务读取声明式配置需要 `settings/get`，写入另需 `settings/set`。配置键改名用 `renamedFrom`；`host.settings` 中的私有数据不会自动转成声明式配置。
4. **改用结构化错误**。普通异常不会原样展示。业务提示使用 `PluginError`；反向调用检查 `HostCallError`。面板 RPC 不再依赖 `error.name === "Error"` 或匹配消息，改用 `PanelCallError.code`。原生 `postMessage` 异常在 `cause` 中。错误码与处理建议见 [README](./README.md#错误处理)。
5. **对最低目标版本验证**。下面以 `1.0.9`（引入声明式配置、受控权限与单文件包的最低宿主版本；当前仓库桌面端为 `1.1.1`）为例。先在可信项目中构建；旧布局仍可用 `node build.mjs`。只有提供了测试文件才运行 `test`。再在目标桌面端用开发链接验证真实权限、面板和停用行为。

```bash
npx pragent-plugin doctor --host-version 1.0.9
npx pragent-plugin build --host-version 1.0.9
npx pragent-plugin check dist --host-version 1.0.9
npx pragent-plugin test
npx pragent-plugin pack dist --out update.pragent-plugin --host-version 1.0.9
npx pragent-plugin check update.pragent-plugin --host-version 1.0.9
```

`doctor` 和 `build` 适用于标准项目与原平铺示例；自定义构建流程可直接从产物检查开始。旧版非标准版本号不能直接原地升级，先备份数据，再按目标宿主支持的安装流程切换。开发链接由开发者更新构建目录，不用插件包覆盖。

## 公开范围与变更规则

- 公开契约包括 `package.json` 的 `exports` 和 `bin`、四个模块的声明与运行时值、Schema、已文档化的 CLI 参数和退出语义。内部文件、日志、自然语言提示与属性顺序不作为程序判断依据。
- `0.x` 尚未稳定，建议锁定 SDK 和工具链版本。计划从 `1.0.0` 开始按语义版本管理：兼容修复升补丁，兼容扩展升次版本，破坏性变更升主版本。SDK 主版本与宿主版本、协议版本不绑定。
- 删除或改名、收窄可接受的类型、增加必填项、改变错误码含义、收紧运行环境下限或破坏旧插件的协议行为，都按破坏性变更处理。优先在兼容版本提供替代方案并用 `@deprecated` 标注，保留到下一主版本；协议变化另行说明新旧宿主支持范围。
- 每次公开变更都要补用例和[变更日志](./CHANGELOG.md)，列出影响入口、旧行为、新行为及迁移步骤。兼容性基线也会标记新增接口；先评审差异，再更新基线，不能用覆盖快照代替兼容性判断。
