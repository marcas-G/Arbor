/**
 * TR-WPU-A / TR-WPU-V1 product design tokens — single source of truth for
 * both the neutral light theme (`TOKENS`) and neutral dark
 * theme (`DARK_TOKENS`). `src/tokens.css` mirrors both blocks; `test/tokens.test.ts`
 * enforces lockstep, WCAG 2.1 AA contrast, and zero color/font-size literals
 * anywhere else under `src/`.
 */
export const TOKENS = {
  "--arbor-paper": "#ffffff",
  "--arbor-paper-2": "#f2f2f2",
  "--arbor-surface": "#ffffff",
  "--arbor-surface-raised": "#ffffff",
  "--arbor-ink": "#161616",
  "--arbor-ink-soft": "#5c5c5c",
  "--arbor-on-primary": "#ffffff",
  "--arbor-line": "#e5e5e5",
  "--arbor-line-strong": "#808080",
  "--arbor-leaf": "#242424",
  "--arbor-leaf-hover": "#080808",
  "--arbor-leaf-bright": "#3a3a3a",
  "--arbor-leaf-pale": "#eeeeee",
  "--arbor-branch": "#5c5c5c",
  "--arbor-attention": "#854d06",
  "--arbor-danger": "#b42318",
  "--arbor-danger-hover": "#912018",
  "--arbor-danger-ink": "#a61b1b",
  "--arbor-muted": "#606060",
  "--arbor-sky": "#2451a8",
  "--arbor-focus": "#4263bd",
  "--arbor-rail": "#fafafa",
  "--arbor-rail-raised": "#eeeeee",
  "--arbor-growth": "#3a3a3a",
  "--arbor-rail-line": "#dbdbdb",
  "--arbor-rail-ink": "#161616",
  "--arbor-rail-muted": "#5c5c5c",
  "--arbor-font-sans":
    'Inter, "Noto Sans SC Variable", ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif',
  "--arbor-font-serif":
    '"Palatino Linotype", "Iowan Old Style", Palatino, Georgia, serif',
  "--arbor-font-mono":
    'ui-monospace, "Cascadia Code", Menlo, Consolas, "Noto Sans Mono CJK SC", "Noto Sans SC Variable", monospace',
  "--arbor-text-display": "22px",
  "--arbor-text-title": "16px",
  "--arbor-text-body": "14px",
  "--arbor-text-small": "13px",
  "--arbor-text-caption": "12px",
  "--arbor-space-1": "4px",
  "--arbor-space-2": "8px",
  "--arbor-space-3": "12px",
  "--arbor-space-4": "16px",
  "--arbor-space-5": "24px",
  "--arbor-space-6": "36px",
  "--arbor-radius": "10px",
  "--arbor-radius-small": "6px",
  "--arbor-radius-large": "12px",
  "--arbor-row-height": "32px",
  "--arbor-shadow":
    "0 0 0 1px rgba(0, 0, 0, 0.08), 0 1px 3px rgba(0, 0, 0, 0.05)",
  "--arbor-shadow-float": "0 8px 24px rgba(15, 20, 25, 0.14)",
} as const;

export type TokenName = keyof typeof TOKENS;
export type TokenValue = (typeof TOKENS)[TokenName];
export type TokenMap = typeof TOKENS;

export const DARK_TOKENS: Readonly<Record<TokenName, string>> = {
  "--arbor-paper": "#161616",
  "--arbor-paper-2": "#242424",
  "--arbor-surface": "#161616",
  "--arbor-surface-raised": "#242424",
  "--arbor-ink": "#fafafa",
  "--arbor-ink-soft": "#aeaeae",
  "--arbor-on-primary": "#161616",
  "--arbor-line": "#353535",
  "--arbor-line-strong": "#808080",
  "--arbor-leaf": "#f2f2f2",
  "--arbor-leaf-hover": "#dbdbdb",
  "--arbor-leaf-bright": "#eeeeee",
  "--arbor-leaf-pale": "#2e2e2e",
  "--arbor-branch": "#aeaeae",
  "--arbor-attention": "#ebb04d",
  "--arbor-danger": "#ff8a80",
  "--arbor-danger-hover": "#ffafa9",
  "--arbor-danger-ink": "#ff8a80",
  "--arbor-muted": "#b8b8b8",
  "--arbor-sky": "#9ab8ff",
  "--arbor-focus": "#9ab8ff",
  "--arbor-rail": "#080808",
  "--arbor-rail-raised": "#242424",
  "--arbor-growth": "#dbdbdb",
  "--arbor-rail-line": "#2e2e2e",
  "--arbor-rail-ink": "#fafafa",
  "--arbor-rail-muted": "#aeaeae",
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
    "0 0 0 1px rgba(255, 255, 255, 0.12), 0 1px 3px rgba(0, 0, 0, 0.24)",
  "--arbor-shadow-float": "0 12px 28px rgba(0, 0, 0, 0.48)",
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
