/** 清单校验与分发目录预检的公开入口；静态读取，不运行插件代码。 */
import { inspectManifest, loadPluginDirectory } from "./manifest-core.js";

export function validateManifest(value, options) {
  return inspectManifest(value, options).issues;
}

export async function checkPluginDirectory(dir, options) {
  return (await inspectPluginDirectory(dir, options)).issues;
}

/** 一次预检同时取得清单和文件变更标记，便于本地调试器在调用前判断是否重载。 */
export async function inspectPluginDirectory(dir, options) {
  return loadPluginDirectory(dir, options);
}
