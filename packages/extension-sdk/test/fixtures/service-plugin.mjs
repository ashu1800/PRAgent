import { runService } from "../../src/index.js";

await runService({
  commands: {
    ping: async ({ args }) => ({ message: `pong:${args}` })
  },
  tools: {
    echo: async ({ arguments: args, sessionId, host }) => {
      const info = sessionId ? await host.session.info(sessionId) : null;
      return {
        content: [{ type: "text", text: JSON.stringify({ args, sessionId, info }) }],
        details: { ok: true }
      };
    }
  },
  hooks: {
    beforeTurn: async ({ sessionId, includePlanSnapshot }) => ({
      reminder: `turn:${sessionId ?? ""}:${includePlanSnapshot}`
    })
  },
  ui: {
    call: async ({ method, params }) => ({ method, params })
  },
  events: {
    onEvent: async () => {}
  }
});
