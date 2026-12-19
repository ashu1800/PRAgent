import { HostCallError, runService } from "../../src/index.js";

const mode = process.argv[2] ?? "normal";
let activationCount = 0;
let deactivationCount = 0;

const handlers = {
  async activate(ctx) {
    activationCount++;
    ctx.log("activate", activationCount, ctx.signal instanceof AbortSignal, ctx.signal.aborted);
    if (mode === "activate-fail") throw new Error("secret-activation-detail");
    if (mode === "activate-host") {
      const settings = await ctx.host.settings.get();
      ctx.log("activate:host", JSON.stringify(settings));
    }
    ctx.log("activate:done", activationCount, ctx.signal.aborted);
  },
  deactivate(ctx) {
    deactivationCount++;
    ctx.log("deactivate", deactivationCount, ctx.signal.aborted);
    if (mode === "deactivate-fail") throw new Error("secret-deactivation-detail");
    if (mode === "deactivate-async") {
      return new Promise((resolve) => {
        setTimeout(() => {
          ctx.log("deactivate:async-done");
          resolve();
        }, 30);
      });
    }
  },
  commands: {
    status: (ctx) => ({
      message: "ok",
      data: { activationCount, deactivationCount, aborted: ctx.signal.aborted }
    }),
    stuck: (ctx) => new Promise(() => {
      ctx.signal.addEventListener("abort", () => ctx.log("handler:aborted"));
    }),
    pendingHost: async (ctx) => {
      try {
        await ctx.host.settings.get();
        return { message: "unexpected" };
      } catch (error) {
        return {
          data: {
            closed: error instanceof HostCallError,
            code: error.code,
            method: error.method,
            aborted: ctx.signal.aborted
          }
        };
      }
    }
  }
};

if (mode === "invalid-activate") handlers.activate = 42;
if (mode === "invalid-deactivate") handlers.deactivate = null;

await runService(handlers);
