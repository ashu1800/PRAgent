/** 清单校验或分发目录预检发现的一条问题。 */
export interface ManifestIssue {
  /** 字段路径（如 `commands[0].id`）或相对插件目录的路径（如 `plugin.json`、`plugin.json#id`、`bundle.mjs`）。 */
  path: string;
  /** 中文诊断信息。 */
  message: string;
}

/** 清单预检选项。 */
export interface ManifestCheckOptions {
  /** 明确的宿主版本（X.Y.Z）；仅在给出时比较 minHostVersion，未指定时只校验格式。 */
  hostVersion?: string;
}

/**
 * 校验已解析的 plugin.json 内容，规则对齐宿主 `manifest.rs` 的 apiVersion 1。
 * 未知顶层字段忽略；允许内置插件 id（供内置插件自测）。
 * 始终校验 minSdkVersion 与本 SDK 包版本；minHostVersion 未指定目标时只校验格式，给出 options.hostVersion 时才比较。
 * 成功返回空数组。
 */
export function validateManifest(value: unknown, options?: ManifestCheckOptions): ManifestIssue[];

/**
 * 静态检查插件分发目录：固定文件 `plugin.json`、`bundle.mjs`，以及面板声明
 * `ui` 时的 `ui.html`；同时检查普通文件/大小上限、目录与文件符号链接、清单
 * UTF-8 与 BOM、清单结构，并拒绝外部安装使用内置插件 id。绝不执行插件代码。
 *
 * 成功返回空数组。问题路径相对插件目录：空字符串表示目录本身，文件问题为
 * 文件名，清单字段问题为 `plugin.json#<字段路径>`。
 * minSdkVersion 始终按本包版本检查；minHostVersion 仅在 options.hostVersion 给出时比较。
 */
export function checkPluginDirectory(dir: string, options?: ManifestCheckOptions): Promise<ManifestIssue[]>;

/** 与 checkPluginDirectory 同一次静态检查；仅通过时附带原始清单和文件变更标记。 */
export function inspectPluginDirectory(dir: string, options?: ManifestCheckOptions): Promise<{
  issues: ManifestIssue[];
  manifest?: import("./index.js").PluginManifest;
  /** 来自文件元数据，仅用于本地重载，不是内容摘要或信任凭据。 */
  revision?: string;
}>;
