import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
} from "node:fs";
import { join, posix, resolve } from "node:path";
import { inflateSync } from "node:zlib";

export type GitObjectType = "commit" | "tree" | "blob" | "tag";

export interface GitRawObject {
  readonly type: GitObjectType;
  readonly body: Uint8Array;
}

export interface GitPackReader {
  readonly readObject: (oid: string) => GitRawObject | null;
}

const IDX_MAGIC = 0xff744f63;
const MAX_DELTA_DEPTH = 32;

const OBJ_TYPE_MAP: Record<number, GitObjectType> = {
  1: "commit",
  2: "tree",
  3: "blob",
  4: "tag",
};

interface ParsedPackIndex {
  readonly idxBuf: Buffer;
  readonly count: number;
  readonly packPath: string;
  readonly sortedOffsets: number[];
  readonly fanoutOffset: number;
  readonly oidsOffset: number;
  readonly offsets32Offset: number;
  readonly offsets64Offset: number;
}

const compareBytes = (a: Uint8Array, bOffset: number, b: Buffer): number => {
  for (let i = 0; i < 20; i += 1) {
    const av = a[i] ?? 0;
    const bv = b[bOffset + i] ?? 0;
    if (av !== bv) return av - bv;
  }
  return 0;
};

const readOffsetAtEntry = (
  idx: ParsedPackIndex,
  entryIndex: number,
): number => {
  const raw32 = idx.idxBuf.readUInt32BE(idx.offsets32Offset + entryIndex * 4);
  if ((raw32 & 0x80000000) === 0) return raw32;
  const idx64 = raw32 & 0x7fffffff;
  const hi = idx.idxBuf.readUInt32BE(idx.offsets64Offset + idx64 * 8);
  const lo = idx.idxBuf.readUInt32BE(idx.offsets64Offset + idx64 * 8 + 4);
  return hi * 0x100000000 + lo;
};

const parsePackIndex = (
  idxPath: string,
  packPath: string,
): ParsedPackIndex | null => {
  try {
    const idxBuf = readFileSync(idxPath);
    if (idxBuf.length < 1072) return null;
    if (idxBuf.readUInt32BE(0) !== IDX_MAGIC) return null;
    if (idxBuf.readUInt32BE(4) !== 2) return null;
    const fanoutOffset = 8;
    const count = idxBuf.readUInt32BE(fanoutOffset + 255 * 4);
    const oidsOffset = fanoutOffset + 256 * 4;
    const crcOffset = oidsOffset + count * 20;
    const offsets32Offset = crcOffset + count * 4;
    const offsets64Offset = offsets32Offset + count * 4;
    if (offsets64Offset + 40 > idxBuf.length) return null;
    const parsed: ParsedPackIndex = {
      idxBuf,
      count,
      packPath,
      sortedOffsets: [],
      fanoutOffset,
      oidsOffset,
      offsets32Offset,
      offsets64Offset,
    };
    const offsets = new Array<number>(count);
    for (let i = 0; i < count; i += 1) {
      offsets[i] = readOffsetAtEntry(parsed, i);
    }
    offsets.sort((a, b) => a - b);
    return { ...parsed, sortedOffsets: offsets };
  } catch {
    return null;
  }
};

const lookupOidOffset = (
  idx: ParsedPackIndex,
  oidBytes: Uint8Array,
): number | null => {
  const firstByte = oidBytes[0] ?? 0;
  const start =
    firstByte === 0
      ? 0
      : idx.idxBuf.readUInt32BE(idx.fanoutOffset + (firstByte - 1) * 4);
  const end = idx.idxBuf.readUInt32BE(idx.fanoutOffset + firstByte * 4);
  let lo = start;
  let hi = end - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const cmp = compareBytes(oidBytes, idx.oidsOffset + mid * 20, idx.idxBuf);
    if (cmp === 0) return readOffsetAtEntry(idx, mid);
    if (cmp < 0) hi = mid - 1;
    else lo = mid + 1;
  }
  return null;
};

const findNextOffset = (
  sortedOffsets: readonly number[],
  offset: number,
  packFileSize: number,
): number => {
  let lo = 0;
  let hi = sortedOffsets.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const v = sortedOffsets[mid] ?? -1;
    if (v <= offset) lo = mid + 1;
    else hi = mid - 1;
  }
  const next = sortedOffsets[lo];
  const maxBodyEnd = Math.max(offset, packFileSize - 20);
  return next !== undefined && next <= maxBodyEnd ? next : maxBodyEnd;
};

const readVarInt = (
  buf: Uint8Array,
  startPos: number,
): { readonly value: number; readonly nextPos: number } => {
  let pos = startPos;
  let value = 0;
  let shift = 0;
  while (pos < buf.length) {
    const byte = buf[pos] ?? 0;
    pos += 1;
    value += (byte & 0x7f) * 2 ** shift;
    if ((byte & 0x80) === 0) break;
    shift += 7;
  }
  return { value, nextPos: pos };
};

const applyGitDelta = (base: Uint8Array, delta: Uint8Array): Uint8Array => {
  const baseSizeInfo = readVarInt(delta, 0);
  const targetSizeInfo = readVarInt(delta, baseSizeInfo.nextPos);
  if (baseSizeInfo.value !== base.length) {
    throw new Error("git delta base length mismatch");
  }
  const out = new Uint8Array(targetSizeInfo.value);
  let outPos = 0;
  let pos = targetSizeInfo.nextPos;
  while (pos < delta.length) {
    const cmd = delta[pos] ?? 0;
    pos += 1;
    if ((cmd & 0x80) !== 0) {
      let cpOffset = 0;
      let cpSize = 0;
      if ((cmd & 0x01) !== 0) {
        cpOffset += delta[pos] ?? 0;
        pos += 1;
      }
      if ((cmd & 0x02) !== 0) {
        cpOffset += (delta[pos] ?? 0) * 0x100;
        pos += 1;
      }
      if ((cmd & 0x04) !== 0) {
        cpOffset += (delta[pos] ?? 0) * 0x10000;
        pos += 1;
      }
      if ((cmd & 0x08) !== 0) {
        cpOffset += (delta[pos] ?? 0) * 0x1000000;
        pos += 1;
      }
      if ((cmd & 0x10) !== 0) {
        cpSize += delta[pos] ?? 0;
        pos += 1;
      }
      if ((cmd & 0x20) !== 0) {
        cpSize += (delta[pos] ?? 0) * 0x100;
        pos += 1;
      }
      if ((cmd & 0x40) !== 0) {
        cpSize += (delta[pos] ?? 0) * 0x10000;
        pos += 1;
      }
      if (cpSize === 0) cpSize = 0x10000;
      out.set(base.subarray(cpOffset, cpOffset + cpSize), outPos);
      outPos += cpSize;
    } else if (cmd > 0) {
      out.set(delta.subarray(pos, pos + cmd), outPos);
      pos += cmd;
      outPos += cmd;
    } else {
      throw new Error("invalid git delta opcode 0");
    }
  }
  if (outPos !== out.length) {
    throw new Error("git delta target length mismatch");
  }
  return out;
};

export const makeGitPackReader = (
  commonDir: string,
  readLoose?: (oid: string) => GitRawObject | null,
): GitPackReader => {
  let cachedIndices: ParsedPackIndex[] | null = null;

  const getIndices = (): readonly ParsedPackIndex[] => {
    if (cachedIndices !== null) return cachedIndices;
    const packDir = join(commonDir, "objects", "pack");
    const list: ParsedPackIndex[] = [];
    if (existsSync(packDir)) {
      try {
        for (const entry of readdirSync(packDir)) {
          if (!entry.endsWith(".idx")) continue;
          const base = entry.slice(0, -4);
          const idxPath = join(packDir, entry);
          const packPath = join(packDir, `${base}.pack`);
          if (!existsSync(packPath)) continue;
          const parsed = parsePackIndex(idxPath, packPath);
          if (parsed !== null) list.push(parsed);
        }
      } catch {
        // ignore unreadable pack dir
      }
    }
    cachedIndices = list;
    return list;
  };

  const readPackAtOffset = (
    idx: ParsedPackIndex,
    offset: number,
    depth: number,
  ): GitRawObject | null => {
    if (depth > MAX_DELTA_DEPTH || offset < 12) return null;
    let fd: number | null = null;
    try {
      fd = openSync(idx.packPath, "r");
      const size = fstatSync(fd).size;
      const endOffset = findNextOffset(idx.sortedOffsets, offset, size);
      const len = Math.max(0, endOffset - offset);
      if (len === 0) return null;
      const slice = Buffer.allocUnsafe(len);
      const bytesRead = readSync(fd, slice, 0, len, offset);
      closeSync(fd);
      fd = null;
      if (bytesRead <= 0) return null;
      const chunk = slice.subarray(0, bytesRead);
      let pos = 0;
      const first = chunk[pos] ?? 0;
      pos += 1;
      const typeCode = (first >> 4) & 0x07;
      let cont = (first & 0x80) !== 0;
      while (cont && pos < chunk.length) {
        const b = chunk[pos] ?? 0;
        pos += 1;
        cont = (b & 0x80) !== 0;
      }

      if (typeCode === 6) {
        let b = chunk[pos] ?? 0;
        pos += 1;
        let negOffset = b & 0x7f;
        while ((b & 0x80) !== 0 && pos < chunk.length) {
          b = chunk[pos] ?? 0;
          pos += 1;
          negOffset = (negOffset + 1) * 128 + (b & 0x7f);
        }
        const delta = new Uint8Array(inflateSync(chunk.subarray(pos)));
        const baseObj = readPackAtOffset(idx, offset - negOffset, depth + 1);
        if (baseObj === null) return null;
        return {
          type: baseObj.type,
          body: applyGitDelta(baseObj.body, delta),
        };
      }

      if (typeCode === 7) {
        if (pos + 20 > chunk.length) return null;
        const baseOid = chunk.subarray(pos, pos + 20).toString("hex");
        pos += 20;
        const delta = new Uint8Array(inflateSync(chunk.subarray(pos)));
        const baseObj = readByOid(baseOid, depth + 1);
        if (baseObj === null) return null;
        return {
          type: baseObj.type,
          body: applyGitDelta(baseObj.body, delta),
        };
      }

      const typeName = OBJ_TYPE_MAP[typeCode];
      if (typeName === undefined) return null;
      const body = new Uint8Array(inflateSync(chunk.subarray(pos)));
      return { type: typeName, body };
    } catch {
      return null;
    } finally {
      if (fd !== null) {
        try {
          closeSync(fd);
        } catch {
          // ignore close errors
        }
      }
    }
  };

  const readByOid = (oid: string, depth: number): GitRawObject | null => {
    if (!/^[0-9a-f]{40}$/u.test(oid) || depth > MAX_DELTA_DEPTH) return null;
    const oidBytes = Buffer.from(oid, "hex");
    for (const idx of getIndices()) {
      const offset = lookupOidOffset(idx, oidBytes);
      if (offset !== null) {
        const fromPack = readPackAtOffset(idx, offset, depth);
        if (fromPack !== null) return fromPack;
      }
    }
    return readLoose?.(oid) ?? null;
  };

  return {
    readObject: (oid: string) => readByOid(oid, 0),
  };
};

const readRegularTextBounded = (
  filePath: string,
  maxBytes = 4096,
): string | null => {
  const fd = openSync(
    filePath,
    constants.O_RDONLY |
      (constants.O_NOFOLLOW ?? 0) |
      (constants.O_NONBLOCK ?? 0),
  );
  try {
    if (!fstatSync(fd).isFile()) return null;
    const buffer = Buffer.allocUnsafe(maxBytes);
    const bytesRead = readSync(fd, buffer, 0, maxBytes, 0);
    return buffer.subarray(0, bytesRead).toString("utf8");
  } finally {
    closeSync(fd);
  }
};

export const resolveGitDirs = (
  cwd: string,
): { readonly gitDir: string; readonly commonDir: string } | null => {
  const dotGit = join(cwd, ".git");
  try {
    const fd = openSync(
      dotGit,
      constants.O_RDONLY |
        (constants.O_NOFOLLOW ?? 0) |
        (constants.O_NONBLOCK ?? 0),
    );
    let raw: string | null = null;
    try {
      const st = fstatSync(fd);
      if (st.isDirectory()) {
        return { gitDir: dotGit, commonDir: dotGit };
      }
      if (!st.isFile()) return null;
      const buffer = Buffer.allocUnsafe(4096);
      const bytesRead = readSync(fd, buffer, 0, 4096, 0);
      raw = buffer.subarray(0, bytesRead).toString("utf8");
    } finally {
      closeSync(fd);
    }
    const match = /^gitdir:\s*(.+)$/mu.exec(raw);
    const target = match?.[1]?.trim();
    if (target === undefined || target.length === 0) return null;
    const gitDir = resolve(cwd, target);
    if (!existsSync(gitDir)) return null;
    const commonFile = join(gitDir, "commondir");
    try {
      const commonRaw = readRegularTextBounded(commonFile);
      const commonRel = commonRaw?.trim();
      if (commonRel !== undefined && commonRel.length > 0) {
        const commonDir = resolve(gitDir, commonRel);
        if (existsSync(commonDir)) return { gitDir, commonDir };
      }
    } catch {
      // Optional commondir absent; fall back to gitDir.
    }
    return { gitDir, commonDir: gitDir };
  } catch {
    return null;
  }
};

export const readLooseGitObject = (
  commonDir: string,
  oid: string,
): GitRawObject | null => {
  if (!/^[0-9a-f]{40}$/u.test(oid)) return null;
  const objPath = join(commonDir, "objects", oid.slice(0, 2), oid.slice(2));
  try {
    const inflated = inflateSync(readFileSync(objPath));
    const nul = inflated.indexOf(0);
    if (nul < 0) return null;
    const header = inflated.subarray(0, nul).toString("utf8");
    const space = header.indexOf(" ");
    const type = space > 0 ? header.slice(0, space) : header;
    if (
      type !== "commit" &&
      type !== "tree" &&
      type !== "blob" &&
      type !== "tag"
    ) {
      return null;
    }
    return { type, body: new Uint8Array(inflated.subarray(nul + 1)) };
  } catch {
    return null;
  }
};

export const makeGitObjectLookup = (
  commonDir: string,
): ((oid: string) => GitRawObject | null) => {
  const readLoose = (oid: string): GitRawObject | null =>
    readLooseGitObject(commonDir, oid);
  const packReader = makeGitPackReader(commonDir, readLoose);
  return (oid: string): GitRawObject | null =>
    readLoose(oid) ?? packReader.readObject(oid);
};

export const resolveHeadOid = (
  gitDir: string,
  commonDir: string,
): string | null => {
  try {
    const headRaw = readFileSync(join(gitDir, "HEAD"), "utf8").trim();
    if (/^[0-9a-f]{40}$/u.test(headRaw)) return headRaw;
    if (!headRaw.startsWith("ref: ")) return null;
    const refName = headRaw.slice(5).trim();
    for (const base of [gitDir, commonDir]) {
      const refPath = join(base, refName);
      if (existsSync(refPath)) {
        const val = readFileSync(refPath, "utf8").trim();
        if (/^[0-9a-f]{40}$/u.test(val)) return val;
      }
    }
    const packedPath = join(commonDir, "packed-refs");
    if (existsSync(packedPath)) {
      for (const line of readFileSync(packedPath, "utf8").split("\n")) {
        if (line.length === 0 || line.startsWith("#") || line.startsWith("^")) {
          continue;
        }
        const [oid, name] = line.trim().split(/\s+/u);
        if (
          name === refName &&
          oid !== undefined &&
          /^[0-9a-f]{40}$/u.test(oid)
        ) {
          return oid;
        }
      }
    }
    return null;
  } catch {
    return null;
  }
};

export const readTreeRecursive = (
  readGitObject: (oid: string) => GitRawObject | null,
  treeOid: string,
  prefix: string,
  out: Map<string, string>,
): boolean => {
  const obj = readGitObject(treeOid);
  if (obj === null || obj.type !== "tree") return false;
  const buf = Buffer.from(obj.body);
  let pos = 0;
  while (pos < buf.length) {
    const space = buf.indexOf(0x20, pos);
    if (space < 0) break;
    const mode = buf.subarray(pos, space).toString("utf8");
    const nul = buf.indexOf(0x00, space + 1);
    if (nul < 0 || nul + 21 > buf.length) break;
    const name = buf.subarray(space + 1, nul).toString("utf8");
    const childOid = buf.subarray(nul + 1, nul + 21).toString("hex");
    pos = nul + 21;
    const rel = prefix.length === 0 ? name : posix.join(prefix, name);
    if (mode === "40000" || mode === "040000") {
      readTreeRecursive(readGitObject, childOid, rel, out);
    } else if (mode === "120000" || mode === "160000") {
    } else {
      out.set(rel, childOid);
    }
  }
  return true;
};

export const readGitIndex = (gitDir: string): Map<string, string> => {
  const out = new Map<string, string>();
  const indexPath = join(gitDir, "index");
  try {
    const buf = readFileSync(indexPath);
    if (buf.length < 12 || buf.subarray(0, 4).toString("utf8") !== "DIRC") {
      return out;
    }
    const version = buf.readUInt32BE(4);
    if (version !== 2 && version !== 3) return out;
    const count = buf.readUInt32BE(8);
    let offset = 12;
    for (let i = 0; i < count && offset + 62 <= buf.length; i += 1) {
      const entryStart = offset;
      const sha1 = buf
        .subarray(entryStart + 40, entryStart + 60)
        .toString("hex");
      const flags = buf.readUInt16BE(entryStart + 60);
      const extended = version >= 3 && (flags & 0x4000) !== 0;
      const pathStart = entryStart + (extended ? 64 : 62);
      const nul = buf.indexOf(0x00, pathStart);
      if (nul < 0) break;
      const rel = buf.subarray(pathStart, nul).toString("utf8");
      out.set(rel, sha1);
      const lenWithoutPad = nul - entryStart;
      offset = entryStart + Math.floor((lenWithoutPad + 8) / 8) * 8;
    }
  } catch {
    // Missing or unreadable index falls back cleanly.
  }
  return out;
};
