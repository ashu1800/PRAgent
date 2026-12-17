import React, { memo, useEffect, useRef, useState } from "react";
import {
  AlertCircle,
  Atom,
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

const ICON_COMPONENTS: Record<ProcessIconKind, LucideIcon> = {
  thinking: Atom,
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
    const prevKindRef = useRef(kind);
    const [swap, setSwap] = useState<{ oldKind: ProcessIconKind | null; gen: number }>({
      oldKind: null,
      gen: 0,
    });

    useEffect(() => {
      if (kind === prevKindRef.current) return;
      const oldKind = prevKindRef.current;
      prevKindRef.current = kind;
      setSwap((s) => ({ oldKind, gen: s.gen + 1 }));
      const timer = window.setTimeout(() => {
        setSwap((s) => ({ ...s, oldKind: null }));
      }, 220);
      return () => window.clearTimeout(timer);
    }, [kind]);

    const CurrIcon = ICON_COMPONENTS[kind];
    const OldIcon = swap.oldKind ? ICON_COMPONENTS[swap.oldKind] : null;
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
            key={`out-${swap.gen}`}
            className="dsh-process-icon-out pointer-events-none absolute inset-0 flex items-center justify-center"
          >
            <OldIcon className="h-3.5 w-3.5" strokeWidth={1.6} />
          </span>
        )}
        <span
          key={`in-${swap.gen}`}
          className={`flex items-center justify-center ${swap.gen > 0 ? "dsh-process-icon-in" : ""}`}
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
