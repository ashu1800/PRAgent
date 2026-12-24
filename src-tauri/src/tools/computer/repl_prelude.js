(function () {
  function formatError(v) {
    const head = (v.name || "Error") + (v.message ? ": " + v.message : "");
    if (!v.stack) return head;
    return v.stack.indexOf(head) === 0 ? v.stack : head + "\n" + v.stack;
  }

  function formatArg(v) {
    if (typeof v === "string") return v;
    if (v === undefined) return "undefined";
    if (v === null) return "null";
    if (v instanceof Error) return formatError(v);
    try {
      return JSON.stringify(v);
    } catch (_) {
      return String(v);
    }
  }

  globalThis.__cua_logs = [];
  globalThis.console = {
    log: function () {
      globalThis.__cua_logs.push(Array.prototype.slice.call(arguments).map(formatArg).join(" "));
    },
    info: function () {
      globalThis.__cua_logs.push(Array.prototype.slice.call(arguments).map(formatArg).join(" "));
    },
    warn: function () {
      globalThis.__cua_logs.push("[warn] " + Array.prototype.slice.call(arguments).map(formatArg).join(" "));
    },
    error: function () {
      globalThis.__cua_logs.push("[error] " + Array.prototype.slice.call(arguments).map(formatArg).join(" "));
    },
  };

  function rpc(method, params) {
    const raw = globalThis.__cua_rpc(method, JSON.stringify(params || {}));
    const parsed = JSON.parse(raw);
    if (!parsed.ok) {
      throw new Error(parsed.error || ("cua." + method + " failed"));
    }
    return parsed.data;
  }

  function rpcAsync(method, params) {
    return Promise.resolve().then(function () {
      return rpc(method, params);
    });
  }

  function centerOfBounds(b) {
    if (!b || typeof b.x !== "number" || typeof b.y !== "number") return null;
    const w = typeof b.width === "number" ? b.width : 0;
    const h = typeof b.height === "number" ? b.height : 0;
    return [Math.round(b.x + w / 2), Math.round(b.y + h / 2)];
  }

  function resolvePoint(app, target) {
    if (Array.isArray(target) && target.length >= 2) {
      return [Math.round(target[0]), Math.round(target[1])];
    }
    if (typeof target === "number") {
      const ax = app._lastAX || rpc("inspect", { window: app.token });
      app._lastAX = ax;
      const list = (ax && ax.controls) || [];
      const found = list.find(function (c) { return c.index === target; });
      if (!found || !found.bounds) {
        throw new Error("Control index " + target + " not found or has no bounds");
      }
      return centerOfBounds(found.bounds);
    }
    if (target && typeof target === "object") {
      if (typeof target.x === "number" && typeof target.y === "number") {
        return [Math.round(target.x), Math.round(target.y)];
      }
      if (target.center && typeof target.center.x === "number" && typeof target.center.y === "number") {
        return [Math.round(target.center.x), Math.round(target.center.y)];
      }
      if (target.bounds) {
        const c = centerOfBounds(target.bounds);
        if (c) return c;
      }
      if (target.role || target.name || target.id || target.text) {
        const hits = rpc("query", {
          window: app.token,
          role: target.role,
          name: target.name,
          id: target.id,
          text: target.text,
          limit: 5,
        });
        if (!hits || !hits.length) {
          throw new Error("No UI element matched selector: " + JSON.stringify(target));
        }
        const first = hits[0];
        if (first.center) return [Math.round(first.center.x), Math.round(first.center.y)];
        if (first.bounds) return centerOfBounds(first.bounds);
        throw new Error("Matched element has no screen bounds: " + JSON.stringify(first));
      }
    }
    throw new Error("Invalid target: pass [x, y], { x, y }, control object, selector { role/name/id/text }, or numeric index");
  }

  class AppHandle {
    constructor(info) {
      this._update(info);
      this._lastAX = null;
    }

    _update(info) {
      this.info = info;
      this.token = info.window;
      this.window = info.window;
      this.title = info.title || "";
      this.process = info.process || "";
      this.pid = info.pid || 0;
      this.bounds = info.bounds || null;
      this.minimized = Boolean(info.minimized);
      this.foreground = Boolean(info.foreground);
    }

    async refresh() {
      const info = rpc("window_info", { window: this.token });
      this._update(info);
      return this.info;
    }

    async activate() {
      const data = rpc("window_action", { window: this.token, action: "activate" });
      if (data.bounds) this.bounds = data.bounds;
      this.minimized = false;
      this.foreground = true;
      return data;
    }

    async restore() {
      const data = rpc("window_action", { window: this.token, action: "restore" });
      if (data.bounds) this.bounds = data.bounds;
      this.minimized = false;
      return data;
    }

    async minimize() {
      const data = rpc("window_action", { window: this.token, action: "minimize" });
      this.minimized = true;
      this.foreground = false;
      return data;
    }

    async maximize() {
      const data = rpc("window_action", { window: this.token, action: "maximize" });
      if (data.bounds) this.bounds = data.bounds;
      this.minimized = false;
      return data;
    }

    async close() {
      return rpc("window_action", { window: this.token, action: "close" });
    }

    async getAXState() {
      const ax = rpc("inspect", { window: this.token });
      this._lastAX = ax;
      return ax;
    }

    async getScreenshot() {
      return rpc("screenshot", { window: this.token });
    }

    async getState(opts) {
      const o = opts || {};
      const includeText = o.includeText !== false;
      const includeScreenshot = o.includeScreenshot !== false;
      const out = { window: this.token, info: this.info };
      if (includeText) {
        const ax = rpc("inspect", { window: this.token });
        this._lastAX = ax;
        out.ax = ax;
      }
      if (includeScreenshot) {
        out.screenshot = rpc("screenshot", { window: this.token });
      }
      return out;
    }

    async getAXStateAndScreenshot() {
      return this.getState({ includeText: true, includeScreenshot: true });
    }

    async query(filter) {
      const f = filter || {};
      return rpc("query", {
        window: this.token,
        role: f.role,
        name: f.name,
        id: f.id,
        text: f.text,
        limit: f.limit,
      });
    }

    async click(target, opts) {
      const o = opts || {};
      const pt = resolvePoint(this, target);
      return rpc("click", {
        window: this.token,
        x: pt[0],
        y: pt[1],
        button: o.button || "left",
        count: o.count || 1,
        mode: o.mode,
      });
    }

    async doubleClick(target, opts) {
      return this.click(target, Object.assign({}, opts, { button: "left", count: 2 }));
    }

    async rightClick(target, opts) {
      return this.click(target, Object.assign({}, opts, { button: "right", count: 1 }));
    }

    async hover(target, opts) {
      const pt = resolvePoint(this, target);
      return this.moveMouse(pt[0], pt[1], opts);
    }

    async moveMouse(x, y) {
      return rpc("move_mouse", {
        window: this.token,
        x: Math.round(x),
        y: Math.round(y),
      });
    }

    async drag(from, to, opts) {
      const o = opts || {};
      const a = resolvePoint(this, from);
      const b = resolvePoint(this, to);
      return rpc("drag", {
        window: this.token,
        x: a[0],
        y: a[1],
        toX: b[0],
        toY: b[1],
        button: o.button || "left",
        mode: o.mode,
      });
    }

    async scroll(target, deltaY, opts) {
      const o = opts || {};
      const pt = resolvePoint(this, target);
      return rpc("scroll", {
        window: this.token,
        x: pt[0],
        y: pt[1],
        deltaY: Math.round(deltaY || 0),
        deltaX: Math.round(o.deltaX || 0),
        mode: o.mode,
      });
    }

    async typeText(text, target, opts) {
      const o = opts || {};
      if (target !== undefined && target !== null) {
        await this.click(target, { mode: o.mode });
        rpc("sleep", { ms: 60 });
      }
      return rpc("type_text", {
        window: this.token,
        text: String(text),
        method: o.method || "auto",
        mode: o.mode,
      });
    }

    async setValue(target, value, opts) {
      const o = opts || {};
      const pt = resolvePoint(this, target);
      return rpc("set_value", {
        window: this.token,
        x: pt[0],
        y: pt[1],
        value: String(value),
        mode: o.mode,
      });
    }

    async pressKey(key, opts) {
      const o = opts || {};
      return rpc("hotkey", {
        window: this.token,
        keys: String(key).split("+").map(function (s) { return s.trim(); }).filter(Boolean),
        mode: o.mode,
      });
    }

    async hotkey(keys, opts) {
      const o = opts || {};
      const list = Array.isArray(keys)
        ? keys.map(String)
        : String(keys).split("+").map(function (s) { return s.trim(); }).filter(Boolean);
      return rpc("hotkey", {
        window: this.token,
        keys: list,
        mode: o.mode,
      });
    }

    async waitFor(selector, opts) {
      const o = opts || {};
      const timeoutMs = Math.min(Math.max(o.timeoutMs || 10000, 100), 60000);
      const intervalMs = Math.min(Math.max(o.intervalMs || 250, 50), 2000);
      const start = Date.now();
      while (true) {
        const hits = rpc("query", {
          window: this.token,
          role: selector && selector.role,
          name: selector && selector.name,
          id: selector && selector.id,
          text: selector && selector.text,
          limit: 5,
        });
        if (hits && hits.length > 0) return hits[0];
        if (Date.now() - start >= timeoutMs) {
          throw new Error("Timed out waiting for element: " + JSON.stringify(selector));
        }
        rpc("sleep", { ms: intervalMs });
      }
    }

    async waitForWindowClose(timeoutMs) {
      const limit = Math.min(Math.max(timeoutMs || 10000, 100), 60000);
      const start = Date.now();
      while (Date.now() - start < limit) {
        try {
          rpc("window_info", { window: this.token });
        } catch (_) {
          return true;
        }
        rpc("sleep", { ms: 200 });
      }
      return false;
    }
  }

  globalThis.__cua_serialize = function (value) {
    if (value === undefined) return "undefined";
    if (typeof value === "string") return value;
    if (value instanceof Error) return formatError(value);
    try {
      return JSON.stringify(value, null, 2);
    } catch (_) {
      return String(value);
    }
  };

  globalThis.cua = {
    checkPermissions: function () {
      return rpcAsync("check_permissions", {});
    },
    openPermissionSettings: function (kind) {
      return rpcAsync("open_permission_settings", { kind: String(kind || "accessibility") });
    },
    listApps: function (query) {
      return rpcAsync("list_apps", { query: query || "" });
    },
    launchApp: function (app, opts) {
      const o = opts || {};
      return rpcAsync("launch_app", {
        app: String(app),
        args: o.args,
        waitMs: o.waitMs,
        activate: o.activate !== false,
      });
    },
    openUrl: function (url) {
      return rpcAsync("open_url", { url: String(url) });
    },
    listWindows: function (opts) {
      const o = opts || {};
      return rpcAsync("list_windows", {
        includeMinimized: o.includeMinimized !== false,
        query: o.query || "",
      });
    },
    getApp: function (identifier) {
      return rpcAsync("get_app", { identifier: identifier }).then(function (info) {
        return new AppHandle(info);
      });
    },
    getState: function () {
      return rpcAsync("get_state", {});
    },
    getScreenScreenshot: function () {
      return rpcAsync("screen_screenshot", {});
    },
    listBrowserTabs: function (port) {
      return rpcAsync("browser_tabs", { port: port || 9222 });
    },
    openBrowserTab: function (url, port) {
      return rpcAsync("browser_open_tab", { url: String(url), port: port || 9222 });
    },
    activateBrowserTab: function (tabId, port) {
      return rpcAsync("browser_activate_tab", { id: String(tabId), port: port || 9222 });
    },
    closeBrowserTab: function (tabId, port) {
      return rpcAsync("browser_close_tab", { id: String(tabId), port: port || 9222 });
    },
    screenClick: function (x, y, opts) {
      const o = opts || {};
      return rpcAsync("screen_click", {
        x: Math.round(x),
        y: Math.round(y),
        button: o.button || "left",
        count: o.count || 1,
        coordSpace: o.coordSpace || "auto",
      });
    },
    screenDoubleClick: function (x, y, opts) {
      const o = opts || {};
      return rpcAsync("screen_click", {
        x: Math.round(x),
        y: Math.round(y),
        button: "left",
        count: 2,
        coordSpace: o.coordSpace || "auto",
      });
    },
    screenRightClick: function (x, y, opts) {
      const o = opts || {};
      return rpcAsync("screen_click", {
        x: Math.round(x),
        y: Math.round(y),
        button: "right",
        count: 1,
        coordSpace: o.coordSpace || "auto",
      });
    },
    screenMoveMouse: function (x, y, opts) {
      const o = opts || {};
      return rpcAsync("screen_move_mouse", {
        x: Math.round(x),
        y: Math.round(y),
        coordSpace: o.coordSpace || "auto",
      });
    },
    screenDrag: function (from, to, opts) {
      const o = opts || {};
      return rpcAsync("screen_drag", {
        x: Math.round(from[0]),
        y: Math.round(from[1]),
        toX: Math.round(to[0]),
        toY: Math.round(to[1]),
        button: o.button || "left",
        coordSpace: o.coordSpace || "auto",
      });
    },
    screenScroll: function (x, y, deltaY, deltaX, opts) {
      const o = opts || {};
      return rpcAsync("screen_scroll", {
        x: Math.round(x),
        y: Math.round(y),
        deltaY: Math.round(deltaY || 0),
        deltaX: Math.round(deltaX || 0),
        coordSpace: o.coordSpace || "auto",
      });
    },
    screenType: function (text, opts) {
      const o = opts || {};
      return rpcAsync("screen_type", {
        text: String(text),
        method: o.method || "auto",
      });
    },
    screenKey: function (key) {
      return rpcAsync("screen_hotkey", {
        keys: String(key).split("+").map(function (s) { return s.trim(); }).filter(Boolean),
      });
    },
    screenHotkey: function (keys) {
      const list = Array.isArray(keys)
        ? keys.map(String)
        : String(keys).split("+").map(function (s) { return s.trim(); }).filter(Boolean);
      return rpcAsync("screen_hotkey", { keys: list });
    },
    readClipboard: function () {
      return rpcAsync("clipboard_read", {});
    },
    writeClipboard: function (text) {
      return rpcAsync("clipboard_write", { text: String(text) });
    },
    sleep: function (ms) {
      return rpcAsync("sleep", { ms: Math.min(Math.max(ms || 0, 0), 30000) });
    },
    waitForUser: function (message) {
      return rpcAsync("wait_for_user", { message: String(message || "请完成当前步骤后继续") });
    },
  };
})();
