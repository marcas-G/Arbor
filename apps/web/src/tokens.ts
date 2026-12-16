/**
 * TR-WPU-A / TR-WPU-V1 product design tokens — single source of truth for
 * both the Classic Light theme (`TOKENS`) and Classic Dark theme (`DARK_TOKENS`).
 * `src/tokens.css` mirrors both blocks; `test/tokens.test.ts` enforces
 * lockstep, WCAG 2.1 AA contrast, and zero color/font-size literals anywhere
 * else under `src/`.
 */
export const TOKENS = {
  "--arbor-paper": "#f7f8fa",
  "--arbor-paper-2": "#eef0f5",
  "--arbor-surface": "#ffffff",
  "--arbor-surface-raised": "#ffffff",
  "--arbor-ink": "#111318",
  "--arbor-ink-soft": "#4b5262",
  "--arbor-on-primary": "#ffffff",
  "--arbor-line": "#e2e5ed",
  "--arbor-line-strong": "#6e7687",
  "--arbor-leaf": "#1d4ed8",
  "--arbor-leaf-hover": "#1e40af",
  "--arbor-leaf-bright": "#1d4ed8",
  "--arbor-leaf-pale": "#eaf0fd",
  "--arbor-branch": "#3c5680",
  "--arbor-attention": "#8f4f05",
  "--arbor-danger": "#b91c1c",
  "--arbor-danger-hover": "#991b1b",
  "--arbor-danger-ink": "#a81d1d",
  "--arbor-muted": "#586071",
  "--arbor-sky": "#1e5a8a",
  "--arbor-focus": "#1d4ed8",
  "--arbor-rail": "#f1f3f7",
  "--arbor-rail-raised": "#e6e9f0",
  "--arbor-rail-line": "#dde1e9",
  "--arbor-rail-ink": "#111318",
  "--arbor-rail-muted": "#586071",
  "--arbor-font-sans":
    '"Noto Sans SC Variable", Inter, ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif',
  "--arbor-font-serif":
    '"Palatino Linotype", "Iowan Old Style", Palatino, Georgia, serif',
  "--arbor-font-mono":
    '"Cascadia Code", Menlo, Consolas, "Noto Sans Mono CJK SC", "Noto Sans SC Variable", ui-monospace, monospace',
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
    "0 1px 2px rgba(15, 23, 42, 0.04), 0 0 0 1px rgba(15, 23, 42, 0.04)",
  "--arbor-shadow-float":
    "0 12px 36px -4px rgba(15, 23, 42, 0.12), 0 2px 8px -2px rgba(15, 23, 42, 0.06)",
} as const;

export type TokenName = keyof typeof TOKENS;
export type TokenValue = (typeof TOKENS)[TokenName];
export type TokenMap = typeof TOKENS;

export const DARK_TOKENS: Readonly<Record<TokenName, string>> = {
  "--arbor-paper": "#0d0f13",
  "--arbor-paper-2": "#141820",
  "--arbor-surface": "#181c24",
  "--arbor-surface-raised": "#202530",
  "--arbor-ink": "#eef1f6",
  "--arbor-ink-soft": "#a8b0bf",
  "--arbor-on-primary": "#ffffff",
  "--arbor-line": "#252b38",
  "--arbor-line-strong": "#6e7789",
  "--arbor-leaf": "#2563eb",
  "--arbor-leaf-hover": "#1d4ed8",
  "--arbor-leaf-bright": "#7cb4ff",
  "--arbor-leaf-pale": "#172236",
  "--arbor-branch": "#92b4dc",
  "--arbor-attention": "#e3a94c",
  "--arbor-danger": "#b93832",
  "--arbor-danger-hover": "#9b2c27",
  "--arbor-danger-ink": "#f0908b",
  "--arbor-muted": "#949dad",
  "--arbor-sky": "#7eb8ea",
  "--arbor-focus": "#7cb4ff",
  "--arbor-rail": "#11141a",
  "--arbor-rail-raised": "#1c212c",
  "--arbor-rail-line": "#222834",
  "--arbor-rail-ink": "#eef1f6",
  "--arbor-rail-muted": "#949dad",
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
