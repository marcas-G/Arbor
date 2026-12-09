/** Build a concise unified diff preview around the changed region of a text file. */
export const buildEditDiffPreview = (
  before: string,
  after: string,
  maxChars = 2000,
): string => {
  const beforeLines = before.split(/\r?\n/u);
  const afterLines = after.split(/\r?\n/u);

  let prefix = 0;
  const minLen = Math.min(beforeLines.length, afterLines.length);
  while (prefix < minLen && beforeLines[prefix] === afterLines[prefix]) {
    prefix += 1;
  }

  let suffix = 0;
  while (
    suffix < minLen - prefix &&
    beforeLines[beforeLines.length - 1 - suffix] ===
      afterLines[afterLines.length - 1 - suffix]
  ) {
    suffix += 1;
  }

  if (prefix === beforeLines.length && prefix === afterLines.length) {
    return "";
  }

  const ctxStart = Math.max(0, prefix - 2);
  const beforeEnd = beforeLines.length - suffix;
  const afterEnd = afterLines.length - suffix;
  const trailCount = Math.min(2, suffix);
  const oldCount = beforeEnd - ctxStart + trailCount;
  const newCount = afterEnd - ctxStart + trailCount;

  const lines: string[] = [
    `@@ -${ctxStart + 1},${oldCount} +${ctxStart + 1},${newCount} @@`,
  ];
  for (let i = ctxStart; i < prefix; i += 1) {
    lines.push(`  ${beforeLines[i] ?? ""}`);
  }
  for (let i = prefix; i < beforeEnd; i += 1) {
    lines.push(`-${beforeLines[i] ?? ""}`);
  }
  for (let i = prefix; i < afterEnd; i += 1) {
    lines.push(`+${afterLines[i] ?? ""}`);
  }
  for (let i = 0; i < trailCount; i += 1) {
    lines.push(`  ${beforeLines[beforeEnd + i] ?? ""}`);
  }

  const diff = lines.join("\n");
  if (diff.length <= maxChars) {
    return diff;
  }
  const suffixMarker = "\n...[diff truncated]";
  const limit = Math.max(0, maxChars - suffixMarker.length);
  return `${diff.slice(0, limit)}${suffixMarker}`;
};
