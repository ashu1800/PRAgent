// Shared constants and prompt text for the Timeline service plugin.

export const MINUTE_MS = 60_000;
export const HISTORY_MS = 7 * 24 * 60 * MINUTE_MS;
export const CONTROL_WAIT_MS = 2 * MINUTE_MS;
export const MAX_ANNOTATIONS = 512;
export const DEFAULT_MAX_TASKS = 500;
export const DEFAULT_MAX_TREES = 30;
export const DEFAULT_REMINDER_ITERATIONS = 24;
export const DEFAULT_INTERVAL_MS = 15 * 60_000;
export const DEFAULT_ROLLUP_FACTORS = [4, 4];
export const DEFAULT_REPORT_MAX_TOKENS = 4096;
export const CHECKPOINT_BYTES = 2 * 1024 * 1024;

export const DEFAULT_TASK_PROMPT =
  "Use short, outcome-based titles. Break deliverables into checkable child actions. State the result or blocker in note. Use details for evidence, limits, and the effect on the goal. Explain unfamiliar names and what meaningful measurements show. Include counts only when they answer the user's question.";
export const DEFAULT_SUMMARY_PROMPT =
  "Focus on what changed and why it matters to the user's goal. Lead with a concrete result or finding. Add useful evidence, consequences, and remaining gaps when the record supports them.";

export const REPORT_STYLE = `Write a report only. Use ASD-STE100 clarity principles in the required language: plain words, active voice, and self-contained sentences. Name the affected capability or problem, the result, and its impact on the goal. Distinguish verified outcomes, findings from inspection, claims, and plans. Use only supported facts.
State what the work found or changed. For example, write "Import can erase saved notes without confirmation." Give counts only when they answer the user's question, and explain what they measure. Use names a reader can understand without the conversation. Omit internal identifiers, jargon, metaphors, and irrelevant implementation details.
Return only JSON: {"progress":["<result and impact>","<evidence>","<remaining gap or decided next step>"],"uncertainties":[],"userActions":[]}. Use 1–4 progress items, normally 3–4 when supported. Make the first item a standalone preview. Use later items for evidence, limits, or a decided next step. Preserve distinct findings in rollups and merge repeated results.
Each item is plain text on one line, at most 320 characters, or 160 for Chinese or Japanese. List up to two evidenced unresolved decisions in uncertainties. Label recommendations as proposals. List up to two useful actions the user can take in parallel now in userActions. Omit routine approvals and the agent's own work. Use empty arrays for groups with no applicable items.`;

export const TIMELINE_PLANNING_INSTRUCTIONS = `## Task planning with Timeline

By default, handle small, self-contained requests directly without a task tree or team task board. For example, answer a question, fix a localized bug, or make a small UI change and run its targeted checks yourself. Inspecting code, editing, and verifying are normal parts of one change, not separate deliverables. If the scope is unclear, inspect first and decide after you have evidence.

Use a task tree when the user asks for one or the work calls for tracking multiple substantial deliverables, dependencies, or coordination across agents or turns. Reuse the goal's tree when one exists; otherwise start one with timeline_tree. Group work by deliverable and split large steps into checkable child tasks. Create tasks with timeline_task_create and update them with timeline_task_update at meaningful checkpoints; revise the tree as scope changes. Preserve completed work.

timeline_task_create only adds new ids and every item MUST include \`title\` (\`description\` alone cannot replace \`title\`). timeline_task_update only patches existing ids: update \`status\`/\`done\` ONLY on leaves—never include parent/group IDs to report progress (their progress updates automatically from children; only pass \`status="retired"\` with \`subtree=true\` on a group to drop that branch), and ANY change to \`status\`, \`done\`, \`parent\`, or \`weight\` MUST include a non-empty \`note\` (e.g. \`{"id":"leaf-1","done":[1,1],"note":"Finished X"}\`; if only \`details\` is given, its first sentence becomes the note).

Before a final answer on planned work, save progress and call timeline_pull for that goal. Continue eligible work in scope and repeat the check. Recheck blocked dependencies once and record remaining blockers. Resume paused work only at the user's request.

Own the shared tree. Save tasks before delegating. Include "Timeline: tree=<id>; tasks=<ids>", scope, and completion criteria in assignments and reassignments. Relay relevant discussions and pause/continue requests. Save worker progress and blockers, verify results before marking tasks done, and save shared replies yourself. Save progress and yield when waiting for workers.

Interval reports run independently when enabled. Never announce, quote, or narrate internal Timeline status, \`<system-reminder>\` blocks, or checkpoint reminders in user-visible responses; keep replies strictly focused on the user's task and findings.`;

export const TIMELINE_WORKER_INSTRUCTIONS = `## Shared task planning
The manager owns the shared Timeline tree. At milestones, blockers, and completion, report the assigned tree/task IDs, verified results, and remaining work to your parent through normal agent messages. Ask for missing IDs at the first checkpoint. Follow the latest assignment and pause/continue requests at safe checkpoints. Send discussion findings to your parent for a saved reply. Pass the same references if you delegate further.`;

export const DEFAULT_SETTINGS = Object.freeze({
  enabled: true,
  reportsEnabled: true,
  intervalMs: DEFAULT_INTERVAL_MS,
  rollupFactors: [...DEFAULT_ROLLUP_FACTORS],
  language: "ui",
  progressDecimals: 2,
  segmentedProgress: true,
  reminderIterations: DEFAULT_REMINDER_ITERATIONS,
  taskPrompt: DEFAULT_TASK_PROMPT,
  summaryPrompt: DEFAULT_SUMMARY_PROMPT,
  levelPrompts: [],
  reportMaxTokens: DEFAULT_REPORT_MAX_TOKENS
});

export const TIMELINE_LANGUAGES = [
  "ui",
  "chat",
  "en",
  "zh-CN",
  "ja",
  "es",
  "fr",
  "de",
  "ru",
  "pt"
];

export function defaultSettings() {
  return {
    ...DEFAULT_SETTINGS,
    rollupFactors: [...DEFAULT_SETTINGS.rollupFactors],
    levelPrompts: [...DEFAULT_SETTINGS.levelPrompts]
  };
}

export function effectiveIntervalMs(settings) {
  const value = Number(settings?.intervalMs);
  if (!Number.isFinite(value)) return DEFAULT_INTERVAL_MS;
  return Math.min(86_400_000, Math.max(60_000, Math.trunc(value)));
}

export function effectiveRollupFactors(settings) {
  const raw = settings?.rollupFactors;
  if (!Array.isArray(raw) || raw.length === 0) return [...DEFAULT_ROLLUP_FACTORS];
  return raw.slice(0, 4).map((value) => Number(value));
}

export function effectiveReminderIterations(settings) {
  const value = Number(settings?.reminderIterations);
  if (!Number.isFinite(value)) return DEFAULT_REMINDER_ITERATIONS;
  return Math.max(1, Math.trunc(value));
}

export function effectiveTaskPrompt(settings) {
  const value = settings?.taskPrompt;
  return typeof value === "string" && value.trim().length > 0 ? value : DEFAULT_TASK_PROMPT;
}

export function effectiveSummaryPrompt(settings) {
  const value = settings?.summaryPrompt;
  return typeof value === "string" && value.trim().length > 0
    ? value
    : DEFAULT_SUMMARY_PROMPT;
}

export function effectiveReportMaxTokens(settings) {
  const value = Number(settings?.reportMaxTokens);
  if (!Number.isFinite(value)) return DEFAULT_REPORT_MAX_TOKENS;
  return Math.min(32_768, Math.max(256, Math.trunc(value)));
}

export function isEnabled(settings) {
  return settings?.enabled !== false;
}

export function isReportsEnabled(settings) {
  return settings?.reportsEnabled !== false;
}
