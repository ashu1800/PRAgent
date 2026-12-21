import React, { memo } from "react";
import { useValueSwap } from "@/lib/useValueSwap";
import {
  AlertCircle,
  createLucideIcon,
  Bot,
  Clock,
  Compass,
  Cpu,
  FilePlus2,
  FileText,
  FolderOpen,
  FolderSearch,
  GitFork,
  Globe,
  ListTree,
  ListTodo,
  MessageCircleQuestion,
  Monitor,
  OctagonX,
  Search,
  Send,
  ShieldCheck,
  SquarePen,
  Target,
  Terminal,
  Users,
  type LucideIcon,
} from "lucide-react";
import type { ProcessIconKind } from "@/lib/processIcon";

// 小尺寸下用实心轮廓，主星保持静止，只让右上角的小星闪烁。
const ThinkingIcon = createLucideIcon("Thinking", [
  ["path", {
    key: "main",
    fill: "currentColor",
    d: "M10 5C11.2 11 13 12.8 19 14C13 15.2 11.2 17 10 23C8.8 17 7 15.2 1 14C7 12.8 8.8 11 10 5Z",
  }],
  ["path", {
    key: "spark",
    className: "dsh-thinking-spark",
    fill: "currentColor",
    d: "M19 1.5Q19.5 4.5 22.5 5Q19.5 5.5 19 8.5Q18.5 5.5 15.5 5Q18.5 4.5 19 1.5Z",
  }],
]);

const ICON_COMPONENTS: Record<ProcessIconKind, LucideIcon> = {
  thinking: ThinkingIcon,
  edit: SquarePen,
  write: FilePlus2,
  read: FileText,
  bash: Terminal,
  grep: Search,
  find: FolderSearch,
  ls: FolderOpen,
  web: Globe,
  question: MessageCircleQuestion,
  verify: ShieldCheck,
  plan: Compass,
  goal: Target,
  subagent: Bot,
  fork: GitFork,
  cpu: Cpu,
  users: Users,
  send: Send,
  clock: Clock,
  interrupt: OctagonX,
  timeline: ListTree,
  todo: ListTodo,
  computer: Monitor,
  error: AlertCircle,
};

function liveMotionClass(kind: ProcessIconKind, active: boolean): string {
  if (!active || kind === "error") return "";
  if (kind === "thinking") return "dsh-icon-live-think";
  if (kind === "edit" || kind === "write") return "dsh-icon-live-edit";
  return "dsh-icon-live-pulse";
}

function iconColorClass(kind: ProcessIconKind, active: boolean): string {
  if (kind === "error") return "text-danger";
  if (active) return "text-accent";
  return "text-tx-tertiary group-hover:text-tx-secondary group-hover/row:text-tx-secondary";
}

interface ProcessActionIconProps {
  kind: ProcessIconKind;
  active?: boolean;
  className?: string;
}

/**
 * Animated semantic leading icon for tool & thinking summary rows.
 * Smoothly cross-morphs when transitioning between stages (e.g. thinking -> reading -> editing)
 * without firing entrance transitions on initial mount.
 */
export const ProcessActionIcon: React.FC<ProcessActionIconProps> = memo(
  ({ kind, active = false, className = "" }) => {
    const { previous, gen } = useValueSwap(kind);
    const CurrIcon = ICON_COMPONENTS[kind];
    const OldIcon = previous ? ICON_COMPONENTS[previous] : null;
    const isThinkingActive = active && kind === "thinking";

    return (
      <span
        data-process-icon={kind}
        data-process-icon-active={active ? "true" : undefined}
        aria-hidden="true"
        className={`relative inline-flex h-4 w-4 shrink-0 items-center justify-center ${iconColorClass(kind, active)} transition-colors duration-150 ${className}`}
      >
        {isThinkingActive && (
          <span className="dsh-icon-live-halo pointer-events-none absolute inset-[-1px] rounded-full bg-accent/14" />
        )}
        {OldIcon && (
          <span
            key={`out-${gen}`}
            className="dsh-process-icon-out pointer-events-none absolute inset-0 flex items-center justify-center"
          >
            <OldIcon className="h-3.5 w-3.5" strokeWidth={1.6} />
          </span>
        )}
        <span
          key={`in-${gen}`}
          className={`flex items-center justify-center ${gen > 0 ? "dsh-process-icon-in" : ""}`}
        >
          <CurrIcon
            className={`h-3.5 w-3.5 ${liveMotionClass(kind, active)}`}
            strokeWidth={1.6}
          />
        </span>
      </span>
    );
  }
);

ProcessActionIcon.displayName = "ProcessActionIcon";
