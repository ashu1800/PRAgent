import { runExtension } from "../../src/index.js";

await runExtension({
  commands: {
    async greet({ command, args, inputs, log }) {
      log("greet handled");
      return {
        message: `hello ${args}`,
        prompt: `prompt:${inputs.name ?? ""}`,
        data: { command, args, inputs: { ...inputs } }
      };
    },
    async boom() {
      const error = new Error("secret-token-must-not-leak");
      error.stack = "SECRET_STACK_FRAME";
      throw error;
    },
    async invalid() {
      return { prompt: 123 };
    },
    async circular() {
      const data = {};
      data.self = data;
      return { data };
    },
    async big() {
      return { message: "x".repeat(70 * 1024) };
    },
    async hugeData() {
      return { data: "x".repeat(2 * 1024 * 1024) };
    },
    async unicode({ args }) {
      switch (args) {
        case "message": return { message: "\uD800" };
        case "prompt": return { prompt: "\uDC00" };
        case "value": return { data: ["\uD800"] };
        case "key": return { data: { "\uDC00": "value" } };
        default: return { message: "🙂", prompt: "𠮷", data: { "🙂": "𠮷" } };
      }
    },
    async empty() {
      return undefined;
    }
  }
});
