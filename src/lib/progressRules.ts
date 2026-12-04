import type { ProgressRulesSettings } from "@/types/ipc";

/**
 * Mirrors `src-tauri/src/config/settings.rs` (`DEFAULT_PROGRESS_*`). Keep both in
 * sync: the backend renders these strings into the system prompt and tool errors.
 */
export const DEFAULT_PROGRESS_EVERY_STEPS = 15;

export const DEFAULT_PROGRESS_TEXT = `## 过程纪律（优先于其他风格偏好）

1. 长程任务必须逐步通报：每完成一个明确步骤或结束一轮探索后，在发起下一次工具调用前，先用 1–3 句正文说明刚做了什么、得到什么结论、下一步做什么。不要把多个步骤攒到最后一次性汇报，也不要用工具调用代替通报；同一次读取内的小步骤可以合并进同一段通报。
2. 不确定就问，不要猜：需求有歧义、需要用户偏好或业务背景、或关键事实查不到且猜错代价高时，先调用 \`ask_user\` 提出一个聚焦的问题（附可选项与推荐）。
3. 连续只调用工具而不输出正文的步骤达到阈值后，运行时会注入提醒；开启硬闸时，后续工具调用会直接失败并返回 Error。看到失败先补 1–3 句正文，再重新发起那次调用。`;

export const DEFAULT_PROGRESS_REMINDER =
  "<progress-reminder>过程纪律：你已连续多步只调用工具而没有输出正文。现在先用 1–3 句正文说明刚做了什么、得到什么结论、下一步做什么，然后再继续工具调用。</progress-reminder>";

export const DEFAULT_PROGRESS_GATE_MESSAGE =
  "过程纪律：你已连续多步只调用工具而没有输出正文，本次工具调用未执行。先输出 1–3 句正文（刚做了什么、得到什么结论、下一步做什么），再重新发起本次调用。";

export const effectiveEverySteps = (saved?: ProgressRulesSettings): number => {
  const raw = saved?.everySteps;
  const value = typeof raw === "number" && Number.isFinite(raw) ? Math.trunc(raw) : DEFAULT_PROGRESS_EVERY_STEPS;
  return Math.min(50, Math.max(1, value));
};

export const effectiveReminder = (saved?: ProgressRulesSettings): string =>
  (saved?.reminder ?? DEFAULT_PROGRESS_REMINDER).trim();

export const effectiveGateMessage = (saved?: ProgressRulesSettings): string =>
  (saved?.gateMessage ?? DEFAULT_PROGRESS_GATE_MESSAGE).trim();

export const effectiveText = (saved?: ProgressRulesSettings): string =>
  (saved?.text ?? DEFAULT_PROGRESS_TEXT).trim();
