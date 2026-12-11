import { runExtension } from "../../src/index.js";

await runExtension(async ({ args, inputs }) => ({
  message: `function:${args}`,
  data: { name: inputs.name ?? null }
}));
