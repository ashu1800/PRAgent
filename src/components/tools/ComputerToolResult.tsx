import { useI18n, type I18nKey } from "@/lib/i18n";
import { computerDesktopChangeHint, computerHostReadback, computerPayload, computerToolAction, isComputerInput } from "@/lib/computerTool";
import { filterDesktopChangedRegions } from "@/types/ipc";
import type { ToolCardProps } from "./ToolCard";

function recovery(text: string, blockedKey: boolean): I18nKey {
  if (blockedKey && text.includes("control did not respond to ctrl+a")) return "computer.recover.editAction";
  if (text.includes("vision-capable")) return "computer.recover.vision";
  if (text.includes("secure text field")) return "computer.recover.protected";
  if (text.includes("only supported in native Edit or RichEdit")) return "computer.recover.nativeEdit";
  if (text.includes("same control")) return "computer.recover.dragSameControl";
  if (text.includes("drag start and end points must differ")) return "computer.recover.dragSamePoint";
  if (text.includes("drag target is no longer part")) return "computer.recover.dragTarget";
  if (/edit field is empty|edit field is too long|could not confirm select-all|nothing to undo|refused to undo|did not respond to ctrl\+z/.test(text)) return "computer.recover.editAction";
  if (text.includes("element at the point is disabled")) return "computer.recover.control";
  if (text.includes("computer_windows again")) return "computer.recover.relist";
  if (text.includes("computer_observe")) return "computer.recover.retake";
  if (/minimized|no visible area|no content to capture/.test(text)) return "computer.recover.restore";
  return "computer.recover.unknown";
}

type Row = { title: string; info: string; depth: number };

type SemanticControl = Record<string, unknown>;

function semanticControlRows(controls: SemanticControl[], rows: Row[], t: (key: I18nKey) => string) {
  for (const control of controls) {
    if (typeof control?.role !== "string") continue;
    const secure = control.secure === true;
    const path = Array.isArray(control.path) && control.path.every((part) => Number.isInteger(part))
      ? control.path.join(".")
      : "";
    rows.push({
      title: secure ? t("computer.secure") : String(control.name || control.id || control.role),
      info: [control.role, control.enabled === false && t("computer.disabled"), path].filter(Boolean).join(" · "),
      depth: 0,
    });
  }
}

function controlRows(nodes: Record<string, unknown>[], rows: Row[], t: (key: I18nKey) => string, depth = 0) {
  for (const node of nodes) {
    if (!node || typeof node.role !== "string") continue;
    const secure = node.secure === true;
    rows.push({
      title: secure ? t("computer.secure") : String(node.name || node.id || node.role),
      info: [node.role, node.enabled === false && t("computer.disabled")].filter(Boolean).join(" · "),
      depth,
    });
    if (!secure && Array.isArray(node.children)) controlRows(node.children, rows, t, depth + 1);
  }
}

interface Props extends Pick<ToolCardProps, "toolName" | "status" | "details" | "argumentsObj"> {
  text: string;
  stopLabel: I18nKey | null;
  children: React.ReactNode;
}

/** 只在展开时解析；原始结果保留既有的复制、引用和截断处理。 */
export function ComputerToolResult({ toolName, argumentsObj, text, status, details, stopLabel, children }: Props) {
  const { t } = useI18n();
  const data = status === "done" ? computerPayload(text) : null;
  const desktopChangeHint = computerDesktopChangeHint(toolName, status, details);
  const desktopChangedRegions =
    desktopChangeHint === "computer.desktopChange.changed"
      ? filterDesktopChangedRegions(details?.desktopChangedRegions)
      : [];
  const desktopChangedRegionsText = desktopChangedRegions.length
    ? t("computer.desktopChange.regions", {
        regions: desktopChangedRegions
          .map(({ row, column }) =>
            t("computer.desktopChange.region", { row: row + 1, column: column + 1 })
          )
          .join(t("computer.desktopChange.regionSeparator")),
      })
    : null;
  const frameNotSettled =
    toolName === "computer_observe" && status === "done" && details?.frameSettled === false;
  const hostReadback = computerHostReadback(
    toolName,
    status,
    details,
    data?.window ?? argumentsObj?.window
  );
  const rows: Row[] = [];
  let summary: string;
  if (isComputerInput(toolName) && details?.actionState === "unknown") {
    summary = t("computer.unknownHint");
  } else if (status === "error") {
    summary = t(details?.status === "denied" ? "computer.notRun" : stopLabel ?? recovery(text, toolName === "computer_key" && details?.actionState === "blocked"));
  } else if (toolName === "computer_windows" && Array.isArray(data?.windows)) {
    for (const w of data.windows) {
      if (typeof w?.process !== "string") continue;
      rows.push({ title: String(w.title || w.process), info: `${w.process} · PID ${w.pid}`, depth: 0 });
    }
    summary = rows.length ? t("computer.windows", { count: rows.length }) : t("computer.emptyWindows");
  } else if (toolName === "computer_inspect" && Array.isArray(data?.controls)) {
    semanticControlRows(data.controls as SemanticControl[], rows, t);
    summary = rows.length ? t("computer.semanticControls", { count: rows.length }) : t("computer.emptyControls");
  } else if (toolName === "computer_inspect" && Array.isArray(data?.nodes)) {
    controlRows(data.nodes, rows, t);
    summary = rows.length ? t("computer.controls", { count: rows.length }) : t("computer.emptyControls");
  } else if (toolName === "computer_observe" && typeof data?.width === "number" && typeof data.height === "number") {
    summary = `${data.width} × ${data.height} px`;
  } else if (toolName === "computer_launch_app" && data?.launched === true) {
    summary = t("approval.computer.launchApp", { app: String(data.target || argumentsObj?.app || "…") });
  } else if (toolName === "computer_activate_window") {
    summary = t("approval.computer.activateWindow");
  } else if (toolName === "cua_repl") {
    return children;
  } else if (isComputerInput(toolName)) {
    summary = toolName === "computer_type" && typeof data?.typedChars === "number"
      ? t("approval.computer.type", { count: data.typedChars })
      : computerToolAction(toolName, data ?? argumentsObj, t);
  } else {
    return children;
  }
  return (
    <div className="divide-y divide-bd-subtle text-xs leading-5 text-tx-secondary [overflow-wrap:anywhere]">
      <div className="space-y-1 px-3 py-2">
        <p className={status === "error" && !stopLabel ? "text-danger" : "font-medium text-tx-primary"}>
          {summary}{data?.truncated === true && ` · ${t("computer.partial")}`}
        </p>
        {details?.windowLabel && <p><bdi>{details.windowLabel}</bdi></p>}
        {desktopChangeHint && (
          <p data-desktop-change={details?.desktopChange}>
            {t(desktopChangeHint)}
            {desktopChangedRegionsText && ` · ${desktopChangedRegionsText}`}
          </p>
        )}
        {frameNotSettled && <p data-frame-settled="false">{t("computer.frameSettled.notSettled")}</p>}
        {status === "done" && isComputerInput(toolName) && (!details?.actionState || details.actionState === "sent") && (
          hostReadback
            ? <p data-host-readback="verified">{t(hostReadback)}</p>
            : <p>{t("computer.verify")}</p>
        )}
      </div>
      {rows.length > 0 && <ul tabIndex={0} className="max-h-56 divide-y divide-bd-subtle overflow-y-auto px-3 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent">
        {rows.map(({ title, info, depth }, i) => (
          <li key={i} className="flex flex-wrap items-baseline justify-between gap-x-2 py-1" style={{ paddingLeft: Math.min(depth, 6) * 8 }}>
            <bdi className="text-tx-primary">{title}</bdi><span className="font-mono">{info}</span>
          </li>
        ))}
      </ul>}
      {text && <details>
        <summary className="cursor-pointer px-3 py-1.5 hover:text-tx-primary focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent">{t("computer.raw")}</summary>
        {children}
      </details>}
    </div>
  );
}
