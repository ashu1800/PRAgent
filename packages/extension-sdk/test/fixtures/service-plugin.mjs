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
    call: async ({ method, params }) => ({ method, params })
  },
  events: {
    onEvent: async () => {}
  }
});
