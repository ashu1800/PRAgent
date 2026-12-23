import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  LIMITS,
  PLUGIN_BUNDLE_FILE,
  PLUGIN_MANIFEST_FILE,
  PLUGIN_UI_FILE
} from "../src/index.js";
import { checkPluginDirectory, inspectPluginDirectory, validateManifest } from "../src/manifest.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const cliPath = path.join(here, "..", "src", "cli.js");
const { version: sdkVersion } = JSON.parse(await fs.readFile(new URL("../package.json", import.meta.url), "utf8"));
const nextSdkVersion = `${Number(sdkVersion.split(".")[0]) + 1}.0.0`;

function validManifest(overrides = {}) {
  return {
    apiVersion: 1,
    id: "acme.tools",
    name: "Acme Tools",
    version: "1.0.0",
    ...overrides
  };
}

async function withTempDir(fn) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "pragent-manifest-"));
  try {
    return await fn(dir);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

async function writePlugin(dir, manifest, { bundle = "export {};\n", ui } = {}) {
  const manifestBytes =
    typeof manifest === "string" || Buffer.isBuffer(manifest)
      ? manifest
      : JSON.stringify(manifest);
  await fs.writeFile(path.join(dir, PLUGIN_MANIFEST_FILE), manifestBytes);
  if (bundle !== undefined) {
    await fs.writeFile(path.join(dir, PLUGIN_BUNDLE_FILE), bundle);
  }
  if (ui !== undefined) {
    await fs.writeFile(path.join(dir, PLUGIN_UI_FILE), ui);
  }
}

describe("validateManifest", () => {
  it("接受最小清单、完整清单与内置 id", () => {
    assert.deepEqual(validateManifest(validManifest()), []);
    assert.deepEqual(validateManifest(validManifest({ id: "pragent.progress-rules" })), []);
    assert.deepEqual(validateManifest(validManifest({ id: "pragent.instructions" })), []);

    assert.deepEqual(
      validateManifest(
        validManifest({
          description: "  demo  ",
          runtime: "service",
          commands: [{ id: "run", title: "Run" }],
          prompts: [{ id: "review", title: "Review", text: "line one\nline two\n\tindented" }],
          panels: [
            {
              id: "main",
              title: "Main",
              text: "hello",
              fields: [{ id: "target", label: "Target" }],
              actions: [{ command: "run", label: "Run it" }],
              ui: "ui.html",
              placement: "tool-tab"
            }
          ],
          tools: [
            {
              name: "acme_lookup",
              title: "Lookup",
              description: "Lookup data",
              parameters: { type: "object" },
              mutating: false,
              scope: "all"
            }
          ],
          agent: {
            systemPrompt: "system",
            workerSystemPrompt: "worker",
            beforeTurn: true,
            requestContext: true,
            afterStep: true
          },
          unknownTopLevel: "ignored"
        })
      ),
      []
    );
  });

  it("内置插件清单与多行描述符合 v1 规则", async () => {
    for (const id of ["progress-rules", "instructions"]) {
      const file = new URL(`../../../plugins/${id}/plugin.json`, import.meta.url);
      const manifest = JSON.parse(await fs.readFile(file, "utf8"));
      assert.deepEqual(validateManifest(manifest), []);
    }
    assert.deepEqual(validateManifest(validManifest({ description: "示例\n第二行\t说明" })), []);
    const issues = validateManifest(validManifest({ agent: { beforeTurn: "true", systemPrompt: "你好" } }));
    assert.deepEqual(issues.map(({ path }) => path), ["agent.beforeTurn", "runtime"]);
  });

  it("拒绝错误 apiVersion、非法 id 与重复贡献", () => {
    assert.equal(validateManifest(null)[0].path, "");
    assert.equal(validateManifest([])[0].path, "");

    const wrongVersion = validateManifest(validManifest({ apiVersion: 2 }));
    assert.ok(wrongVersion.some((issue) => issue.path === "apiVersion"));

    for (const id of [
      "",
      "UPPER",
      "../evil",
      "a/b",
      "a:b",
      ".hidden",
      "a..b",
      "con",
      "state.json",
      "x".repeat(65)
    ]) {
      assert.ok(
        validateManifest(validManifest({ id })).some((issue) => issue.path === "id"),
        `应拒绝 id: ${id}`
      );
    }

    const duplicate = validateManifest(
      validManifest({
        commands: [
          { id: "run", title: "Run" },
          { id: "run", title: "Again" }
        ]
      })
    );
    assert.ok(duplicate.some((issue) => issue.path === "commands[1].id"));
  });

  it("校验引用、布局与运行时约束", () => {
    const issues = validateManifest(
      validManifest({
        commands: [{ id: "run", title: "Run" }],
        panels: [
          { id: "main", title: "Main", actions: [{ command: "missing", label: "Go" }] },
          { id: "tab", title: "Tab", placement: "tool-tab" },
          { id: "custom", title: "Custom", ui: "other.html" }
        ],
        tools: [{ name: "read", description: "shadow", parameters: { type: "object" } }]
      })
    );
    assert.ok(issues.some((issue) => issue.path === "panels[0].actions[0].command"));
    assert.ok(issues.some((issue) => issue.path === "panels[1].placement"));
    assert.ok(issues.some((issue) => issue.path === "panels[2].ui"));
    assert.ok(
      issues.some(
        (issue) => issue.path === "tools[0].name" && issue.message.includes("宿主保留")
      )
    );
    assert.ok(issues.some((issue) => issue.path === "runtime"));

    assert.deepEqual(
      validateManifest(
        validManifest({
          runtime: "service",
          panels: [{ id: "tab", title: "Tab", ui: "ui.html", placement: "tool-tab" }]
        })
      ),
      []
    );
  });

  it("校验正文/参数类型与大小上限", () => {
    const issues = validateManifest(
      validManifest({
        prompts: [{ id: "p", title: "P", text: "x".repeat(64 * 1024 + 1) }],
        tools: [{ name: "Bad.Name", description: "d", parameters: [] }]
      })
    );
    assert.ok(issues.some((issue) => issue.path === "prompts[0].text"));
    assert.ok(issues.some((issue) => issue.path === "tools[0].name"));
    assert.ok(issues.some((issue) => issue.path === "tools[0].parameters"));
  });

  it("接受合法权限、版本声明与旧版省略权限", () => {
    const servicePermissions = [
      "session/info", "session/messages", "session/entries", "session/plugin-log", "session/plugin-append",
      "session/enqueue", "sessions/loaded", "llm/complete", "ui/publish", "settings/get", "settings/set",
      "workspace/read-text", "instructions/get-overview", "instructions/save-global-file",
      "instructions/delete-global-file", "event/notify"
    ];
    const panelPermissions = ["session.sendPrompt", "shell.setMainView", "shell.openSettings", "shell.toast"];
    const withUi = [{ id: "main", title: "Main", ui: "ui.html" }];

    assert.deepEqual(validateManifest(validManifest({ runtime: "service", permissions: servicePermissions })), []);
    assert.deepEqual(
      validateManifest(validManifest({ runtime: "service", panels: withUi, permissions: [...servicePermissions, ...panelPermissions] })),
      []
    );
    assert.deepEqual(validateManifest(validManifest({ panels: withUi, permissions: panelPermissions })), []);
    assert.deepEqual(validateManifest(validManifest({ permissions: [] })), []);
    assert.deepEqual(validateManifest(validManifest({ runtime: "service", permissions: [] })), []);
    assert.deepEqual(validateManifest(validManifest({ minHostVersion: "0.0.0", minSdkVersion: "0.1.0" })), []);
  });

  it("拒绝非法权限声明", () => {
    for (const permissions of [null, "sessions/loaded", {}, 1, true]) {
      const issues = validateManifest(validManifest({ permissions }));
      assert.ok(
        issues.some((issue) => issue.path === "permissions"),
        `应拒绝 permissions=${JSON.stringify(permissions)}`
      );
    }
    const nonString = validateManifest(validManifest({ permissions: [42] }));
    assert.ok(nonString.some((issue) => issue.path === "permissions[0]"));

    for (const permission of [
      "session/delete",
      "sessions/loaded ",
      " sessions/loaded",
      "sessions/ loaded",
      "session\t/info",
      ""
    ]) {
      const issues = validateManifest(validManifest({ runtime: "service", permissions: [permission] }));
      assert.ok(
        issues.some((issue) => issue.path === "permissions[0]"),
        `应拒绝权限 ${JSON.stringify(permission)}`
      );
    }

    const duplicate = validateManifest(
      validManifest({ runtime: "service", permissions: ["settings/get", "settings/get"] })
    );
    assert.ok(duplicate.some((issue) => issue.path === "permissions[1]" && issue.message.includes("重复")));
  });

  it("权限受 runtime 与 ui.html 面板约束", () => {
    for (const override of [{ permissions: ["settings/get"] }, { runtime: "command", permissions: ["session/info"] }]) {
      const issues = validateManifest(validManifest(override));
      assert.ok(
        issues.some((issue) => issue.path === "permissions[0]" && issue.message.includes("service")),
        JSON.stringify(override)
      );
    }
    for (const panels of [
      undefined,
      [{ id: "main", title: "Main" }],
      [{ id: "main", title: "Main", ui: "other.html" }]
    ]) {
      const issues = validateManifest(
        validManifest({ runtime: "service", panels, permissions: ["shell.toast"] })
      );
      assert.ok(
        issues.some((issue) => issue.path === "permissions[0]" && issue.message.includes("ui.html")),
        JSON.stringify(panels)
      );
    }
    assert.deepEqual(
      validateManifest(
        validManifest({
          runtime: "service",
          panels: [{ id: "main", title: "Main", ui: "ui.html" }],
          permissions: ["shell.toast"]
        })
      ),
      []
    );
  });

  it("校验版本格式、minSdkVersion 与显式宿主目标", () => {
    for (const value of [
      null, 1, "", " 1.0.8", "1.0.8 ", "1.0.8\n", "1.0", "1.0.0.0", "1.02.3", "01.0.0",
      "1.0.0-beta", "+1.0.0", "v1.0.0", "1000000000.0.0", "1.0.0000000000", "1.0.１"
    ]) {
      for (const field of ["minHostVersion", "minSdkVersion"]) {
        const issues = validateManifest(validManifest({ [field]: value }));
        assert.ok(
          issues.some((issue) => issue.path === field),
          `应拒绝 ${field}=${JSON.stringify(value)}`
        );
      }
    }
    for (const value of ["0.0.0", "0.1.0", "1.0.8", "10.20.30", "999999999.999999999.999999999"]) {
      assert.deepEqual(validateManifest(validManifest({ minHostVersion: value })), [], value);
    }

    const sdkTooNew = validateManifest(validManifest({ minSdkVersion: nextSdkVersion }));
    assert.ok(sdkTooNew.some((issue) => issue.path === "minSdkVersion" && issue.message.includes(sdkVersion)));
    assert.deepEqual(validateManifest(validManifest({ minSdkVersion: sdkVersion })), []);

    // 未明确给出目标宿主版本时只检查格式，不比较 minHostVersion。
    assert.deepEqual(validateManifest(validManifest({ minHostVersion: "9.9.9" })), []);
    const tooOld = validateManifest(validManifest({ minHostVersion: "1.0.8" }), { hostVersion: "1.0.7" });
    assert.ok(
      tooOld.some(
        (issue) => issue.path === "minHostVersion" && issue.message.includes("1.0.8") && issue.message.includes("1.0.7")
      )
    );
    assert.deepEqual(validateManifest(validManifest({ minHostVersion: "1.0.9" }), { hostVersion: "1.0.10" }), []);
    assert.ok(
      validateManifest(validManifest({ minHostVersion: "1.0.10" }), { hostVersion: "1.0.9" }).some(
        (issue) => issue.path === "minHostVersion"
      )
    );
    assert.ok(validateManifest(validManifest(), { hostVersion: "1.0" }).some((issue) => issue.path === "hostVersion"));
  });

  it("Schema 声明全部权限和版本约束", async () => {
    const schema = JSON.parse(await fs.readFile(new URL("../plugin.schema.json", import.meta.url), "utf8"));
    const permissions = schema.definitions.permission.enum;
    assert.equal(permissions.length, 20);
    assert.equal(new Set(permissions).size, 20);
    assert.equal(schema.properties.permissions.type, "array");
    assert.equal(schema.properties.permissions.uniqueItems, true);
    assert.deepEqual(schema.properties.permissions.items, { $ref: "#/definitions/permission" });
    assert.ok(schema.properties.minHostVersion && schema.properties.minSdkVersion);
    assert.equal(schema.definitions.stableVersion.type, "string");

    assert.equal(schema.properties.configuration.type, "array");
    assert.equal(schema.properties.configuration.minItems, 1);
    assert.equal(schema.properties.configuration.maxItems, 32);
    assert.deepEqual(schema.properties.configuration.items, { $ref: "#/definitions/configurationItem" });
    const item = schema.definitions.configurationItem;
    assert.equal(item.additionalProperties, false);
    assert.deepEqual(item.required, ["key", "title", "type", "default"]);
    assert.deepEqual(item.properties.type.enum, ["string", "number", "boolean", "enum"]);
    assert.equal(item.properties.minLength.minimum, 0);
    assert.equal(item.properties.minLength.maximum, 256);
    assert.equal(item.properties.maxLength.maximum, 256);
    assert.equal(item.properties.options.minItems, 1);
    assert.equal(item.properties.options.maxItems, 32);
    assert.equal(item.properties.options.uniqueItems, true);
    assert.deepEqual(item.properties.key, { $ref: "#/definitions/configKey" });
    assert.deepEqual(schema.definitions.configKey.not, { enum: ["constructor", "prototype"] });
    assert.equal(schema.definitions.trimmedSingleLineText.type, "string");

    const example = schema.examples[0];
    assert.deepEqual(validateManifest(example), []);
    assert.deepEqual(example.permissions, ["sessions/loaded", "settings/get"]);
    assert.deepEqual(example.configuration, [
      { key: "onlyRunning", type: "boolean", title: "仅统计运行中的会话", default: false }
    ]);
  });

  it("接受合法的 configuration 声明与全部端点", () => {
    const configuration = [
      { key: "flag", title: "开关", type: "boolean", default: false },
      {
        key: "name", title: "名称", description: "说明", renamedFrom: "oldName",
        type: "string", default: " ", minLength: 0, maxLength: 256
      },
      { key: "empty", title: "空串", type: "string", default: "", minLength: 0, maxLength: 0 },
      { key: "count", title: "数量", type: "number", default: 1.5, min: -1.5, max: 1.5 },
      { key: "edge", title: "边界", type: "number", default: 2, min: 2, max: 2 },
      {
        key: "mode", title: "模式", type: "enum", default: "😀".repeat(120),
        options: ["😀".repeat(120), "b"]
      },
      {
        key: "maxTitle", title: "字".repeat(120), description: "说".repeat(512),
        type: "string", default: "x".repeat(256)
      }
    ];
    assert.deepEqual(
      validateManifest(validManifest({ runtime: "service", configuration, permissions: ["settings/get"] })),
      []
    );
    assert.deepEqual(validateManifest(validManifest({ runtime: "service", configuration })), []);
    assert.deepEqual(validateManifest(validManifest({ configuration, permissions: [] })), []);
  });

  it("拒绝非法 configuration 结构与未知字段", () => {
    for (const configuration of [null, {}, "x", 1, [], Array.from({ length: 33 }, (_, i) => ({ key: `k${i}`, title: "T", type: "boolean", default: false }))]) {
      const issues = validateManifest(validManifest({ configuration }));
      assert.ok(issues.some((issue) => issue.path === "configuration"), JSON.stringify(configuration).slice(0, 40));
    }
    for (const item of [null, [], "x", 1]) {
      const issues = validateManifest(validManifest({ configuration: [item] }));
      assert.ok(issues.some((issue) => issue.path === "configuration[0]"));
    }
    const base = { key: "flag", title: "开关", type: "boolean", default: false };
    for (const [configuration, path] of [
      [[base, { key: "flag", title: "重复", type: "boolean", default: true }], "configuration[1].key"],
      [[base, { ...base, key: "other", renamedFrom: "flag" }], "configuration[1].renamedFrom"],
      [[{ ...base, renamedFrom: "old" }, { ...base, key: "old" }], "configuration[1].key"],
      [[{ ...base, renamedFrom: "old" }, { ...base, key: "other", renamedFrom: "old" }], "configuration[1].renamedFrom"],
      [[{ ...base, renamedFrom: "flag" }], "configuration[0].renamedFrom"],
      [[{ ...base, extra: 1 }], "configuration[0].extra"],
      [[{ key: "k", title: "T", type: "boolean" }], "configuration[0].default"],
      [[{ title: "T", type: "boolean", default: false }], "configuration[0].key"],
      [[{ key: "k", type: "boolean", default: false }], "configuration[0].title"],
      [[{ key: "k", title: "T", default: false }], "configuration[0].type"],
      [[{ ...base, type: "date" }], "configuration[0].type"],
      [[{ ...base, type: null }], "configuration[0].type"],
      [[{ ...base, type: {} }], "configuration[0].type"],
      [[{ ...base, type: Object.create(null) }], "configuration[0].type"],
      [[{ ...base, type: "enum", default: "a" }], "configuration[0].options"],
      [[base, { ...base, key: "empty", title: "", type: "boolean", default: false }], "configuration[1].title"],
      [[{ ...base, description: "说明", extra: null }], "configuration[0].extra"]
    ]) {
      const issues = validateManifest(validManifest({ configuration }));
      assert.ok(issues.some((issue) => issue.path === path), `${path}: ${JSON.stringify(issues)}`);
    }
  });

  it("校验配置键、标题/说明/选项文本与默认值", () => {
    const bool = { key: "flag", title: "开关", type: "boolean", default: false };
    for (const key of ["", "A", "1a", "a.b", "a b", "a:b", "x".repeat(65), "constructor", "prototype", null, 1]) {
      for (const field of ["key", "renamedFrom"]) {
        const item = field === "key" ? { ...bool, key } : { ...bool, renamedFrom: key };
        const issues = validateManifest(validManifest({ configuration: [item] }));
        assert.ok(issues.some((issue) => issue.path === `configuration[0].${field}`), `${field}=${JSON.stringify(key)}`);
      }
    }
    for (const text of ["", " ", " a", "a ", "a\tb", "a\nb", "a\u0085b", "x".repeat(121), null, 1]) {
      const issues = validateManifest(validManifest({ configuration: [{ ...bool, title: text }] }));
      assert.ok(issues.some((issue) => issue.path === "configuration[0].title"), `title=${JSON.stringify(text)}`);
    }
    for (const description of ["", " a", "x".repeat(513), null, 1]) {
      const issues = validateManifest(validManifest({ configuration: [{ ...bool, description }] }));
      assert.ok(issues.some((issue) => issue.path === "configuration[0].description"), `description=${JSON.stringify(description)}`);
    }
    for (const item of [
      { ...bool, type: "boolean", default: "false" },
      { ...bool, type: "boolean", default: 0 },
      { ...bool, type: "boolean", default: null },
      { key: "n", title: "N", type: "number", default: true },
      { key: "n", title: "N", type: "number", default: NaN },
      { key: "n", title: "N", type: "number", default: Infinity },
      { key: "n", title: "N", type: "number", default: 3, min: 1, max: 2 },
      { key: "n", title: "N", type: "number", default: 0.99, min: 1 },
      { key: "n", title: "N", type: "number", default: 2.01, max: 2 },
      { key: "s", title: "S", type: "string", default: 1 },
      { key: "s", title: "S", type: "string", default: null },
      { key: "s", title: "S", type: "string", default: "a\nb" },
      { key: "s", title: "S", type: "string", default: "x".repeat(257) },
      { key: "s", title: "S", type: "string", default: "ab", minLength: 3 },
      { key: "s", title: "S", type: "string", default: "abc", maxLength: 2 },
      { key: "e", title: "E", type: "enum", options: ["a", "b"], default: "c" },
      { key: "e", title: "E", type: "enum", options: ["a", "b"], default: 1 }
    ]) {
      const issues = validateManifest(validManifest({ configuration: [item] }));
      assert.ok(issues.some((issue) => issue.path === "configuration[0].default"), JSON.stringify(item));
    }
  });

  it("禁止错误类型的约束、非法长度/范围与重复选项", () => {
    const bool = { key: "flag", title: "开关", type: "boolean", default: false };
    for (const [item, path] of [
      [{ ...bool, minLength: 0 }, "configuration[0].minLength"],
      [{ ...bool, maxLength: 1 }, "configuration[0].maxLength"],
      [{ ...bool, min: 0 }, "configuration[0].min"],
      [{ ...bool, max: 0 }, "configuration[0].max"],
      [{ ...bool, options: ["a"] }, "configuration[0].options"],
      [{ key: "s", title: "S", type: "string", default: "a", min: 0 }, "configuration[0].min"],
      [{ key: "s", title: "S", type: "string", default: "a", options: ["a"] }, "configuration[0].options"],
      [{ key: "n", title: "N", type: "number", default: 1, minLength: 0 }, "configuration[0].minLength"],
      [{ key: "e", title: "E", type: "enum", default: "a", options: ["a"], maxLength: 1 }, "configuration[0].maxLength"],
      [{ key: "s", title: "S", type: "string", default: "a", minLength: null }, "configuration[0].minLength"],
      [{ key: "s", title: "S", type: "string", default: "a", minLength: -1 }, "configuration[0].minLength"],
      [{ key: "s", title: "S", type: "string", default: "a", minLength: 257 }, "configuration[0].minLength"],
      [{ key: "s", title: "S", type: "string", default: "a", maxLength: 1.5 }, "configuration[0].maxLength"],
      [{ key: "s", title: "S", type: "string", default: "a", minLength: 3, maxLength: 2 }, "configuration[0].maxLength"],
      [{ key: "n", title: "N", type: "number", default: 1, min: null }, "configuration[0].min"],
      [{ key: "n", title: "N", type: "number", default: 1, min: "0" }, "configuration[0].min"],
      [{ key: "n", title: "N", type: "number", default: 1, max: Infinity }, "configuration[0].max"],
      [{ key: "n", title: "N", type: "number", default: 1, min: 2, max: 1 }, "configuration[0].max"],
      [{ key: "e", title: "E", type: "enum", default: "a", options: "a" }, "configuration[0].options"],
      [{ key: "e", title: "E", type: "enum", default: "a", options: [] }, "configuration[0].options"],
      [{ key: "e", title: "E", type: "enum", default: "a", options: Array.from({ length: 33 }, (_, i) => `o${i}`) }, "configuration[0].options"],
      [{ key: "e", title: "E", type: "enum", default: "a", options: ["a", "a"] }, "configuration[0].options[1]"],
      [{ key: "e", title: "E", type: "enum", default: "a", options: ["a", " b"] }, "configuration[0].options[1]"],
      [{ key: "e", title: "E", type: "enum", default: "a", options: ["a", ""] }, "configuration[0].options[1]"],
      [{ key: "e", title: "E", type: "enum", default: "a", options: ["a", "x".repeat(121)] }, "configuration[0].options[1]"],
      [{ key: "e", title: "E", type: "enum", default: "a", options: ["a", 1] }, "configuration[0].options[1]"]
    ]) {
      const issues = validateManifest(validManifest({ configuration: [item] }));
      assert.ok(issues.some((issue) => issue.path === path), `${path}: ${JSON.stringify(issues)}`);
    }
  });

  it("声明 configuration 的服务显式 permissions 必须包含 settings/get", () => {
    const configuration = [{ key: "flag", title: "开关", type: "boolean", default: false }];
    const issues = validateManifest(validManifest({
      runtime: "service", configuration, permissions: ["sessions/loaded"]
    }));
    assert.ok(issues.some((issue) => issue.path === "permissions" && issue.message.includes("settings/get")));
    assert.deepEqual(
      validateManifest(validManifest({ runtime: "service", configuration, permissions: ["settings/get"] })),
      []
    );
    assert.deepEqual(
      validateManifest(validManifest({ runtime: "service", configuration, permissions: [] })).map((issue) => issue.path),
      ["permissions"]
    );
    assert.deepEqual(validateManifest(validManifest({ configuration, permissions: [] })), []);
  });
});

describe("checkPluginDirectory", () => {
  it("通过有效目录且不执行 bundle.mjs", async () => {
    await withTempDir(async (dir) => {
      const marker = path.join(dir, "executed.txt");
      const bundle = `import fs from "node:fs";\nfs.writeFileSync(${JSON.stringify(marker)}, "ran");\n`;
      await writePlugin(dir, validManifest({ commands: [{ id: "run", title: "Run" }] }), {
        bundle
      });
      assert.deepEqual(await checkPluginDirectory(dir), []);
      assert.equal((await fs.readdir(dir)).includes("executed.txt"), false);
    });
  });

  it("按需检查 ui.html", async () => {
    await withTempDir(async (dir) => {
      const manifest = validManifest({
        panels: [{ id: "main", title: "Main", ui: "ui.html" }]
      });
      await writePlugin(dir, manifest);
      const missing = await checkPluginDirectory(dir);
      assert.deepEqual(
        missing.map((issue) => issue.path),
        ["ui.html"]
      );

      assert.deepEqual(await inspectPluginDirectory(dir), { issues: missing });
      await fs.writeFile(path.join(dir, PLUGIN_UI_FILE), "<!doctype html>");
      const checked = await inspectPluginDirectory(dir);
      assert.deepEqual(checked.issues, []);
      assert.deepEqual(checked.manifest, manifest);
      assert.equal(typeof checked.revision, "string");
    });
  });

  it("核对固定文件、普通文件与大小上限", async () => {
    await withTempDir(async (dir) => {
      const missing = await checkPluginDirectory(dir);
      assert.deepEqual(
        missing.map((issue) => issue.path).sort(),
        [PLUGIN_BUNDLE_FILE, PLUGIN_MANIFEST_FILE].sort()
      );

      await fs.writeFile(path.join(dir, PLUGIN_MANIFEST_FILE), JSON.stringify(validManifest()));
      await fs.mkdir(path.join(dir, PLUGIN_BUNDLE_FILE));
      const notFile = await checkPluginDirectory(dir);
      assert.ok(
        notFile.some(
          (issue) => issue.path === PLUGIN_BUNDLE_FILE && issue.message.includes("普通文件")
        )
      );

      await fs.rm(path.join(dir, PLUGIN_BUNDLE_FILE), { recursive: true });
      await fs.writeFile(path.join(dir, PLUGIN_BUNDLE_FILE), "export {};\n");
      await fs.writeFile(
        path.join(dir, PLUGIN_MANIFEST_FILE),
        Buffer.concat([Buffer.from(JSON.stringify(validManifest())), Buffer.alloc(LIMITS.manifestBytes)])
      );
      const oversized = await checkPluginDirectory(dir);
      assert.ok(
        oversized.some(
          (issue) => issue.path === PLUGIN_MANIFEST_FILE && issue.message.includes("上限")
        )
      );
    });
  });

  it("校验清单 UTF-8、BOM 与 JSON", async () => {
    await withTempDir(async (dir) => {
      await fs.writeFile(path.join(dir, PLUGIN_BUNDLE_FILE), "export {};\n");
      const manifestPath = path.join(dir, PLUGIN_MANIFEST_FILE);

      await fs.writeFile(
        manifestPath,
        Buffer.concat([
          Buffer.from([0xef, 0xbb, 0xbf]),
          Buffer.from(JSON.stringify(validManifest()))
        ])
      );
      assert.deepEqual(await checkPluginDirectory(dir), []);

      await fs.writeFile(manifestPath, Buffer.from([0xff, 0xfe, 0x7b, 0x00]));
      const badUtf8 = await checkPluginDirectory(dir);
      assert.ok(
        badUtf8.some(
          (issue) => issue.path === PLUGIN_MANIFEST_FILE && issue.message.includes("UTF-8")
        )
      );

      await fs.writeFile(manifestPath, "{ not json");
      const badJson = await checkPluginDirectory(dir);
      assert.ok(
        badJson.some(
          (issue) => issue.path === PLUGIN_MANIFEST_FILE && issue.message.includes("JSON")
        )
      );

      await fs.writeFile(manifestPath, JSON.stringify(validManifest({ id: "UPPER" })));
      const badField = await checkPluginDirectory(dir);
      assert.ok(badField.some((issue) => issue.path === "plugin.json#id"));
    });
  });

  it("外部安装拒绝内置插件 id", async () => {
    for (const id of ["pragent.progress-rules", "pragent.instructions", "pragent.timeline"]) {
      assert.deepEqual(validateManifest(validManifest({ id })), []);
      await withTempDir(async (dir) => {
        await writePlugin(dir, validManifest({ id }));
        const issues = await checkPluginDirectory(dir);
        assert.deepEqual(
          issues.map((issue) => issue.path),
          ["plugin.json#id"]
        );
        assert.ok(issues[0].message.includes("内置"));
      });
    }
  });

  it("目录预检传递 hostVersion 并校验 minSdkVersion", async () => {
    await withTempDir(async (dir) => {
      const manifest = validManifest({
        runtime: "service",
        permissions: ["sessions/loaded"],
        minHostVersion: "1.0.8",
        minSdkVersion: "0.1.0"
      });
      await writePlugin(dir, manifest);
      assert.deepEqual(await checkPluginDirectory(dir), []);
      assert.deepEqual(await checkPluginDirectory(dir, { hostVersion: "1.0.8" }), []);
      assert.deepEqual((await inspectPluginDirectory(dir, { hostVersion: "1.0.8" })).issues, []);

      const staleHost = await checkPluginDirectory(dir, { hostVersion: "1.0.7" });
      assert.deepEqual(staleHost.map((issue) => issue.path), ["plugin.json#minHostVersion"]);
      assert.ok(staleHost[0].message.includes("1.0.8"));

      await writePlugin(dir, { ...manifest, minSdkVersion: nextSdkVersion });
      const staleSdk = await checkPluginDirectory(dir);
      assert.ok(staleSdk.some((issue) => issue.path === "plugin.json#minSdkVersion"));

      await writePlugin(dir, { ...manifest, permissions: ["shell.toast"] });
      const missingUi = await checkPluginDirectory(dir);
      assert.ok(missingUi.some((issue) => issue.path === "plugin.json#permissions[0]"));
    });
  });

  it("拒绝非目录路径与符号链接文件", async () => {
    await withTempDir(async (dir) => {
      const file = path.join(dir, "not-a-dir.txt");
      await fs.writeFile(file, "x");
      const notDir = await checkPluginDirectory(file);
      assert.equal(notDir[0].path, "");
      assert.ok(notDir[0].message.includes("不是目录"));

      const pluginDir = path.join(dir, "plugin");
      await fs.mkdir(pluginDir);
      await writePlugin(pluginDir, validManifest());
      const bundlePath = path.join(pluginDir, PLUGIN_BUNDLE_FILE);
      const realBundle = path.join(dir, "real-bundle.mjs");
      await fs.rename(bundlePath, realBundle);
      try {
        await fs.symlink(realBundle, bundlePath);
      } catch (error) {
        // Windows 未开启开发者模式时可能无权创建符号链接，跳过该分支。
        if (error.code === "EPERM" || error.code === "EACCES") return;
        throw error;
      }
      const issues = await checkPluginDirectory(pluginDir);
      assert.ok(
        issues.some(
          (issue) => issue.path === PLUGIN_BUNDLE_FILE && issue.message.includes("符号链接")
        )
      );
    });
  });
});

describe("pragent-plugin CLI", () => {
  function runCli(args, cwd) {
    return spawnSync(process.execPath, [cliPath, ...args], {
      cwd,
      encoding: "utf8",
      windowsHide: true
    });
  }

  it("--help 输出用法并成功退出", () => {
    const result = runCli(["--help"]);
    assert.equal(result.status, 0);
    assert.match(result.stdout, /pragent-plugin check \[目录\]/);
    assert.match(result.stdout, /--host-version/);
  });

  it("init 生成有清单、服务和面板的示例，并拒绝覆盖已有目录", async () => {
    await withTempDir(async (dir) => {
      const created = runCli(["init", "demo"], dir);
      assert.equal(created.status, 0, created.stderr);
      const project = path.join(dir, "demo");
      assert.deepEqual((await fs.readdir(project)).sort(), [
        "build.mjs", "index.mjs", "panel.mjs", "plugin.json", "plugin.schema.json", "plugin.test.mjs"
      ]);
      const manifest = JSON.parse(await fs.readFile(path.join(project, "plugin.json"), "utf8"));
      assert.deepEqual(validateManifest(manifest), []);
      assert.deepEqual(manifest.permissions, ["sessions/loaded", "settings/get"]);
      assert.deepEqual(manifest.configuration, [
        { key: "onlyRunning", type: "boolean", title: "仅统计运行中的会话", default: false }
      ]);
      assert.equal(manifest.minHostVersion, "1.0.9");
      assert.equal(manifest.minSdkVersion, "0.1.0");
      const schema = JSON.parse(await fs.readFile(path.join(project, manifest.$schema), "utf8"));
      const published = import.meta.resolve("@pragent/extension-sdk/plugin.schema.json");
      assert.deepEqual(schema, JSON.parse(await fs.readFile(new URL(published), "utf8")));
      assert.equal(schema.properties.apiVersion.const, manifest.apiVersion);
      assert.equal(runCli(["init", "demo"], dir).status, 1);
    });
  });

  it("test 在项目目录运行 Node 测试，传递失败退出码，不把空目录当作通过", async () => {
    await withTempDir(async dir => {
      const project = path.join(dir, "示例 插件");
      await fs.mkdir(project);
      const none = runCli(["test"], project);
      assert.equal(none.status, 1);
      assert.match(none.stderr, /未找到测试文件/);
      await fs.mkdir(path.join(project, "test"));
      await fs.mkdir(path.join(project, "tests"));
      await fs.writeFile(path.join(project, "plugin.test.mjs"),
        `import test from 'node:test'; import { existsSync } from 'node:fs';
         test('root-check', () => { if (!existsSync('plugin.test.mjs')) throw new Error('项目工作目录错误'); });`);
      await fs.writeFile(path.join(project, "test", "example.test.cjs"), `require('node:test')('sub-check', () => {});`);
      await fs.writeFile(path.join(project, "test", "helper.js"), `throw new Error('不应运行辅助文件')`);
      const pass = runCli(["test", "示例 插件"], dir);
      assert.equal(pass.status, 0, pass.stderr + pass.stdout);
      assert.match(pass.stdout, /root-check/);
      assert.match(pass.stdout, /sub-check/);
      await fs.writeFile(path.join(project, "tests", "bad.test.js"), `throw new Error('expected-failure')`);
      const fail = runCli(["test"], project);
      assert.equal(fail.status, 1);
      assert.match(fail.stdout + fail.stderr, /expected-failure/);
    });
  });

  it("check 支持 --host-version，未指定时只提示不比对", async () => {
    await withTempDir(async (dir) => {
      await writePlugin(dir, validManifest({
        runtime: "service",
        permissions: ["sessions/loaded"],
        minHostVersion: "9.9.9",
        minSdkVersion: "0.1.0"
      }));

      const unchecked = runCli(["check", dir], os.tmpdir());
      assert.equal(unchecked.status, 0, unchecked.stderr);
      assert.match(unchecked.stderr, /未指定 --host-version/);
      assert.match(unchecked.stderr, /未比对 minHostVersion/);
      assert.match(unchecked.stderr, /9\.9\.9/);

      const ok = runCli(["check", dir, "--host-version", "9.9.9"], os.tmpdir());
      assert.equal(ok.status, 0, ok.stderr);
      assert.doesNotMatch(ok.stderr, /未比对/);

      const beforeDir = runCli(["check", "--host-version=9.9.9", dir], os.tmpdir());
      assert.equal(beforeDir.status, 0, beforeDir.stderr);

      const failed = runCli(["check", dir, "--host-version", "1.0.8"], os.tmpdir());
      assert.notEqual(failed.status, 0);
      assert.match(failed.stderr, /minHostVersion/);
      assert.match(failed.stderr, /9\.9\.9/);
      assert.match(failed.stderr, /1\.0\.8/);

      const invalid = runCli(["check", dir, "--host-version", "1.0"], os.tmpdir());
      assert.notEqual(invalid.status, 0);
      assert.match(invalid.stderr, /X\.Y\.Z/);

      await writePlugin(dir, validManifest());
      const noRequirement = runCli(["check", dir], os.tmpdir());
      assert.equal(noRequirement.status, 0, noRequirement.stderr);
      assert.doesNotMatch(noRequirement.stderr, /未比对/);
    });
  });

  it("check 校验目录并按结果设置退出码", async () => {
    await withTempDir(async (dir) => {
      await writePlugin(dir, validManifest());
      const ok = runCli(["check", dir], os.tmpdir());
      assert.equal(ok.status, 0);
      assert.ok(ok.stdout.includes("校验通过"));

      const fromCwd = runCli(["check"], dir);
      assert.equal(fromCwd.status, 0);

      await fs.rm(path.join(dir, PLUGIN_BUNDLE_FILE));
      const failed = runCli(["check", dir], os.tmpdir());
      assert.notEqual(failed.status, 0);
      assert.ok(failed.stderr.includes(path.join(dir, PLUGIN_BUNDLE_FILE)));
    });
  });

  it("拒绝未知命令", () => {
    const result = runCli(["nope"]);
    assert.notEqual(result.status, 0);
    assert.ok(result.stderr.includes("未知命令"));
  });
});
