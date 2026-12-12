/**
 * TR-WPU-A / TR-WPU-V1 product design tokens — single source of truth for
 * both the Precision Hairline Slate light theme (`TOKENS`) and Graphite Dark
 * theme (`DARK_TOKENS`). `src/tokens.css` mirrors both blocks; `test/tokens.test.ts`
 * enforces lockstep, WCAG 2.1 AA contrast, and zero color/font-size literals
 * anywhere else under `src/`.
 */
export const TOKENS = {
  "--arbor-paper": "#f8f8f7",
  "--arbor-paper-2": "#f0f1ef",
  "--arbor-surface": "#ffffff",
  "--arbor-surface-raised": "#ffffff",
  "--arbor-ink": "#1a1a18",
  "--arbor-ink-soft": "#52514c",
  "--arbor-on-primary": "#ffffff",
  "--arbor-line": "#e3e4e0",
  "--arbor-line-strong": "#73716a",
  "--arbor-leaf": "#1c5945",
  "--arbor-leaf-hover": "#154636",
  "--arbor-leaf-bright": "#1c5945",
  "--arbor-leaf-pale": "#e9f2ee",
  "--arbor-branch": "#446358",
  "--arbor-attention": "#8a5007",
  "--arbor-danger": "#b02a24",
  "--arbor-danger-hover": "#8f201b",
  "--arbor-danger-ink": "#9e231e",
  "--arbor-muted": "#5f5e58",
  "--arbor-sky": "#2c5a73",
  "--arbor-focus": "#1c5945",
  "--arbor-rail": "#f0f1ef",
  "--arbor-rail-raised": "#e6e8e4",
  "--arbor-rail-line": "#dfe1dc",
  "--arbor-rail-ink": "#1a1a18",
  "--arbor-rail-muted": "#5f5e58",
  "--arbor-font-sans":
    '"Noto Sans SC Variable", Inter, ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif',
  "--arbor-font-serif":
    '"Palatino Linotype", "Iowan Old Style", Palatino, Georgia, serif',
  "--arbor-font-mono":
    'ui-monospace, "Cascadia Code", Menlo, Consolas, "Noto Sans Mono CJK SC", "Noto Sans SC Variable", monospace',
  "--arbor-text-display": "20px",
  "--arbor-text-title": "15px",
  "--arbor-text-body": "14px",
  "--arbor-text-small": "13px",
  "--arbor-text-caption": "12px",
  "--arbor-text-prose-h1": "19px",
  "--arbor-text-prose-h2": "17px",
  "--arbor-text-prose-h3": "15px",
  "--arbor-text-prose-body": "14.5px",
  "--arbor-space-1": "4px",
  "--arbor-space-2": "8px",
  "--arbor-space-3": "12px",
  "--arbor-space-4": "16px",
  "--arbor-space-5": "24px",
  "--arbor-space-6": "36px",
  "--arbor-radius": "10px",
  "--arbor-radius-small": "7px",
  "--arbor-radius-large": "14px",
  "--arbor-row-height": "36px",
  "--arbor-shadow":
    "0 1px 2px rgba(20, 20, 18, 0.04), 0 0 0 1px rgba(20, 20, 18, 0.04)",
  "--arbor-shadow-float":
    "0 12px 36px -4px rgba(20, 20, 18, 0.12), 0 2px 8px -2px rgba(20, 20, 18, 0.06)",
} as const;

export type TokenName = keyof typeof TOKENS;
export type TokenValue = (typeof TOKENS)[TokenName];
export type TokenMap = typeof TOKENS;

export const DARK_TOKENS: Readonly<Record<TokenName, string>> = {
  "--arbor-paper": "#111211",
  "--arbor-paper-2": "#191c1b",
  "--arbor-surface": "#1b1d1c",
  "--arbor-surface-raised": "#242826",
  "--arbor-ink": "#ecece8",
  "--arbor-ink-soft": "#a8a8a0",
  "--arbor-on-primary": "#ffffff",
  "--arbor-line": "#262927",
  "--arbor-line-strong": "#6e726e",
  "--arbor-leaf": "#1d6b52",
  "--arbor-leaf-hover": "#175642",
  "--arbor-leaf-bright": "#74b89b",
  "--arbor-leaf-pale": "#182620",
  "--arbor-branch": "#84bfa5",
  "--arbor-attention": "#dfa04b",
  "--arbor-danger": "#b83b35",
  "--arbor-danger-hover": "#992f2a",
  "--arbor-danger-ink": "#e58b86",
  "--arbor-muted": "#96968e",
  "--arbor-sky": "#7cb7d4",
  "--arbor-focus": "#74b89b",
  "--arbor-rail": "#161817",
  "--arbor-rail-raised": "#0e100f",
  "--arbor-rail-line": "#232624",
  "--arbor-rail-ink": "#ecece8",
  "--arbor-rail-muted": "#96968e",
  "--arbor-font-sans": TOKENS["--arbor-font-sans"],
  "--arbor-font-serif": TOKENS["--arbor-font-serif"],
  "--arbor-font-mono": TOKENS["--arbor-font-mono"],
  "--arbor-text-display": TOKENS["--arbor-text-display"],
  "--arbor-text-title": TOKENS["--arbor-text-title"],
  "--arbor-text-body": TOKENS["--arbor-text-body"],
  "--arbor-text-small": TOKENS["--arbor-text-small"],
  "--arbor-text-caption": TOKENS["--arbor-text-caption"],
  "--arbor-text-prose-h1": TOKENS["--arbor-text-prose-h1"],
  "--arbor-text-prose-h2": TOKENS["--arbor-text-prose-h2"],
  "--arbor-text-prose-h3": TOKENS["--arbor-text-prose-h3"],
  "--arbor-text-prose-body": TOKENS["--arbor-text-prose-body"],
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
    "0 1px 2px rgba(0, 0, 0, 0.28), 0 0 0 1px rgba(255, 255, 255, 0.06)",
  "--arbor-shadow-float":
    "0 18px 48px -4px rgba(0, 0, 0, 0.56), 0 4px 12px -2px rgba(0, 0, 0, 0.35)",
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
