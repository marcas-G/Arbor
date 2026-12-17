import type { CSSProperties } from "react";
import { cn } from "../lib/utils.js";

export type StudioDotState =
  | "running"
  | "waiting-external"
  | "action-required"
  | "attention"
  | "completed"
  | "idle";

export function deriveWorkspaceDotState(input: {
  readonly status: string;
  readonly currentWorkStatus?: string | undefined;
  readonly activeExecutionPresent: boolean;
  readonly waitingExternal?: boolean | undefined;
  readonly actionRequired: number;
  readonly attention: number;
}): StudioDotState {
  const normalized = input.status.trim().toLowerCase();
  if (normalized === "retired") {
    return "idle";
  }
  if (input.actionRequired > 0) {
    return "action-required";
  }
  if (input.activeExecutionPresent) {
    return "running";
  }
  if (input.attention > 0) {
    return "attention";
  }
  if (input.waitingExternal === true) {
    return "waiting-external";
  }
  const workNormalized = input.currentWorkStatus?.trim().toLowerCase();
  if (workNormalized === "completed") {
    return "completed";
  }
  if (
    normalized === "completed" ||
    normalized === "pass" ||
    normalized === "passed" ||
    normalized === "accepted" ||
    normalized === "已完成" ||
    normalized === "通过"
  ) {
    return "completed";
  }
  if (
    normalized === "executing" ||
    normalized === "active" ||
    normalized === "running"
  ) {
    return "running";
  }
  if (normalized === "attention-flagged" || normalized === "waiting-blocked") {
    return "attention";
  }
  return "idle";
}

const DOT_STYLES: Readonly<Record<StudioDotState, CSSProperties>> = {
  running: {
    background: "var(--arbor-leaf-bright)",
    boxShadow:
      "0 0 0 2.5px color-mix(in srgb, var(--arbor-leaf-bright) 18%, transparent)",
  },
  "waiting-external": {
    border: "1.5px solid var(--arbor-sky)",
    background: "color-mix(in srgb, var(--arbor-sky) 22%, transparent)",
  },
  "action-required": {
    background: "var(--arbor-attention)",
    boxShadow:
      "0 0 0 2.5px color-mix(in srgb, var(--arbor-attention) 20%, transparent)",
  },
  attention: {
    background: "var(--arbor-attention)",
    boxShadow:
      "0 0 0 2px color-mix(in srgb, var(--arbor-attention) 15%, transparent)",
  },
  completed: {
    border: "1.5px solid var(--arbor-leaf-bright)",
    background: "transparent",
  },
  idle: {
    border: "1.25px solid var(--arbor-muted)",
    background: "transparent",
    opacity: 0.6,
  },
};

export function StudioStatusDot({
  state,
  title,
  className,
}: {
  readonly state: StudioDotState;
  readonly title?: string | undefined;
  readonly className?: string | undefined;
}) {
  return (
    <span
      aria-hidden="true"
      data-dot-state={state}
      title={title}
      style={DOT_STYLES[state]}
      className={cn(
        "inline-block size-[7px] shrink-0 rounded-full",
        state === "running" && "arbor-breathe-dot",
        className,
      )}
    />
  );
}
