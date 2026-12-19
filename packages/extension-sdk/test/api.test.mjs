// 同一套检查在 SDK 源码和安装 .tgz 后的外部项目运行，只从公开包名解析入口。
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { it } from "node:test";
import ts from "typescript";
import { LIMITS, PLUGIN_API_VERSION, PluginError, RPC_ERROR_CODES } from "@pragent/extension-sdk";

const require = createRequire(import.meta.url);
const packageFile = require.resolve("@pragent/extension-sdk/package.json");
const pkg = require(packageFile);
const baseline = new URL("public-api.json", import.meta.url);

it("插件协议、公开错误码与零运行时依赖约定", () => {
  const schema = require("@pragent/extension-sdk/plugin.schema.json");
  assert.equal(schema.properties.apiVersion.const, PLUGIN_API_VERSION);
  assert.equal(PLUGIN_API_VERSION, 1);
  assert.ok(Object.isFrozen(LIMITS) && Object.isFrozen(RPC_ERROR_CODES));
  assert.equal(new PluginError("提示").code, RPC_ERROR_CODES.PLUGIN_ERROR);
  for (const key of ["dependencies", "optionalDependencies", "peerDependencies"]) {
    assert.deepEqual(Object.keys(pkg[key] ?? {}), [], key);
  }
});

it("公开包路径、运行时值和声明签名与兼容性基线一致", async () => {
  const { name, type, main, module, types, exports, bin, engines, sideEffects } = pkg;
  const api = { name, type, main, module, types, exports, bin, engines, sideEffects, entries: {} };
  const files = Object.entries(exports).filter(([, entry]) => entry.types)
    .map(([key, entry]) => [key, path.resolve(path.dirname(packageFile), entry.types)]);
  const program = ts.createProgram(files.map(([, file]) => file), { noLib: true, types: [] });
  const checker = program.getTypeChecker();
  const printer = ts.createPrinter({ removeComments: true, newLine: ts.NewLineKind.LineFeed });
  for (const [key, file] of files) {
    const specifier = name + key.slice(1);
    const entry = await import(specifier);
    const source = program.getSourceFile(file);
    const values = checker.getExportsOfModule(checker.getSymbolAtLocation(source))
      .filter(symbol => symbol.flags & ts.SymbolFlags.Value).map(symbol => symbol.name).sort();
    assert.deepEqual(Object.keys(entry).sort(), values, `${specifier} 的运行时与声明导出不一致`);
    // 每条声明一行，保留类型别名、泛型、重载和引用的内部类型，忽略注释和换行。
    const declarations = source.statements.map(node =>
      printer.printNode(ts.EmitHint.Unspecified, node, source).replace(/\n */g, " "));
    const runtime = Object.fromEntries(values.map(key => [key, typeof entry[key] === "function" ? "function" : entry[key]]));
    api.entries[key] = { runtime, declarations };
  }
  if (process.argv.includes("--update")) {
    await writeFile(baseline, JSON.stringify(api, null, 2) + "\n");
  } else {
    assert.deepEqual(api, JSON.parse(await readFile(baseline, "utf8")));
  }
});
