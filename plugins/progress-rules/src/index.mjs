// PRAgent Progress rules service plugin entry point (runtime: "service").

import { runService } from "../../../packages/extension-sdk/src/index.js";
import { createRuntime } from "./runtime.mjs";

let runtime = null;

function getRuntime(ctx) {
  if (!runtime) {
    runtime = createRuntime(ctx.host, {
      log: ctx.log,
      warn: ctx.warn,
      error: ctx.error
    });
  }
  return runtime;
}

const handlers = {
  commands: {},
  tools: {},
  hooks: {
    requestContext: (ctx) => getRuntime(ctx).requestContext(ctx),
    afterStep: (ctx) => getRuntime(ctx).afterStep(ctx)
  },
  ui: {
    call: (ctx) => getRuntime(ctx).handleUiCall(ctx)
  },
  events: {
    onEvent: (ctx) => {
      try {
        getRuntime(ctx).handleEvent(ctx);
      } catch {
        // Events must not break the service protocol.
      }
    }
  }
};

runService(handlers);
