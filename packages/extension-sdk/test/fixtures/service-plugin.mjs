import { HostCallError, LIMITS, PluginError, runService } from "../../src/index.js";

const events = [];

await runService({
  commands: {
    ping: async ({ args }) => ({ message: `pong:${args}` }),
    inputs: ({ inputs, commandId }) => ({
      data: { commandId, inputs, frozen: Object.isFrozen(inputs), plain: Object.getPrototypeOf(inputs) === null }
    }),
    boom: () => { throw new Error("secret-token-must-not-leak"); },
    large: () => ({ data: "x".repeat(LIMITS.serviceLineBytes) })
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
    }),
    requestContext: async ({ runId, isSubagent }) => ({
      systemPrompt: `ctx:${isSubagent}`,
      reminder: `ctxrem:${runId ?? ""}`
    }),
    afterStep: async ({ toolCalls, hasText }) =>
      !hasText && toolCalls.some((call) => call.name === "bash")
        ? { blockTools: { message: "blocked:bash" } }
        : {}
  },
  ui: {
    async call({ method, params, host }) {
      if (method === "events") return events;
      if (method === "fail") throw new PluginError("请先选择会话");
      if (method === "settings") {
        try {
          return await host.settings.get();
        } catch (error) {
          if (!(error instanceof HostCallError)) throw error;
          return { method: error.method, code: error.code };
        }
      }
      return { method, params };
    }
  },
  events: {
    onEvent: ({ event }) => { events.push(event); }
  }
}, process.argv[2] ? { hostCallTimeoutMs: Number(process.argv[2]) } : {});
