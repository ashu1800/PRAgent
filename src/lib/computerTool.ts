import type { I18nKey } from "./i18n";

export type ComputerToolTranslate = (
  key: I18nKey,
  vars?: Record<string, string | number>
) => string;

export function isComputerToolName(toolName: string): boolean {
  return toolName.startsWith("computer_");
}

/** Human-readable action line shared by the approval card and tool rows. */
export function computerToolAction(
  toolName: string,
  args: Record<string, unknown> | undefined,
  t: ComputerToolTranslate
): string {
  const values = args ?? {};
  const number = (value: unknown) =>
    typeof value === "number" && Number.isFinite(value) ? value : 0;
  const x = number(values.x);
  const y = number(values.y);
  const delta = number(values.delta);
  const key = typeof values.key === "string" ? values.key : "";
  switch (toolName) {
    case "computer_windows":
      return t("approval.computer.windows");
    case "computer_observe":
      return t("approval.computer.observe");
    case "computer_inspect":
      return t("approval.computer.inspect");
    case "computer_click":
      return t("approval.computer.click", { x, y });
    case "computer_type":
      return t("approval.computer.type");
    case "computer_key":
      return t("approval.computer.key", { key });
    case "computer_scroll":
      return t("approval.computer.scroll", { x, y, delta });
    default:
      return toolName;
  }
}
