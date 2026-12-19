/** 生成标准插件项目骨架；只写本地模板文件，不安装依赖也不执行脚本。 */
import { copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { SDK_VERSION } from "./version.js";

const EXAMPLES = new URL("../examples/", import.meta.url);
const TEMPLATES = new URL("templates/", EXAMPLES);
const TSCONFIG = {
  compilerOptions: {
    target: "ES2022",
    module: "ESNext",
    moduleResolution: "Bundler",
    lib: ["ES2022", "DOM"],
    types: [],
    strict: true,
    noEmit: true,
    skipLibCheck: true
  },
  include: ["src"]
};

function packageManifest(manifest, typescript) {
  return {
    name: manifest.id,
    version: manifest.version,
    private: true,
    type: "module",
    scripts: {
      build: "pragent-plugin build",
      watch: "pragent-plugin build --watch",
      test: "pragent-plugin test",
      doctor: "pragent-plugin doctor",
      ...(typescript ? { typecheck: "tsc --noEmit" } : {})
    },
    devDependencies: {
      "@pragent/extension-sdk": `^${SDK_VERSION}`,
      esbuild: "^0.25.12",
      ...(typescript ? { typescript: "^5.9.3" } : {})
    }
  };
}

async function writeJson(file, value) {
  await writeFile(file, `${JSON.stringify(value, null, 2)}\n`);
}

/** 在全新目录中生成 command / service / tool / panel 模板（JavaScript 或 TypeScript）。 */
export async function scaffold(dir, template, typescript) {
  // 先占住根目录：目录已存在时 mkdir 抛出 EEXIST，由调用方拒绝覆盖。
  await mkdir(dir);
  const panel = template === "panel";
  const resources = new URL(`${template}/`, TEMPLATES);
  // 面板模板复用 session-status 示例的清单、测试、页面与 JavaScript 源码，避免两份实现漂移。
  const manifestUrl = panel ? new URL("session-status/plugin.json", EXAMPLES) : new URL("plugin.json", resources);
  const manifest = JSON.parse(await readFile(manifestUrl, "utf8"));
  const ext = typescript ? "ts" : "mjs";
  const sourceDir = panel && !typescript ? new URL("session-status/", EXAMPLES) : resources;

  await mkdir(path.join(dir, "src"));
  await mkdir(path.join(dir, "test"));
  await writeJson(path.join(dir, "plugin.json"), { $schema: "./plugin.schema.json", ...manifest });
  await writeJson(path.join(dir, "package.json"), packageManifest(manifest, typescript));
  await copyFile(new URL("../plugin.schema.json", import.meta.url), path.join(dir, "plugin.schema.json"));

  // service 的源码不含类型注解，TypeScript 项目直接复用同一份 index.mjs。
  const indexName = template === "service" || !typescript ? "index.mjs" : "index.ts";
  await copyFile(new URL(indexName, sourceDir), path.join(dir, `src/index.${ext}`));
  if (panel) {
    await copyFile(new URL(typescript ? "panel.ts" : "panel.mjs", sourceDir), path.join(dir, `src/panel.${ext}`));
    // 页面只保留一个 <!-- pragent:script --> 空槽，由构建命令把面板脚本内联进去。
    await copyFile(new URL("session-status/ui.html", EXAMPLES), path.join(dir, "src/ui.html"));
  }
  const testDir = panel ? new URL("session-status/", EXAMPLES) : resources;
  await copyFile(new URL("plugin.test.mjs", testDir), path.join(dir, "test/plugin.test.mjs"));

  if (typescript) await writeJson(path.join(dir, "tsconfig.json"), TSCONFIG);
}
