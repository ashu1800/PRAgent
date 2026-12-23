// PRAgent Custom instructions service plugin entry point (runtime: "service").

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
  hooks: {
    requestContext: (ctx) => getRuntime(ctx).requestContext(ctx)
  },
  ui: {
    call: (ctx) => getRuntime(ctx).handleUiCall(ctx)
  }
};

runService(handlers);
