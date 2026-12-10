const MAX_LCS_CELLS = 2_500_000;

export const decodeValidUtf8 = (bytes: Uint8Array): string | undefined => {
  try {
    return new TextDecoder("utf-8", {
      fatal: true,
      ignoreBOM: false,
    }).decode(bytes);
  } catch {
    return undefined;
  }
};

export const isLikelyBinary = (bytes: Uint8Array): boolean => {
  const limit = Math.min(bytes.byteLength, 2048);
  for (let i = 0; i < limit; i += 1) {
    if (bytes[i] === 0) return true;
  }
  return false;
};

const splitBytesToLines = (bytes: Uint8Array): ReadonlyArray<string> => {
  if (bytes.byteLength === 0) return [];
  const text = new TextDecoder().decode(bytes).replace(/\n$/u, "");
  return text.split("\n");
};

export const renderUnifiedDiff = (
  relPath: string,
  oldBytes: Uint8Array | undefined,
  newBytes: Uint8Array | undefined,
): string => {
  if (
    (oldBytes !== undefined && isLikelyBinary(oldBytes)) ||
    (newBytes !== undefined && isLikelyBinary(newBytes))
  ) {
    const labelA = oldBytes === undefined ? "/dev/null" : `a/${relPath}`;
    const labelB = newBytes === undefined ? "/dev/null" : `b/${relPath}`;
    return `Binary files ${labelA} and ${labelB} differ\n`;
  }
  const aLines = oldBytes === undefined ? [] : splitBytesToLines(oldBytes);
  const bLines = newBytes === undefined ? [] : splitBytesToLines(newBytes);
  const headerA = oldBytes === undefined ? "/dev/null" : `a/${relPath}`;
  const headerB = newBytes === undefined ? "/dev/null" : `b/${relPath}`;

  if (oldBytes === undefined) {
    if (bLines.length === 0) return "";
    return [
      `--- ${headerA}`,
      `+++ ${headerB}`,
      `@@ -0,0 +1,${bLines.length} @@`,
      ...bLines.map((line) => `+${line}`),
      "",
    ].join("\n");
  }
  if (newBytes === undefined) {
    if (aLines.length === 0) return "";
    return [
      `--- ${headerA}`,
      `+++ ${headerB}`,
      `@@ -1,${aLines.length} +0,0 @@`,
      ...aLines.map((line) => `-${line}`),
      "",
    ].join("\n");
  }

  const m = aLines.length;
  const n = bLines.length;
  if (m * n > MAX_LCS_CELLS) {
    return [
      `--- ${headerA}`,
      `+++ ${headerB}`,
      `@@ -1,${m} +1,${n} @@`,
      ...aLines.map((line) => `-${line}`),
      ...bLines.map((line) => `+${line}`),
      "",
    ].join("\n");
  }

  const stride = n + 1;
  const dp = new Uint32Array((m + 1) * stride);
  for (let i = m - 1; i >= 0; i -= 1) {
    const row = i * stride;
    const nextRow = (i + 1) * stride;
    for (let j = n - 1; j >= 0; j -= 1) {
      if (aLines[i] === bLines[j]) {
        dp[row + j] = (dp[nextRow + j + 1] ?? 0) + 1;
      } else {
        const down = dp[nextRow + j] ?? 0;
        const right = dp[row + j + 1] ?? 0;
        dp[row + j] = down >= right ? down : right;
      }
    }
  }

  type Op = { readonly kind: " " | "-" | "+"; readonly line: string };
  const ops: Op[] = [];
  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    if (aLines[i] === bLines[j]) {
      ops.push({ kind: " ", line: aLines[i] ?? "" });
      i += 1;
      j += 1;
    } else if (
      (dp[(i + 1) * stride + j] ?? 0) >= (dp[i * stride + j + 1] ?? 0)
    ) {
      ops.push({ kind: "-", line: aLines[i] ?? "" });
      i += 1;
    } else {
      ops.push({ kind: "+", line: bLines[j] ?? "" });
      j += 1;
    }
  }
  while (i < m) {
    ops.push({ kind: "-", line: aLines[i] ?? "" });
    i += 1;
  }
  while (j < n) {
    ops.push({ kind: "+", line: bLines[j] ?? "" });
    j += 1;
  }

  const changedIndices: number[] = [];
  for (let k = 0; k < ops.length; k += 1) {
    if (ops[k]?.kind !== " ") changedIndices.push(k);
  }
  if (changedIndices.length === 0) return "";

  const out: string[] = [`--- ${headerA}`, `+++ ${headerB}`];
  const context = 3;
  let idx = 0;
  while (idx < changedIndices.length) {
    const firstChanged = changedIndices[idx] ?? 0;
    let endChanged = firstChanged;
    while (
      idx + 1 < changedIndices.length &&
      (changedIndices[idx + 1] ?? 0) <= endChanged + context * 2 + 1
    ) {
      idx += 1;
      endChanged = changedIndices[idx] ?? endChanged;
    }
    const startOp = Math.max(0, firstChanged - context);
    const stopOp = Math.min(ops.length - 1, endChanged + context);

    let oldStart = 1;
    let newStart = 1;
    for (let k = 0; k < startOp; k += 1) {
      const kind = ops[k]?.kind;
      if (kind !== "+") oldStart += 1;
      if (kind !== "-") newStart += 1;
    }
    let oldCount = 0;
    let newCount = 0;
    const body: string[] = [];
    for (let k = startOp; k <= stopOp; k += 1) {
      const op = ops[k];
      if (op === undefined) continue;
      if (op.kind !== "+") oldCount += 1;
      if (op.kind !== "-") newCount += 1;
      body.push(`${op.kind}${op.line}`);
    }
    out.push(
      `@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`,
      ...body,
    );
    idx += 1;
  }
  out.push("");
  return out.join("\n");
};

interface DiffHunk {
  readonly baseStart: number;
  readonly baseEnd: number;
  readonly insertLines: ReadonlyArray<string>;
}

const parseTextLines = (
  text: string,
): {
  readonly lines: ReadonlyArray<string>;
  readonly endsWithNewline: boolean;
} => {
  const endsWithNewline = text.endsWith("\n");
  const body = endsWithNewline ? text.slice(0, -1) : text;
  return {
    lines: body.length === 0 ? [] : body.split("\n"),
    endsWithNewline,
  };
};

const extractDiffHunks = (
  baseLines: ReadonlyArray<string>,
  targetLines: ReadonlyArray<string>,
): ReadonlyArray<DiffHunk> | undefined => {
  const m = baseLines.length;
  const n = targetLines.length;
  if (m * n > MAX_LCS_CELLS) return undefined;

  const stride = n + 1;
  const dp = new Uint32Array((m + 1) * stride);
  for (let i = m - 1; i >= 0; i -= 1) {
    const row = i * stride;
    const nextRow = (i + 1) * stride;
    for (let j = n - 1; j >= 0; j -= 1) {
      if (baseLines[i] === targetLines[j]) {
        dp[row + j] = (dp[nextRow + j + 1] ?? 0) + 1;
      } else {
        const down = dp[nextRow + j] ?? 0;
        const right = dp[row + j + 1] ?? 0;
        dp[row + j] = down >= right ? down : right;
      }
    }
  }

  const hunks: Array<DiffHunk> = [];
  let i = 0;
  let j = 0;
  let pendingStart: number | undefined;
  let pendingEnd = 0;
  let pendingInsert: string[] = [];

  const flush = () => {
    if (pendingStart !== undefined) {
      hunks.push({
        baseStart: pendingStart,
        baseEnd: pendingEnd,
        insertLines: pendingInsert,
      });
      pendingStart = undefined;
      pendingInsert = [];
    }
  };

  while (i < m && j < n) {
    if (baseLines[i] === targetLines[j]) {
      flush();
      i += 1;
      j += 1;
    } else if (
      (dp[(i + 1) * stride + j] ?? 0) >= (dp[i * stride + j + 1] ?? 0)
    ) {
      if (pendingStart === undefined) pendingStart = i;
      pendingEnd = i + 1;
      i += 1;
    } else {
      if (pendingStart === undefined) {
        pendingStart = i;
        pendingEnd = i;
      }
      pendingInsert.push(targetLines[j] ?? "");
      j += 1;
    }
  }
  while (i < m) {
    if (pendingStart === undefined) pendingStart = i;
    pendingEnd = i + 1;
    i += 1;
  }
  while (j < n) {
    if (pendingStart === undefined) {
      pendingStart = i;
      pendingEnd = i;
    }
    pendingInsert.push(targetLines[j] ?? "");
    j += 1;
  }
  flush();
  return hunks;
};

const hunksEqual = (left: DiffHunk, right: DiffHunk): boolean =>
  left.baseStart === right.baseStart &&
  left.baseEnd === right.baseEnd &&
  left.insertLines.length === right.insertLines.length &&
  left.insertLines.every((line, index) => line === right.insertLines[index]);

const hunkStrictlyBefore = (earlier: DiffHunk, later: DiffHunk): boolean => {
  if (earlier.baseEnd < later.baseStart) return true;
  return (
    earlier.baseEnd === later.baseStart &&
    earlier.baseStart < earlier.baseEnd &&
    later.baseStart < later.baseEnd
  );
};

export type ThreeWayTextMergeResult =
  | { readonly _tag: "Merged"; readonly text: string }
  | { readonly _tag: "Conflict" };

export interface ThreeWayConflictHunk {
  readonly baseStartLine: number;
  readonly baseEndLine: number;
  readonly parentLines: ReadonlyArray<string>;
  readonly childLines: ReadonlyArray<string>;
}

export type ThreeWayConflictRenderResult =
  | { readonly _tag: "Merged"; readonly text: string }
  | {
      readonly _tag: "Conflict";
      readonly markedText: string;
      readonly conflictCount: number;
      readonly hunks: ReadonlyArray<ThreeWayConflictHunk>;
    };

const CONFLICT_MARKER_LINE_RE = /^(?:<{7}(?: |$)|={7}$|>{7}(?: |$))/mu;

/** Fail-closed check for unresolved standard Git-style conflict markers. */
export const hasConflictMarkers = (text: string): boolean =>
  CONFLICT_MARKER_LINE_RE.test(text);

/**
 * Deterministic, fail-closed 3-way line merge for Child/Parent changeset
 * integration. Non-overlapping line hunks and identical convergent hunks merge
 * cleanly; overlapping modifications or huge-file LCS limits return `Conflict`.
 */
export const mergeThreeWayText = (
  base: string,
  ours: string,
  theirs: string,
): ThreeWayTextMergeResult => {
  if (ours === base) return { _tag: "Merged", text: theirs };
  if (theirs === base) return { _tag: "Merged", text: ours };
  if (ours === theirs) return { _tag: "Merged", text: ours };

  const baseParsed = parseTextLines(base);
  const oursParsed = parseTextLines(ours);
  const theirsParsed = parseTextLines(theirs);

  const oursHunks = extractDiffHunks(baseParsed.lines, oursParsed.lines);
  const theirsHunks = extractDiffHunks(baseParsed.lines, theirsParsed.lines);
  if (oursHunks === undefined || theirsHunks === undefined) {
    return { _tag: "Conflict" };
  }

  const outLines: string[] = [];
  let baseCursor = 0;
  let oi = 0;
  let ti = 0;

  const emitHunk = (hunk: DiffHunk) => {
    for (let k = baseCursor; k < hunk.baseStart; k += 1) {
      outLines.push(baseParsed.lines[k] ?? "");
    }
    for (const line of hunk.insertLines) {
      outLines.push(line);
    }
    baseCursor = hunk.baseEnd;
  };

  while (oi < oursHunks.length && ti < theirsHunks.length) {
    const o = oursHunks[oi] as DiffHunk;
    const t = theirsHunks[ti] as DiffHunk;
    if (hunksEqual(o, t)) {
      emitHunk(o);
      oi += 1;
      ti += 1;
    } else if (hunkStrictlyBefore(o, t)) {
      emitHunk(o);
      oi += 1;
    } else if (hunkStrictlyBefore(t, o)) {
      emitHunk(t);
      ti += 1;
    } else {
      return { _tag: "Conflict" };
    }
  }

  while (oi < oursHunks.length) {
    emitHunk(oursHunks[oi] as DiffHunk);
    oi += 1;
  }
  while (ti < theirsHunks.length) {
    emitHunk(theirsHunks[ti] as DiffHunk);
    ti += 1;
  }
  for (let k = baseCursor; k < baseParsed.lines.length; k += 1) {
    outLines.push(baseParsed.lines[k] ?? "");
  }

  const outEndsWithNewline =
    oursParsed.endsWithNewline !== baseParsed.endsWithNewline
      ? oursParsed.endsWithNewline
      : theirsParsed.endsWithNewline;
  const joined = outLines.join("\n");
  const text =
    outLines.length === 0 ? "" : outEndsWithNewline ? `${joined}\n` : joined;
  return { _tag: "Merged", text };
};

/**
 * Deterministic 3-way merge that renders standard `<<<<<<< / ======= / >>>>>>>`
 * conflict markers and structured conflict hunks whenever `ours` and `theirs`
 * modify overlapping regions relative to `base`.
 */
export const mergeThreeWayTextWithConflicts = (
  base: string,
  ours: string,
  theirs: string,
  labels?: { readonly parentLabel?: string; readonly childLabel?: string },
): ThreeWayConflictRenderResult => {
  const clean = mergeThreeWayText(base, ours, theirs);
  if (clean._tag === "Merged") return clean;

  const parentLabel = labels?.parentLabel ?? "parent";
  const childLabel = labels?.childLabel ?? "child";
  const baseParsed = parseTextLines(base);
  const oursParsed = parseTextLines(ours);
  const theirsParsed = parseTextLines(theirs);

  const oursHunks = extractDiffHunks(baseParsed.lines, oursParsed.lines);
  const theirsHunks = extractDiffHunks(baseParsed.lines, theirsParsed.lines);
  if (oursHunks === undefined || theirsHunks === undefined) {
    const fallbackLines = [
      `<<<<<<< ${parentLabel}`,
      ...oursParsed.lines,
      "=======",
      ...theirsParsed.lines,
      `>>>>>>> ${childLabel}`,
    ];
    return {
      _tag: "Conflict",
      markedText: `${fallbackLines.join("\n")}\n`,
      conflictCount: 1,
      hunks: [
        {
          baseStartLine: 1,
          baseEndLine: Math.max(1, baseParsed.lines.length),
          parentLines: oursParsed.lines,
          childLines: theirsParsed.lines,
        },
      ],
    };
  }

  const outLines: string[] = [];
  const conflictHunks: ThreeWayConflictHunk[] = [];
  let baseCursor = 0;
  let oi = 0;
  let ti = 0;

  const emitCleanHunk = (hunk: DiffHunk) => {
    for (let k = baseCursor; k < hunk.baseStart; k += 1) {
      outLines.push(baseParsed.lines[k] ?? "");
    }
    for (const line of hunk.insertLines) {
      outLines.push(line);
    }
    baseCursor = hunk.baseEnd;
  };

  const applyHunksSlice = (
    clusterStart: number,
    clusterEnd: number,
    hunks: ReadonlyArray<DiffHunk>,
  ): string[] => {
    const rendered: string[] = [];
    let cursor = clusterStart;
    for (const h of hunks) {
      for (let k = cursor; k < h.baseStart; k += 1) {
        rendered.push(baseParsed.lines[k] ?? "");
      }
      for (const line of h.insertLines) {
        rendered.push(line);
      }
      cursor = h.baseEnd;
    }
    for (let k = cursor; k < clusterEnd; k += 1) {
      rendered.push(baseParsed.lines[k] ?? "");
    }
    return rendered;
  };

  while (oi < oursHunks.length && ti < theirsHunks.length) {
    const o = oursHunks[oi] as DiffHunk;
    const t = theirsHunks[ti] as DiffHunk;
    if (hunksEqual(o, t)) {
      emitCleanHunk(o);
      oi += 1;
      ti += 1;
    } else if (hunkStrictlyBefore(o, t)) {
      emitCleanHunk(o);
      oi += 1;
    } else if (hunkStrictlyBefore(t, o)) {
      emitCleanHunk(t);
      ti += 1;
    } else {
      let clusterStart = Math.min(o.baseStart, t.baseStart);
      let clusterEnd = Math.max(o.baseEnd, t.baseEnd);
      const oCluster: DiffHunk[] = [o];
      const tCluster: DiffHunk[] = [t];
      oi += 1;
      ti += 1;
      let expanded = true;
      while (expanded) {
        expanded = false;
        while (oi < oursHunks.length) {
          const nextO = oursHunks[oi] as DiffHunk;
          if (nextO.baseStart <= clusterEnd) {
            oCluster.push(nextO);
            clusterStart = Math.min(clusterStart, nextO.baseStart);
            clusterEnd = Math.max(clusterEnd, nextO.baseEnd);
            oi += 1;
            expanded = true;
          } else {
            break;
          }
        }
        while (ti < theirsHunks.length) {
          const nextT = theirsHunks[ti] as DiffHunk;
          if (nextT.baseStart <= clusterEnd) {
            tCluster.push(nextT);
            clusterStart = Math.min(clusterStart, nextT.baseStart);
            clusterEnd = Math.max(clusterEnd, nextT.baseEnd);
            ti += 1;
            expanded = true;
          } else {
            break;
          }
        }
      }
      for (let k = baseCursor; k < clusterStart; k += 1) {
        outLines.push(baseParsed.lines[k] ?? "");
      }
      const parentLines = applyHunksSlice(clusterStart, clusterEnd, oCluster);
      const childLines = applyHunksSlice(clusterStart, clusterEnd, tCluster);
      outLines.push(`<<<<<<< ${parentLabel}`);
      outLines.push(...parentLines);
      outLines.push("=======");
      outLines.push(...childLines);
      outLines.push(`>>>>>>> ${childLabel}`);
      conflictHunks.push({
        baseStartLine: clusterStart + 1,
        baseEndLine: Math.max(clusterStart + 1, clusterEnd),
        parentLines,
        childLines,
      });
      baseCursor = clusterEnd;
    }
  }

  while (oi < oursHunks.length) {
    emitCleanHunk(oursHunks[oi] as DiffHunk);
    oi += 1;
  }
  while (ti < theirsHunks.length) {
    emitCleanHunk(theirsHunks[ti] as DiffHunk);
    ti += 1;
  }
  for (let k = baseCursor; k < baseParsed.lines.length; k += 1) {
    outLines.push(baseParsed.lines[k] ?? "");
  }

  const outEndsWithNewline =
    oursParsed.endsWithNewline || theirsParsed.endsWithNewline;
  const joined = outLines.join("\n");
  const markedText =
    outLines.length === 0 ? "" : outEndsWithNewline ? `${joined}\n` : joined;
  return {
    _tag: "Conflict",
    markedText,
    conflictCount: conflictHunks.length,
    hunks: conflictHunks,
  };
};
