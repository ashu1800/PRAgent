import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";

import { createPanelBridge, PanelCallError } from "../src/ui.js";

function createWindowStub() {
  const listeners = new Set();
  const parent = {
    posted: [],
    postMessage(message, targetOrigin) {
      this.posted.push({ message, targetOrigin });
    }
  };
  const win = {
    parent,
    addEventListener(type, listener) {
      if (type === "message") listeners.add(listener);
    },
    removeEventListener(type, listener) {
      if (type === "message") listeners.delete(listener);
    },
    listenerCount() {
      return listeners.size;
    },
    emit(source, data, origin) {
      for (const listener of [...listeners]) listener({ source, data, origin });
    }
  };
  return win;
}

let win;

beforeEach(() => {
  win = createWindowStub();
  globalThis.window = win;
});

afterEach(() => {
  delete globalThis.window;
});

function fromParent(data) {
  win.emit(win.parent, data);
}

function lastPosted() {
  const entry = win.parent.posted.at(-1);
  assert.ok(entry, "expected a message posted to the parent");
  return entry;
}

function reply(request, result = { ok: true }) {
  fromParent({ type: "pragent:rpc-result", id: request.id, result });
}

describe("panel bridge handshake", () => {
  it("waits for ready() and honors targetOrigin", () => {
    const bridge = createPanelBridge({ targetOrigin: "https://host.example" });
    assert.equal(win.parent.posted.length, 0);
    bridge.ready();
    assert.deepEqual(win.parent.posted, [
      { message: { type: "pragent:ready" }, targetOrigin: "https://host.example" }
    ]);
    bridge.dispose();
  });

  it("delivers init/state only from the parent and supports unsubscribe", () => {
    const bridge = createPanelBridge();
    const inits = [];
    const states = [];
    const offInit = bridge.onInit((init) => inits.push(init));
    const offState = bridge.onState((payload) => states.push(payload));

    const initMessage = {
      type: "pragent:init",
      pluginId: "demo",
      panelId: "main",
      placement: "workbench",
      sessionId: "s1",
      locale: "zh-CN",
      theme: "dark",
      resolvedTheme: "dark",
      hasSession: true,
      isRunning: false,
      cwd: "E:\\work",
      activeMainView: "chat",
      toolTabId: "plugin:demo:main"
    };

    // 非 parent 来源与非法数据应被忽略。
    win.emit({}, initMessage);
    fromParent(null);
    fromParent("noise");

    fromParent(initMessage);
    fromParent({ type: "pragent:state", payload: { count: 2 } });

    const { type: _type, ...expectedInit } = initMessage;
    assert.deepEqual(inits, [expectedInit]);
    assert.deepEqual(states, [{ count: 2 }]);

    offInit();
    offState();
    fromParent(initMessage);
    fromParent({ type: "pragent:state", payload: { count: 3 } });
    assert.equal(inits.length, 1);
    assert.equal(states.length, 1);
    bridge.dispose();
  });
});

describe("panel bridge RPC", () => {
  it("maps call to plugin.call and ignores results from other sources", async () => {
    const bridge = createPanelBridge();
    const pending = bridge.call("getState", { treeId: "t1" }, "session-2");
    const { message, targetOrigin } = lastPosted();
    assert.equal(targetOrigin, "*");
    assert.equal(message.type, "pragent:rpc");
    assert.equal(typeof message.id, "number");
    assert.equal(message.method, "plugin.call");
    assert.deepEqual(message.params, {
      method: "getState",
      params: { treeId: "t1" },
      sessionId: "session-2"
    });

    win.emit({}, { type: "pragent:rpc-result", id: message.id, result: { wrong: true } });
    fromParent({ type: "pragent:rpc-result", id: message.id, result: { trees: [] } });
    assert.deepEqual(await pending, { trees: [] });
    bridge.dispose();
  });

  it("指定来源后忽略错误 origin，同一窗口的多个桥独立配对", async () => {
    const origin = "https://host.example";
    const a = createPanelBridge({ targetOrigin: origin });
    const b = createPanelBridge();
    const first = a.call("a");
    const second = b.call("b");
    const [one, two] = win.parent.posted.map(({ message }) => message);
    win.emit(win.parent, { type: "pragent:rpc-result", id: one.id, result: "错误来源" }, "https://other.example");
    reply(two, 2);
    win.emit(win.parent, { type: "pragent:rpc-result", id: one.id, result: 1 }, origin);
    assert.deepEqual(await Promise.all([first, second]), [1, 2]);
    a.dispose();
    b.dispose();
  });

  it("maps shortcuts to host methods and messages", async () => {
    const bridge = createPanelBridge();

    async function check(promise, method, params) {
      const request = lastPosted().message;
      assert.equal(request.type, "pragent:rpc");
      assert.equal(request.method, method);
      assert.deepEqual(request.params, params);
      reply(request);
      assert.deepEqual(await promise, { ok: true });
    }

    const getInit = bridge.getInit();
    const initRequest = lastPosted().message;
    assert.equal(initRequest.method, "host.getInit");
    assert.deepEqual(initRequest.params, {});
    reply(initRequest, { pluginId: "demo" });
    assert.deepEqual(await getInit, { pluginId: "demo" });

    await check(bridge.sendPrompt("hello"), "session.sendPrompt", { text: "hello" });
    await check(bridge.setMainView("chat"), "shell.setMainView", { view: "chat" });
    await check(bridge.openSettings(), "shell.openSettings", { section: "plugins" });
    await check(bridge.openSettings("models"), "shell.openSettings", { section: "models" });
    await check(bridge.toast("saved", "success"), "shell.toast", {
      text: "saved",
      level: "success"
    });
    await check(bridge.toast("hint"), "shell.toast", { text: "hint", level: "info" });

    bridge.resize(420);
    assert.deepEqual(lastPosted(), {
      message: { type: "pragent:resize", height: 420 },
      targetOrigin: "*"
    });

    bridge.reportError(new Error("boom"));
    assert.deepEqual(lastPosted().message, { type: "pragent:error", message: "boom" });
    bridge.reportError("bad frame");
    assert.deepEqual(lastPosted().message, { type: "pragent:error", message: "bad frame" });
    bridge.dispose();
  });

  it("rejects RPC errors and timeouts", async () => {
    const bridge = createPanelBridge({ timeoutMs: 10 });

    const failing = bridge.call("save");
    const request = lastPosted().message;
    fromParent({ type: "pragent:rpc-error", id: request.id, error: "denied" });
    await assert.rejects(failing, { name: "PanelCallError", code: "RPC_ERROR", method: "plugin.call", message: "denied" });

    await assert.rejects(bridge.call("slow"), {
      code: "TIMEOUT", method: "plugin.call", message: "RPC timeout: plugin.call"
    });
    bridge.dispose();
  });

  it("注入独立窗口，发送失败保留原始异常并释放请求", async () => {
    const channel = createWindowStub();
    const cause = new Error("无法复制数据");
    channel.parent.postMessage = () => { throw cause; };
    const bridge = createPanelBridge({}, channel);
    await assert.rejects(bridge.toast("测试"), error => error instanceof PanelCallError &&
      error.code === "WRITE_FAILED" && error.method === "shell.toast" && error.cause === cause);
    assert.equal(win.listenerCount(), 0);
    bridge.dispose();
  });
});

describe("panel bridge dispose", () => {
  it("removes listener, rejects pending RPC and ignores later traffic", async () => {
    const bridge = createPanelBridge();
    const inits = [];
    bridge.onInit((init) => inits.push(init));

    const pending = bridge.call("slow");
    const postedCount = win.parent.posted.length;
    bridge.dispose();
    await assert.rejects(pending, { code: "CLOSED", method: "plugin.call", message: "Panel bridge disposed" });
    await assert.rejects(bridge.getInit(), { code: "CLOSED", method: "host.getInit" });
    assert.equal(win.listenerCount(), 0);

    bridge.ready();
    bridge.resize(100);
    assert.equal(win.parent.posted.length, postedCount);

    win.emit(win.parent, { type: "pragent:init", pluginId: "x" });
    assert.deepEqual(inits, []);
  });
});
