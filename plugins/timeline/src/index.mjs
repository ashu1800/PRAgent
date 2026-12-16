// PRAgent Timeline service plugin entry point (runtime: "service").

import { runService } from "../../../packages/extension-sdk/src/index.js";
import { effectiveReminderIterations } from "./constants.mjs";
import { createRuntime } from "./runtime.mjs";
import { handleTimelineTool } from "./tools.mjs";
import { handleUiCall } from "./actions.mjs";
import { buildTimelineTurnReminder } from "./reminder.mjs";
import { startReportScheduler } from "./reports.mjs";

let runtime = null;
let stopReports = null;

function getRuntime(ctx) {
  if (!runtime) {
    runtime = createRuntime(ctx.host, {
      log: ctx.log,
      warn: ctx.warn,
      error: ctx.error
    });
    stopReports = startReportScheduler(runtime);
  }
  return runtime;
}

async function beforeTurn(ctx) {
  const rt = getRuntime(ctx);
  const sessionId = typeof ctx.sessionId === "string" ? ctx.sessionId : "";
  if (!sessionId) return {};
  try {
    return await rt.withSessionLock(sessionId, async () => {
      const state = await rt.ensureState(sessionId);
      const settings = await rt.getSettings();
      const stale = rt.getStaleSteps(sessionId);
      const reminder = buildTimelineTurnReminder(
        state.view,
        stale,
        effectiveReminderIterations(settings),
        ctx.includePlanSnapshot === true
      );
      rt.incrementStaleSteps(sessionId);
      return reminder ? { reminder } : {};
    });
  } catch (error) {
    rt.warn(
      "beforeTurn failed:",
      error instanceof Error ? error.message : error
    );
    return {};
  }
}

const toolHandler = (ctx) => handleTimelineTool(getRuntime(ctx), ctx);

const handlers = {
  commands: {},
  tools: {
    timeline_tree: toolHandler,
    timeline_task_create: toolHandler,
    timeline_task_update: toolHandler,
    timeline_pull: toolHandler,
    timeline_read: toolHandler,
    timeline_reply: toolHandler
  },
  hooks: {
    beforeTurn
  },
  ui: {
    call: (ctx) => handleUiCall(getRuntime(ctx), ctx)
  },
  events: {
    onEvent: (ctx) => {
      try {
        getRuntime(ctx).triggerReportCheck();
      } catch {
        // Events must not break the service protocol.
      }
    }
  }
};

const stopScheduler = () => {
  if (stopReports) {
    stopReports();
    stopReports = null;
  }
};

process.stdin.once("close", stopScheduler);
process.once("exit", stopScheduler);

runService(handlers).finally(() => {
  stopScheduler();
  process.stdin.removeListener("close", stopScheduler);
});
