import { useEffect, useRef, useState } from "react";
import { AlertTriangle, Crosshair, Monitor, ZoomIn } from "lucide-react";
import { ImagePreviewModal } from "@/components/ui/ImagePreviewModal";
import { loadToolImage } from "@/components/tools/ToolResultImages";
import { computerToolAction, isComputerPointTool, keyName, type ComputerScreenshot } from "@/lib/computerTool";
import { useI18n, type I18nKey } from "@/lib/i18n";
import type { PendingToolApproval } from "@/stores/sessionRunState";

interface Props {
  approval: PendingToolApproval;
  sessionId: string;
  shot?: ComputerScreenshot;
  issue: I18nKey | null;
  formattedArgs: string;
  submitting: boolean;
  onViewed: (part: ComputerScreenshot["part"]) => void;
  onDeny: (note: string) => void;
}

function TargetPreview({ approval, sessionId, shot, onViewed }: Pick<Props, "approval" | "sessionId" | "onViewed"> & { shot: ComputerScreenshot }) {
  const { t } = useI18n();
  const [src, setSrc] = useState("");
  const [loaded, setLoaded] = useState(false);
  const [failed, setFailed] = useState(false);
  const [zoom, setZoom] = useState(false);
  const marker = useRef<HTMLSpanElement>(null);
  const endMarker = useRef<HTMLSpanElement>(null);
  const isDrag = approval.toolName === "computer_drag";
  useEffect(() => {
    let active = true;
    loadToolImage(shot.part, shot.entryId, shot.index, sessionId).then(
      (url) => { if (active) setSrc(url); },
      () => { if (active) setFailed(true); }
    );
    return () => { active = false; };
  }, [shot, sessionId]);

  // 矮窗口中预览可能在可见区外。落点（拖放为起点和终点）都进入视野后，才能滚回按钮确认。
  useEffect(() => {
    if (!loaded) return;
    const start = marker.current;
    const end = endMarker.current;
    if (!start || (isDrag && !end)) return;
    const targets = end ? [start, end] : [start];
    const seen = new Set<Element>();
    const observer = new IntersectionObserver((entries) => {
      for (const entry of entries) {
        if (entry.isIntersecting) seen.add(entry.target);
      }
      if (seen.size === targets.length) {
        onViewed(shot.part);
        observer.disconnect();
      }
    });
    for (const target of targets) observer.observe(target);
    return () => observer.disconnect();
  }, [loaded, isDrag, onViewed, shot.part]);

  if (failed) return <p role="alert" className="text-danger">{t("approval.computer.badImage")}</p>;
  const { width, height } = shot;
  const { x, y, toX, toY } = approval.arguments;
  // 与原生 map_point 一致，取截图像素中心，不使用窗口边界或显示器缩放比例。
  const style = { left: `${(Number(x) + 0.5) / width * 100}%`, top: `${(Number(y) + 0.5) / height * 100}%` };
  const endStyle = { left: `${(Number(toX) + 0.5) / width * 100}%`, top: `${(Number(toY) + 0.5) / height * 100}%` };
  const crosshairClass = "pointer-events-none absolute size-6 -translate-x-1/2 -translate-y-1/2 text-white drop-shadow-[0_0_2px_black]";
  const crosshair = (
    <Crosshair aria-hidden className={crosshairClass} strokeWidth={2.5} style={style} />
  );
  const badgeStyle = (point: { left: string; top: string }) => ({
    left: `clamp(8px, calc(${point.left} + 10px), calc(100% - 8px))`,
    top: `clamp(8px, calc(${point.top} - 10px), calc(100% - 8px))`,
  });
  const dragOverlay = (
    <div aria-hidden data-drag-overlay="true" className="pointer-events-none absolute inset-0">
      <svg className="absolute inset-0 size-full overflow-visible">
        <line data-drag-path="true" x1={style.left} y1={style.top} x2={endStyle.left} y2={endStyle.top}
          className="stroke-white drop-shadow-[0_0_2px_black]" strokeWidth={2.5} strokeLinecap="round" />
      </svg>
      <span data-drag-point="start" className={crosshairClass} style={style}>
        <Crosshair aria-hidden className="size-6" strokeWidth={2.5} />
      </span>
      <span data-drag-point="end" className={crosshairClass} style={endStyle}>
        <Crosshair aria-hidden className="size-6" strokeWidth={2.5} />
      </span>
      <span data-drag-badge="1" className="absolute grid size-[18px] -translate-x-1/2 -translate-y-1/2 place-items-center rounded-full bg-accent-ink text-[11px] font-semibold leading-none text-elevated ring-1 ring-elevated/90"
        style={badgeStyle(style)}>1</span>
      <span data-drag-badge="2" className="absolute grid size-[18px] -translate-x-1/2 -translate-y-1/2 place-items-center rounded-full bg-accent-ink text-[11px] font-semibold leading-none text-elevated ring-1 ring-elevated/90"
        style={badgeStyle(endStyle)}>2</span>
    </div>
  );
  const name = computerToolAction(approval.toolName, approval.arguments, t);
  return (
    <figure className="min-w-0">
      <button type="button" aria-label={t("approval.computer.expand")} aria-haspopup="dialog" disabled={!loaded}
        className="flex w-full items-center justify-center rounded-lg border border-bd-subtle bg-canvas p-2 enabled:cursor-zoom-in enabled:hover:border-accent focus-visible:outline-2 focus-visible:outline-accent"
        onClick={() => setZoom(true)}>
        <span className="relative block w-fit max-w-full" style={{ aspectRatio: `${width}/${height}` }}>
          {src && <img src={src} alt={name} width={width} height={height}
            className="block max-h-[min(26vh,232px)] w-auto max-w-full"
            onLoad={({ currentTarget: image }) => {
              if (image.naturalWidth !== width || image.naturalHeight !== height) setFailed(true);
              else setLoaded(true);
            }}
            onError={() => setFailed(true)} />}
          {loaded && (isDrag ? <>
            <span aria-hidden ref={marker} style={style} className="absolute size-px -translate-x-1/2 -translate-y-1/2" />
            <span aria-hidden ref={endMarker} style={endStyle} className="absolute size-px -translate-x-1/2 -translate-y-1/2" />
            {dragOverlay}
          </> : <>
            <span aria-hidden ref={marker} style={style} className="absolute size-px -translate-x-1/2 -translate-y-1/2" />{crosshair}
          </>)}
        </span>
        {!loaded && <span role="status" className="text-tx-secondary">{t("common.loading")}</span>}
      </button>
      <figcaption className="mt-1 flex flex-wrap justify-between gap-x-2 text-tx-secondary">
        <span className="tabular-nums">{t("approval.computer.snapshot", { width, height })}</span>
        {loaded && <span className="inline-flex items-center gap-1"><ZoomIn aria-hidden className="size-3.5" />{t("approval.computer.expand")}</span>}
        {loaded && isDrag && <span data-drag-points="true" className="basis-full font-medium text-tx-primary tabular-nums">{t("approval.computer.dragPoints", { x: Number(x), y: Number(y), toX: Number(toX), toY: Number(toY) })}</span>}
      </figcaption>
      {zoom && <ImagePreviewModal image={{ src, name }} overlay={isDrag ? dragOverlay : crosshair} onClose={() => setZoom(false)} />}
    </figure>
  );
}

export function ComputerApprovalPreview({ approval, sessionId, shot, issue, formattedArgs, submitting, onViewed, onDeny }: Props) {
  const { t } = useI18n();
  const { toolName, windowLabel, arguments: args } = approval;
  const point = isComputerPointTool(toolName);
  const relist = issue === "approval.computer.noWindow";
  const pressedKey = keyName(args.key);
  const ctrlKey = toolName === "computer_key" && (pressedKey === "Ctrl+A" || pressedKey === "Ctrl+Z");
  const notice = toolName === "computer_windows" ? "approval.computer.windowsNotice"
    : toolName === "computer_observe" ? "approval.computer.observeNotice"
    : toolName === "computer_inspect" ? "approval.computer.inspectNotice"
    : toolName === "computer_drag" ? "approval.computer.dragNotice"
    : ctrlKey ? "approval.computer.ctrlKeyNotice"
    : point ? "approval.computer.notLive" : "approval.computer.focusNotice";
  return (
    <div className="space-y-2 leading-5 text-tx-secondary">
      {windowLabel && <div className="flex items-start gap-2">
        <Monitor aria-hidden className="mt-0.5 size-4 shrink-0" />
        <span className="shrink-0">{t("approval.computer.windowLabel")}</span>
        <bdi className="min-w-0 font-medium text-tx-primary [overflow-wrap:anywhere]">{windowLabel}</bdi>
      </div>}
      {toolName === "computer_type" && typeof args.text === "string" && (
        <pre aria-label={t("approval.computer.text")} tabIndex={0} dir="auto" className="max-h-40 overflow-y-auto whitespace-pre-wrap rounded-lg border border-bd-subtle bg-canvas px-3 py-2 font-mono text-[13px] text-tx-primary [overflow-wrap:anywhere]">{args.text}</pre>
      )}
      {issue ? <p role="alert" className="flex items-start gap-2 text-danger"><AlertTriangle aria-hidden className="mt-0.5 size-4 shrink-0" />{t(issue)}</p> : <>
        {shot && <TargetPreview key={shot.entryId} approval={approval} sessionId={sessionId} shot={shot} onViewed={onViewed} />}
        <p>{t(notice)}</p>
      </>}
      {(point || relist) && <button type="button" disabled={submitting}
        className="cursor-pointer rounded text-left font-medium text-accent-ink hover:underline focus-visible:outline-2 focus-visible:outline-accent"
        onClick={() => onDeny(t(relist ? "approval.computer.relistNote" : "approval.computer.retakeNote"))}>
        {t(relist ? "approval.computer.relist" : "approval.computer.retake")}
      </button>}
      {formattedArgs !== "{}" && <details>
        <summary className="w-fit cursor-pointer rounded hover:text-tx-primary focus-visible:outline-2 focus-visible:outline-accent">{t("approval.computer.arguments")} · <code>{toolName}</code></summary>
        <pre tabIndex={0} className="mt-1 max-h-32 overflow-y-auto whitespace-pre-wrap rounded-lg bg-canvas px-3 py-2 font-mono [overflow-wrap:anywhere]">{formattedArgs}</pre>
      </details>}
    </div>
  );
}
