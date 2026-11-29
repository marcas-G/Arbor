/**
 * TR-WPU-A / TR-WPU-V1 product design tokens — single source of truth for
 * both the modern botanical light theme (`TOKENS`) and the Deep Forest Dark
 * theme (`DARK_TOKENS`). `src/tokens.css` mirrors both blocks; `test/tokens.test.ts`
 * enforces lockstep, WCAG 2.1 AA contrast, and zero color/font-size literals
 * anywhere else under `src/`.
 */
export const TOKENS = {
  "--arbor-paper": "#f4f6f5",
  "--arbor-paper-2": "#eef2f0",
  "--arbor-surface": "#ffffff",
  "--arbor-surface-raised": "#ffffff",
  "--arbor-ink": "#17211c",
  "--arbor-ink-soft": "#46554d",
  "--arbor-on-primary": "#ffffff",
  "--arbor-line": "#cfd8d3",
  "--arbor-line-strong": "#7e9086",
  "--arbor-leaf": "#146c4c",
  "--arbor-leaf-hover": "#0f563c",
  "--arbor-leaf-bright": "#146c4c",
  "--arbor-leaf-pale": "#e6f3ec",
  "--arbor-branch": "#3f5e52",
  "--arbor-attention": "#834e07",
  "--arbor-danger": "#b0392e",
  "--arbor-danger-hover": "#8f2c23",
  "--arbor-danger-ink": "#a63329",
  "--arbor-muted": "#516058",
  "--arbor-sky": "#35627b",
  "--arbor-focus": "#1d8760",
  "--arbor-rail": "#13251e",
  "--arbor-rail-raised": "#1b3027",
  "--arbor-rail-line": "#2d4439",
  "--arbor-rail-ink": "#edf5f1",
  "--arbor-rail-muted": "#a7bcb2",
  "--arbor-font-sans":
    '"Noto Sans SC Variable", Inter, ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif',
  "--arbor-font-serif":
    '"Palatino Linotype", "Iowan Old Style", Palatino, Georgia, serif',
  "--arbor-font-mono":
    'ui-monospace, "Cascadia Code", Menlo, Consolas, "Noto Sans Mono CJK SC", "Noto Sans SC Variable", monospace',
  "--arbor-text-display": "30px",
  "--arbor-text-title": "19px",
  "--arbor-text-body": "15px",
  "--arbor-text-small": "13px",
  "--arbor-text-caption": "11px",
  "--arbor-space-1": "4px",
  "--arbor-space-2": "8px",
  "--arbor-space-3": "12px",
  "--arbor-space-4": "20px",
  "--arbor-space-5": "30px",
  "--arbor-space-6": "44px",
  "--arbor-radius": "14px",
  "--arbor-radius-small": "9px",
  "--arbor-radius-large": "20px",
  "--arbor-row-height": "42px",
  "--arbor-shadow":
    "0 1px 2px rgba(23, 33, 28, 0.04), 0 10px 28px rgba(23, 33, 28, 0.06)",
  "--arbor-shadow-float": "0 18px 48px rgba(13, 31, 23, 0.16)",
} as const;

export type TokenName = keyof typeof TOKENS;
export type TokenValue = (typeof TOKENS)[TokenName];
export type TokenMap = typeof TOKENS;

export const DARK_TOKENS: Readonly<Record<TokenName, string>> = {
  "--arbor-paper": "#0d1713",
  "--arbor-paper-2": "#12201a",
  "--arbor-surface": "#162720",
  "--arbor-surface-raised": "#1d3229",
  "--arbor-ink": "#eaf3ee",
  "--arbor-ink-soft": "#b5c9be",
  "--arbor-on-primary": "#ffffff",
  "--arbor-line": "#263d33",
  "--arbor-line-strong": "#5c7d6e",
  "--arbor-leaf": "#187a56",
  "--arbor-leaf-hover": "#136547",
  "--arbor-leaf-bright": "#63d2a5",
  "--arbor-leaf-pale": "#183026",
  "--arbor-branch": "#8cc4ae",
  "--arbor-attention": "#ebb04d",
  "--arbor-danger": "#c8463b",
  "--arbor-danger-hover": "#a8382e",
  "--arbor-danger-ink": "#ff8a80",
  "--arbor-muted": "#92aa9e",
  "--arbor-sky": "#7cc0e3",
  "--arbor-focus": "#4cc394",
  "--arbor-rail": "#0a120f",
  "--arbor-rail-raised": "#12211b",
  "--arbor-rail-line": "#23392f",
  "--arbor-rail-ink": "#edf5f1",
  "--arbor-rail-muted": "#9eb5aa",
  "--arbor-font-sans": TOKENS["--arbor-font-sans"],
  "--arbor-font-serif": TOKENS["--arbor-font-serif"],
  "--arbor-font-mono": TOKENS["--arbor-font-mono"],
  "--arbor-text-display": TOKENS["--arbor-text-display"],
  "--arbor-text-title": TOKENS["--arbor-text-title"],
  "--arbor-text-body": TOKENS["--arbor-text-body"],
  "--arbor-text-small": TOKENS["--arbor-text-small"],
  "--arbor-text-caption": TOKENS["--arbor-text-caption"],
  "--arbor-space-1": TOKENS["--arbor-space-1"],
  "--arbor-space-2": TOKENS["--arbor-space-2"],
  "--arbor-space-3": TOKENS["--arbor-space-3"],
  "--arbor-space-4": TOKENS["--arbor-space-4"],
  "--arbor-space-5": TOKENS["--arbor-space-5"],
  "--arbor-space-6": TOKENS["--arbor-space-6"],
  "--arbor-radius": TOKENS["--arbor-radius"],
  "--arbor-radius-small": TOKENS["--arbor-radius-small"],
  "--arbor-radius-large": TOKENS["--arbor-radius-large"],
  "--arbor-row-height": TOKENS["--arbor-row-height"],
  "--arbor-shadow":
    "0 1px 2px rgba(0, 0, 0, 0.28), 0 12px 32px rgba(0, 0, 0, 0.36)",
  "--arbor-shadow-float": "0 20px 52px rgba(0, 0, 0, 0.52)",
} as const;

/** Badge-styling tones (map to `arbor-badge-*` / `data-tone` attributes). */
export type Tone = "leaf" | "attention" | "danger" | "muted" | "branch" | "sky";

/**
 * Frozen status→tone map (P13 `04` §3.2). Styling only: unmapped labels
 * resolve to `muted`.
 */
const STATUS_TONES: Readonly<Record<string, Tone>> = {
  active: "leaf",
  ok: "leaf",
  pass: "leaf",
  passed: "leaf",
  accepted: "leaf",
  satisfied: "leaf",
  committed: "leaf",
  completed: "leaf",
  fresh: "leaf",
  healthy: "leaf",
  通过: "leaf",
  已完成: "leaf",
  已满足: "leaf",
  fail: "danger",
  failed: "danger",
  rejected: "danger",
  error: "danger",
  denied: "danger",
  cancelled: "danger",
  unavailable: "danger",
  unfulfillable: "danger",
  deadlock: "danger",
  actionrequired: "danger",
  danger: "danger",
  blocked: "danger",
  "waiting-blocked": "danger",
  未通过: "danger",
  已取消: "danger",
  open: "attention",
  needsdecision: "attention",
  unsatisfied: "attention",
  pending: "attention",
  wait: "attention",
  waiting: "attention",
  "waiting-runnable": "attention",
  attention: "attention",
  "attention-flagged": "attention",
  stale: "attention",
  unknown: "attention",
  running: "attention",
  executing: "attention",
  idle: "attention",
  进行中: "attention",
  "已验收、待完成": "attention",
  等待中: "attention",
  无法判断: "attention",
  retired: "muted",
};

export function statusTone(label: string): Tone {
  return STATUS_TONES[label.trim().toLowerCase()] ?? "muted";
}
