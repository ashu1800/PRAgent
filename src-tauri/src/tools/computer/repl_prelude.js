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

  // 独立保存原始目标，不信任脚本修改过的 index/center/bounds，也不缓存输入框的值。
  let references = new WeakMap();
  let snapshots = new WeakMap();

  function remember(app, controls, full, filters) {
    const index = full ? new Map() : null;
    let i = 0;
    for (const c of controls || []) {
      const ref = {
        window: app.token, index: c.index, role: c.role, treeItem: c.treeItem, name: c.name, id: c.id,
        path: c.path && c.path.slice(), bounds: c.bounds && Object.assign({}, c.bounds),
        secure: c.secure === true, canRelocate: c.canRelocate === true,
        identityTruncated: c.identityTruncated === true,
        recheckId: !!(filters && filters[i].reference),
      };
      i++;
      references.set(c, ref);
      if (index) index.set(c.index, ref);
    }
    if (index) snapshots.set(app, index);
    return controls;
  }

  function inspect(app) {
    snapshots.delete(app);
    const ax = rpc("inspect", { window: app.token });
    remember(app, ax.controls, true);
    return ax;
  }

  function selector(filter, app) {
    const f = filter || {};
    let within;
    if (f.within !== undefined) {
      within = references.get(f.within);
      if (!within || !app || within.window !== app.token) {
        throw new Error("STALE_TARGET: within requires a current parent control from this window");
      }
    }
    return { role: f.role, name: f.name, id: f.id, text: f.text, exact: f.exact, within };
  }

  function waitOptions(opts) {
    const o = opts || {};
    function ms(key, fallback) {
      const n = o[key] === undefined ? fallback : o[key];
      if (!Number.isSafeInteger(n) || n < 0) throw new Error("INVALID_SELECTOR: invalid " + key);
      return n;
    }
    const timeoutMs = Math.min(Math.max(ms("timeoutMs", 10000), 100), 60000);
    const intervalMs = Math.min(Math.max(ms("intervalMs", 250), 50), 2000);
    const stableMs = ms("stableMs", 0);
    if (stableMs >= timeoutMs) throw new Error("INVALID_SELECTOR: stableMs must be shorter than timeoutMs");
    return { timeoutMs, intervalMs, stableMs };
  }

  function waitCondition(app, filter) {
    if (!filter || typeof filter !== "object" || Array.isArray(filter)) {
      throw new Error("INVALID_SELECTOR: expected a selector or {control: original}");
    }
    const state = { enabled: filter.enabled, valueEquals: filter.valueEquals };
    if ("enabled" in filter && typeof state.enabled !== "boolean") throw new Error("INVALID_SELECTOR: enabled must be boolean");
    if ("valueEquals" in filter && typeof state.valueEquals !== "string") throw new Error("INVALID_SELECTOR: valueEquals must be a string");
    if ("control" in filter) {
      const reference = references.get(filter.control);
      if (!reference || reference.window !== app.token) throw new Error("STALE_TARGET: use an original control from this window");
      if (["role", "name", "id", "text", "exact"].some(key => key in filter)) {
        throw new Error("INVALID_SELECTOR: wait for a control or a selector, not both");
      }
      return { reference, ...state };
    }
    if ("index" in filter || "bounds" in filter || "center" in filter || references.has(filter)) {
      throw new Error("STALE_TARGET: use {control: original} to refresh a control");
    }
    return { ...selector(filter, app), ...state };
  }

  // 不在查询和动作之间传递裸坐标：Rust 持有输入锁时才进行最终定位。
  function pointArgs(app, target, end) {
    let reference;
    if (typeof target === "number") {
      const index = snapshots.get(app);
      reference = index && index.get(target);
    } else if (target && typeof target === "object") {
      reference = references.get(target);
      if (!reference && !("index" in target || "bounds" in target || "center" in target)) {
        if ("control" in target || "valueEquals" in target) {
          throw new Error("INVALID_TARGET: pass the control returned by waitFor, not a wait condition");
        }
        const [x, y] = Array.isArray(target) ? target : [target.x, target.y];
        if (Number.isFinite(x) && Number.isFinite(y)) {
          return end ? { toX: Math.round(x), toY: Math.round(y) } : { x: Math.round(x), y: Math.round(y) };
        }
        const spec = { selector: selector(target, app) };
        return end ? { toTarget: spec } : { target: spec };
      }
    }
    if (!reference || reference.window !== app.token) {
      throw new Error("STALE_TARGET: use a current index or an original control from this window; read again.");
    }
    return end ? { toTarget: { reference } } : { target: { reference } };
  }

  class AppHandle {
    constructor(info) {
      this._update(info);
      if (info.supportsClickAndWait === true) {
        this.clickAndWait = async (target, status, opts) => {
          if (typeof status !== "string" || !status.trim()) throw new Error("INVALID_SELECTOR: expected status text");
          const args = pointArgs(this, target);
          if (!args.target) throw new Error("INVALID_TARGET: clickAndWait requires a control, not coordinates");
          const wait = waitOptions(opts);
          const name = status.trim();
          const token = this.token;
          const receipt = rpc("invoke_for_status", { window: token, target: args.target, status: name, mode: opts && opts.mode });
          // 提交后只重新查询，超时、歧义或切窗均不能解释成操作没有发生。
          try {
            const label = await this.waitFor({ role: "text", name, exact: true }, wait);
            if (label.secure || this.token !== token) throw new Error("unverified window or label");
            return { ...receipt, statusObserved: true };
          } catch (_) {
            throw new Error("OUTCOME_UNKNOWN: click submitted but new status not confirmed. Inspect the result; do not repeat automatically.");
          }
        };
      }
      if (info.supportsSetExpanded === true) {
        this.setExpanded = async (target, expanded, opts) => {
          if (typeof expanded !== "boolean") throw new Error("setExpanded requires a boolean");
          const args = pointArgs(this, target);
          if (!args.target) throw new Error("INVALID_TARGET: setExpanded requires a tree item, not coordinates");
          return rpc("set_expanded", { window: this.token, target: args.target, expanded, mode: opts && opts.mode });
        };
      }
      if (info.supportsScrollIntoView === true) {
        this.scrollIntoView = async (target, opts) => {
          const args = pointArgs(this, target);
          if (!args.target) throw new Error("INVALID_TARGET: scrollIntoView requires a control, not coordinates");
          return rpc("scroll_into_view", { window: this.token, target: args.target, mode: opts && opts.mode });
        };
      }
      if (info.supportsSelectOption === true) {
        this.selectOption = async (target, label, opts) => {
          if (typeof label !== "string" || !label.trim() || label.includes("\0")) {
            throw new Error("INVALID_SELECTOR: expected a non-empty option label");
          }
          const args = pointArgs(this, target);
          if (!args.target) throw new Error("INVALID_TARGET: selectOption requires a list or combobox, not coordinates");
          return rpc("select_option", { window: this.token, target: args.target, label, mode: opts && opts.mode });
        };
      }
      if (info.supportsSetChecked === true) {
        this.setChecked = async (target, checked, opts) => {
          if (typeof checked !== "boolean") throw new Error("setChecked requires a boolean");
          const args = pointArgs(this, target);
          if (!args.target) throw new Error("setChecked requires a control, not coordinates");
          return rpc("set_checked", { window: this.token, target: args.target, checked, mode: opts && opts.mode });
        };
      }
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
      return inspect(this);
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
        out.ax = inspect(this);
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
      if (filter && typeof filter === "object" && ("control" in filter || "valueEquals" in filter)) {
        throw new Error("INVALID_SELECTOR: use waitFor or waitForAll for conditions");
      }
      const hits = rpc("query", { window: this.token, ...selector(filter, this), limit: filter && filter.limit });
      return remember(this, hits, false);
    }

    async click(target, opts) {
      const o = opts || {};
      return rpc("click", {
        window: this.token,
        ...pointArgs(this, target),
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
      return rpc("move_mouse", { window: this.token, ...pointArgs(this, target), mode: opts && opts.mode });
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
      return rpc("drag", {
        window: this.token,
        ...pointArgs(this, from),
        ...pointArgs(this, to, true),
        button: o.button || "left",
        mode: o.mode,
      });
    }

    async scroll(target, deltaY, opts) {
      const o = opts || {};
      return rpc("scroll", {
        window: this.token,
        ...pointArgs(this, target),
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
      return rpc("set_value", {
        window: this.token,
        ...pointArgs(this, target),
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

    async waitFor(filter, opts) {
      return (await this.waitForAll([filter], opts))[0];
    }

    async waitForAll(filters, opts) {
      if (!Array.isArray(filters) || !filters.length || filters.length > 16) {
        throw new Error("INVALID_SELECTOR: waitForAll requires 1-16 selectors");
      }
      const window = this.token;
      const wait = waitOptions(opts);
      const conditions = Array.from(filters, filter => waitCondition(this, filter));
      const hits = rpc("query", { window, filters: conditions, wait });
      if (window !== this.token || hits.length !== conditions.length) throw new Error("STALE_TARGET: wait result changed");
      return remember(this, hits, false, conditions);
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
      references = new WeakMap();
      snapshots = new WeakMap();
      return rpcAsync("wait_for_user", { message: String(message || "请完成当前步骤后继续") });
    },
  };
})();
