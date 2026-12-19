import { runService } from "../../src/index.js";

await runService({
  commands: {
    config: ({ config }) => ({
      data: {
        config: { ...config },
        frozen: Object.isFrozen(config),
        plain: Object.getPrototypeOf(config) === null
      }
    })
  },
  ui: {
    async call({ host, method, params }) {
      try {
        if (method === "get") return { ok: await host.config.get() };
        if (method === "update") return { ok: await host.config.update(params) };
        if (method === "reset") return { ok: await host.config.reset() };
        if (method === "settings") return { ok: await host.settings.get() };
        return { method, params };
      } catch (error) {
        return {
          error: {
            name: error.name,
            code: error.code,
            method: error.method,
            message: error.message
          }
        };
      }
    }
  }
});
