import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { DEFAULT_SETTINGS } from "../src/constants.mjs";
import {
  discoveryOptions,
  mergeSettingsPatch,
  normalizeFallbackFilenames,
  normalizeStoredSettings
} from "../src/settings.mjs";
import { createRuntime, formatInstructionsPrompt } from "../src/runtime.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));

const OVERVIEW = {
  pragentDir: "/home/demo/.pragent",
  codexHomeDir: "/home/demo/.codex",
  codexGlobalEnabled: true,
  maxBytes: 32768,
  fallbackFilenames: ["CLAUDE.md"],
  globalSlots: [
    {
      target: "pragent",
      kind: "base",
      filename: "AGENTS.md",
      path: "/home/demo/.pragent/AGENTS.md",
      exists: true,
      bytes: 20,
      isActive: true,
      content: "# Global\nBe careful.\n"
    }
  ],
  discovery: {
    files: [
      {
        path: "/home/demo/.pragent/AGENTS.md",
        filename: "AGENTS.md",
        scope: "global",
        isOverride: false,
        isFallback: false,
        bytes: 20,
        truncated: false,
        content: "# Global\nBe careful.\n"
      },
      {
        path: "/repo/AGENTS.md",
        filename: "AGENTS.md",
        scope: "project",
        isOverride: false,
        isFallback: false,
        bytes: 10,
        truncated: false,
        content: "Run tests.\n"
      }
    ],
    totalBytes: 30,
    maxBytes: 32768,
    truncated: false,
    skippedFiles: []
  },
  projectDirectories: ["/repo"]
};

function fakeHost(overrides = {}) {
  const state = {
    settings: {},
    saved: [],
    deleted: [],
    overviewParams: [],
    sessionInfoArgs: []
  };
  const host = {
    state,
    settings: {
      async get() {
        return { settings: structuredClone(state.settings) };
      },
      async set(settings) {
        state.settings = structuredClone(settings);
        return { settings: structuredClone(settings) };
      }
    },
    session: {
      async info(sessionId) {
        state.sessionInfoArgs.push(sessionId);
        if (overrides.sessionInfo) return overrides.sessionInfo(sessionId);
        return { sessionId, cwd: "/repo" };
      }
    },
    instructions: {
      async overview(params) {
        state.overviewParams.push(structuredClone(params));
        return overrides.overview ? overrides.overview(params) : structuredClone(OVERVIEW);
      },
      async saveGlobalFile(target, kind, content) {
        state.saved.push({ target, kind, content });
        return { path: `/home/demo/.pragent/${kind === "override" ? "AGENTS.override.md" : "AGENTS.md"}` };
      },
      async deleteGlobalFile(target, kind) {
        state.deleted.push({ target, kind });
        return { ok: true };
      }
    }
  };
  return host;
}

test("settings normalize defaults, clamp bytes, and filter fallback filenames", () => {
  const normalized = normalizeStoredSettings({
    maxBytes: -5,
    fallbackFilenames: ["CLAUDE.md", "AGENTS.md", "../secret.md", "CLAUDE.md", 42],
    codexGlobalEnabled: false
  });
  assert.equal(normalized.maxBytes, 0);
  assert.deepEqual(normalized.fallbackFilenames, ["CLAUDE.md"]);
  assert.equal(normalized.codexGlobalEnabled, false);

  assert.equal(normalizeStoredSettings({ maxBytes: 99999999 }).maxBytes, 1048576);
  assert.deepEqual(normalizeFallbackFilenames(["TEAM.md", "TEAM.md", " x/y "]), ["TEAM.md"]);

  const patched = mergeSettingsPatch(normalized, {
    maxBytes: 65536,
    fallbackFilenames: ["CLAUDE.md", "TEAM.md"],
    codexGlobalEnabled: true
  });
  assert.deepEqual(discoveryOptions(patched), {
    maxBytes: 65536,
    fallbackFilenames: ["CLAUDE.md", "TEAM.md"],
    codexGlobalEnabled: true
  });
  const reset = mergeSettingsPatch(patched, { maxBytes: null, fallbackFilenames: null });
  assert.equal(reset.maxBytes, DEFAULT_SETTINGS.maxBytes);
  assert.deepEqual(reset.fallbackFilenames, DEFAULT_SETTINGS.fallbackFilenames);

  assert.throws(() => mergeSettingsPatch(patched, { maxBytes: 1.5 }), /maxBytes/);
  assert.throws(() => mergeSettingsPatch(patched, { maxBytes: -1 }), /maxBytes/);
  assert.throws(() => mergeSettingsPatch(patched, { codexGlobalEnabled: "yes" }), /codexGlobalEnabled/);
  assert.throws(() => mergeSettingsPatch(patched, { fallbackFilenames: "CLAUDE.md" }), /fallbackFilenames/);
  assert.throws(() => mergeSettingsPatch(patched, null), /settings/);
});

test("formats the instruction chain and reports truncation", () => {
  const prompt = formatInstructionsPrompt(OVERVIEW);
  assert.match(prompt, /^# Project Context/);
  assert.match(prompt, /## \/home\/demo\/\.pragent\/AGENTS\.md\n# Global/);
  assert.match(prompt, /## \/repo\/AGENTS\.md\nRun tests\./);

  const truncated = {
    ...OVERVIEW,
    discovery: { ...OVERVIEW.discovery, truncated: true, totalBytes: 30, maxBytes: 30 }
  };
  assert.match(formatInstructionsPrompt(truncated), /reached the 30 byte limit \(30 bytes loaded\)/);
  assert.equal(formatInstructionsPrompt({ discovery: { files: [] } }), "");
});

test("requestContext injects the effective chain for a session", async () => {
  const host = fakeHost();
  const runtime = createRuntime(host);
  const result = await runtime.requestContext({ sessionId: "s1", runId: "r1", isSubagent: false });
  assert.match(result.systemPrompt, /## \/repo\/AGENTS\.md/);
  assert.equal(host.state.sessionInfoArgs[0], "s1");
  const params = host.state.overviewParams[0];
  assert.equal(params.cwd, "/repo");
  assert.equal(params.maxBytes, 32768);
  assert.deepEqual(params.fallbackFilenames, ["CLAUDE.md"]);
  assert.equal(params.codexGlobalEnabled, true);
});

test("requestContext skips when no session, cwd, or files are available", async () => {
  const missingCwd = fakeHost({ sessionInfo: () => ({ cwd: "" }) });
  assert.deepEqual(await createRuntime(missingCwd).requestContext({}), {});
  assert.deepEqual(await createRuntime(missingCwd).requestContext({ sessionId: "s1" }), {});

  const emptyChain = fakeHost({
    overview: () => ({ ...OVERVIEW, discovery: { ...OVERVIEW.discovery, files: [] } })
  });
  assert.deepEqual(
    await createRuntime(emptyChain).requestContext({ sessionId: "s1", isSubagent: true }),
    {}
  );

  const failing = fakeHost({
    sessionInfo: () => {
      throw new Error("Session not loaded");
    }
  });
  let warned = "";
  const runtime = createRuntime(failing, { warn: (message) => { warned += message; } });
  assert.deepEqual(await runtime.requestContext({ sessionId: "missing" }), {});
  assert.match(warned, /requestContext failed/);
});

test("UI calls expose overview, settings, and global file operations", async () => {
  const host = fakeHost();
  const runtime = createRuntime(host);

  const state = await runtime.handleUiCall({ method: "getState", params: { cwd: "/repo" } });
  assert.equal(state.settings.maxBytes, 32768);
  assert.equal(state.overview.discovery.files.length, 2);
  assert.equal(host.state.overviewParams[0].cwd, "/repo");

  const savedSettings = await runtime.handleUiCall({
    method: "saveSettings",
    params: { settings: { maxBytes: 16384, fallbackFilenames: ["TEAM.md"], codexGlobalEnabled: false } }
  });
  assert.equal(savedSettings.settings.maxBytes, 16384);
  assert.deepEqual(host.state.settings.fallbackFilenames, ["TEAM.md"]);

  const savedFile = await runtime.handleUiCall({
    method: "saveGlobalFile",
    params: { target: "codex", kind: "override", content: "# Rules\n" }
  });
  assert.match(savedFile.path, /AGENTS\.override\.md$/);
  assert.deepEqual(host.state.saved[0], { target: "codex", kind: "override", content: "# Rules\n" });

  const deleted = await runtime.handleUiCall({
    method: "deleteGlobalFile",
    params: { target: "pragent", kind: "base" }
  });
  assert.equal(deleted.ok, true);
  assert.deepEqual(host.state.deleted[0], { target: "pragent", kind: "base" });

  await assert.rejects(
    runtime.handleUiCall({ method: "saveGlobalFile", params: { target: "other", kind: "base", content: "" } }),
    /Invalid global instruction target/
  );
  await assert.rejects(
    runtime.handleUiCall({ method: "deleteGlobalFile", params: { target: "pragent", kind: "x" } }),
    /Invalid global instruction kind/
  );
  await assert.rejects(runtime.handleUiCall({ method: "unknown", params: {} }), /Unknown UI method/);
});

test("bundle.mjs speaks hook and UI JSON-RPC over newline protocol", async () => {
  const child = spawn(process.execPath, [path.resolve(here, "../bundle.mjs")], {
    stdio: ["pipe", "pipe", "pipe"]
  });
  let stdoutBuffer = "";
  const waiters = new Map();
  const state = { settings: {}, saved: [] };

  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    stdoutBuffer += chunk;
    let index;
    while ((index = stdoutBuffer.indexOf("\n")) >= 0) {
      const line = stdoutBuffer.slice(0, index).trim();
      stdoutBuffer = stdoutBuffer.slice(index + 1);
      if (!line) continue;
      const message = JSON.parse(line);
      if (message.method && message.id !== undefined) {
        let result = {};
        if (message.method === "settings/get") {
          result = { settings: structuredClone(state.settings) };
        } else if (message.method === "settings/set") {
          state.settings = structuredClone(message.params.settings);
          result = { settings: structuredClone(state.settings) };
        } else if (message.method === "session/info") {
          result = { cwd: "/repo" };
        } else if (message.method === "instructions/get-overview") {
          result = structuredClone(OVERVIEW);
        } else if (message.method === "instructions/save-global-file") {
          state.saved.push(message.params);
          result = { path: "/home/demo/.pragent/AGENTS.md" };
        }
        child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }) + "\n");
      } else {
        const waiter = waiters.get(message.id);
        if (waiter) {
          waiters.delete(message.id);
          waiter(message);
        }
      }
    }
  });
  const send = (message) =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`timeout waiting for ${message.id}`)), 5000);
      timer.unref?.();
      waiters.set(message.id, (response) => {
        clearTimeout(timer);
        resolve(response);
      });
      child.stdin.write(JSON.stringify(message) + "\n");
    });

  const context = await send({
    jsonrpc: "2.0",
    id: 1,
    method: "hook/requestContext",
    params: { sessionId: "s1", runId: "r1", isSubagent: false }
  });
  assert.match(context.result.systemPrompt, /# Project Context/);
  assert.match(context.result.systemPrompt, /Run tests\./);

  const overview = await send({
    jsonrpc: "2.0",
    id: 2,
    method: "ui/call",
    params: { sessionId: "", method: "getState", params: { cwd: "/repo" } }
  });
  assert.equal(overview.result.overview.discovery.files.length, 2);

  const saved = await send({
    jsonrpc: "2.0",
    id: 3,
    method: "ui/call",
    params: {
      sessionId: "",
      method: "saveGlobalFile",
      params: { target: "pragent", kind: "base", content: "New rule\n" }
    }
  });
  assert.match(saved.result.path, /AGENTS\.md$/);
  assert.equal(state.saved[0].content, "New rule\n");

  child.stdin.end();
  const [code] = await once(child, "close");
  assert.equal(code, 0);
});

test("built ui.html is self-contained and exposes the onboarding and editor controls", () => {
  const html = fs.readFileSync(path.resolve(here, "../ui.html"), "utf8");
  assert.equal((html.match(/<script>/g) || []).length, 1);
  assert.doesNotMatch(html, /<script[^>]+src=/);
  assert.match(html, /ci\.guideTitle/);
  assert.match(html, /ci\.advancedTitle/);
  assert.match(html, /data-field="draft"/);
  assert.match(html, /data-action="save"/);
  assert.match(html, /data-action="toggle-advanced"/);
  assert.match(html, /data-action="template"/);
  for (const id of ["working", "review", "override", "chinese"]) {
    assert.match(html, new RegExp(`id: "${id}"`));
  }
});
