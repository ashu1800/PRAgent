import { HostCallError, runService } from "../../src/index.js";

const mode = process.argv[2] ?? "normal";
let serviceSignal;

function waitAbort(ctx, label) {
  ctx.log(`${label}:start`, ctx.signal instanceof AbortSignal, ctx.signal === serviceSignal, ctx.signal.aborted);
  const data = () => ({
    aborted: ctx.signal.aborted,
    reason: ctx.signal.reason,
    same: ctx.signal === serviceSignal
  });
  if (ctx.signal.aborted) return Promise.resolve(data());
  return new Promise((resolve) => {
    ctx.signal.addEventListener("abort", () => {
      ctx.log(`${label}:abort`, ctx.signal.aborted, ctx.signal.reason);
      resolve(data());
    }, { once: true });
  });
}

await runService({
  async activate(ctx) {
    serviceSignal = ctx.signal;
    ctx.log("activate:start", ctx.signal.aborted);
    if (mode === "delay-activate") {
      await new Promise((resolve) => setTimeout(resolve, 300));
    }
    ctx.log("activate:done", ctx.signal.aborted);
  },
  deactivate(ctx) {
    ctx.log("deactivate", ctx.signal.aborted);
  },
  commands: {
    async wait(ctx) {
      const { aborted, reason, same } = await waitAbort(ctx, `command:${ctx.args || "wait"}`);
      return { data: { aborted, reason, same } };
    },
    queued(ctx) {
      ctx.log("queued:start", ctx.signal.aborted);
      return { data: { aborted: ctx.signal.aborted } };
    },
    signal(ctx) {
      return {
        data: {
          hasSignal: ctx.signal instanceof AbortSignal,
          same: ctx.signal === serviceSignal,
          aborted: ctx.signal.aborted,
          serviceAborted: serviceSignal.aborted
        }
      };
    },
    async pendingHost(ctx) {
      try {
        await ctx.host.settings.get();
        return { data: { unexpected: true } };
      } catch (error) {
        return {
          data: {
            closed: error instanceof HostCallError,
            code: error.code,
            signalAborted: ctx.signal.aborted,
            serviceAborted: serviceSignal.aborted
          }
        };
      }
    },
    async roundtrip(ctx) {
      ctx.log("roundtrip:start");
      const settings = await ctx.host.settings.get();
      ctx.log("roundtrip:host", JSON.stringify(settings), ctx.signal.aborted, ctx.signal.reason);
      return { data: { settings, aborted: ctx.signal.aborted, reason: ctx.signal.reason } };
    },
    stuck(ctx) {
      ctx.log("stuck:start", ctx.signal === serviceSignal, ctx.signal.aborted);
      return new Promise(() => {
        ctx.signal.addEventListener("abort", () => ctx.log("stuck:abort", ctx.signal.aborted), { once: true });
      });
    }
  },
  tools: {
    async wait(ctx) {
      const { aborted, reason, same } = await waitAbort(ctx, "tool:wait");
      return { text: "wait", details: { aborted, reason, same } };
    },
    signal(ctx) {
      return {
        text: "ok",
        details: {
          hasSignal: ctx.signal instanceof AbortSignal,
          same: ctx.signal === serviceSignal,
          aborted: ctx.signal.aborted
        }
      };
    }
  },
  hooks: {
    async beforeTurn(ctx) {
      const { aborted, reason, same } = await waitAbort(ctx, "hook:beforeTurn");
      return { reminder: JSON.stringify({ aborted, reason, same }) };
    }
  },
  ui: {
    async call(ctx) {
      if (ctx.method === "signal") {
        return {
          hasSignal: ctx.signal instanceof AbortSignal,
          same: ctx.signal === serviceSignal,
          aborted: ctx.signal.aborted
        };
      }
      const { aborted, reason, same } = await waitAbort(ctx, `ui:${ctx.method}`);
      return { aborted, reason, same };
    }
  },
  events: {
    onEvent(ctx) {
      ctx.log("event", ctx.event, ctx.signal === serviceSignal, ctx.signal.aborted);
    }
  }
});
