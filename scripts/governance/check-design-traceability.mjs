import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export const scenariosPath = "docs/design/01-scenarios.md";
export const systemDesignPath = "docs/design/02-system-design.md";
export const detailedDesignPath =
  "docs/design/03-detailed-implementation-design.md";
export const domainsDir = "docs/design/implementation/domains";

const CONTRACT_REF_RE =
  /`(?:03|domains\/[a-z0-9-]+\.md)\s+§\d+(?:[.\d–-]*(?:§\d+)*)?`/gu;
const DOMAIN_FILE_RE = /`domains\/([a-z0-9-]+\.md)\s+§\d+/gu;
const TEST_PATH_RE =
  /`((?:tests|packages|adapters|apps|scripts)\/[A-Za-z0-9._/-]+\.(?:test|spec)\.[A-Za-z0-9]+)`/gu;
const ISSUE_REF_RE = /#\d+/u;

function sliceSection(markdown, headingRe, stopRe) {
  const lines = markdown.split(/\r?\n/u);
  const start = lines.findIndex((line) => headingRe.test(line));
  if (start === -1) return null;
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i += 1) {
    if (stopRe.test(lines[i])) {
      end = i;
      break;
    }
  }
  return lines.slice(start, end).join("\n");
}

export function extractInvariantIds(systemDesignMarkdown) {
  const section = sliceSection(
    systemDesignMarkdown,
    /^##\s+8\.\s+/u,
    /^##\s+\d+\./u,
  );
  if (!section) {
    throw new Error(
      `Cannot find "## 8." invariants section in ${systemDesignPath}`,
    );
  }
  const ids = [];
  for (const line of section.split(/\r?\n/u)) {
    const match = /^(\d+)\.\s+\*\*/u.exec(line.trim());
    if (match) {
      ids.push(`INV-${match[1].padStart(2, "0")}`);
    }
  }
  if (ids.length === 0) {
    throw new Error(`Found 0 numbered invariants in ${systemDesignPath} §8`);
  }
  return ids;
}

export function extractScenarioIds(scenariosMarkdown) {
  const ids = [];
  for (const line of scenariosMarkdown.split(/\r?\n/u)) {
    const match = /^###\s+(S\d+\.\d+)\b/u.exec(line.trim());
    if (match) ids.push(match[1]);
  }
  if (ids.length === 0) {
    throw new Error(`Found 0 scenario subsections (S*.x) in ${scenariosPath}`);
  }
  return ids;
}

function parseMarkdownTableRows(sectionMarkdown) {
  const rows = [];
  for (const rawLine of sectionMarkdown.split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (!line.startsWith("|")) continue;
    const cells = line
      .split("|")
      .slice(1, -1)
      .map((cell) => cell.trim());
    if (cells.length < 4) continue;
    if (/^:?-+:?$/u.test(cells[0])) continue;
    if (cells[0] === "编号" || cells[0] === "场景") continue;
    rows.push(cells);
  }
  return rows;
}

function stripBackticks(value) {
  return value.replace(/^`+|`+$/gu, "").trim();
}

export function checkDesignTraceability(read, exists) {
  const errors = [];
  let expectedInvariants = [];
  let expectedScenarios = [];

  try {
    expectedInvariants = extractInvariantIds(read(systemDesignPath));
  } catch (error) {
    return {
      errors: [`${systemDesignPath}: ${String(error)}`],
      invariantCount: 0,
      scenarioCount: 0,
      verifiedTestPaths: 0,
    };
  }

  try {
    expectedScenarios = extractScenarioIds(read(scenariosPath));
  } catch (error) {
    return {
      errors: [`${scenariosPath}: ${String(error)}`],
      invariantCount: expectedInvariants.length,
      scenarioCount: 0,
      verifiedTestPaths: 0,
    };
  }

  let detailedMarkdown = "";
  try {
    detailedMarkdown = read(detailedDesignPath);
  } catch (error) {
    return {
      errors: [`${detailedDesignPath}: cannot read: ${String(error)}`],
      invariantCount: expectedInvariants.length,
      scenarioCount: expectedScenarios.length,
      verifiedTestPaths: 0,
    };
  }

  const section11 = sliceSection(
    detailedMarkdown,
    /^##\s+11\.\s+/u,
    /^##\s+\d+\./u,
  );
  if (!section11) {
    return {
      errors: [`${detailedDesignPath}: missing "## 11." traceability section`],
      invariantCount: expectedInvariants.length,
      scenarioCount: expectedScenarios.length,
      verifiedTestPaths: 0,
    };
  }

  const invSection = sliceSection(
    section11,
    /^###\s+11\.1\b/u,
    /^###\s+11\.\d+\b/u,
  );
  const scnSection = sliceSection(
    section11,
    /^###\s+11\.2\b/u,
    /^###\s+11\.\d+\b/u,
  );
  if (!invSection) {
    errors.push(`${detailedDesignPath}: missing "### 11.1" invariant table`);
  }
  if (!scnSection) {
    errors.push(`${detailedDesignPath}: missing "### 11.2" scenario table`);
  }

  const verifiedTestPathSet = new Set();

  if (invSection) {
    const invRows = new Map();
    for (const cells of parseMarkdownTableRows(invSection)) {
      const id = stripBackticks(cells[0]);
      if (invRows.has(id)) {
        errors.push(`${detailedDesignPath} §11.1: duplicate row for ${id}`);
      }
      invRows.set(id, cells);
    }

    for (const invId of expectedInvariants) {
      const row = invRows.get(invId);
      if (!row) {
        errors.push(`${detailedDesignPath} §11.1: missing invariant ${invId}`);
        continue;
      }
      const contractCell = row[2] ?? "";
      const statusCell = row[3] ?? "";
      const guardCell = row[4] ?? "";

      const contractRefs = [...contractCell.matchAll(CONTRACT_REF_RE)];
      if (contractRefs.length === 0) {
        errors.push(
          `${detailedDesignPath} §11.1 (${invId}): must cite at least one contract clause (03 §N or domains/*.md §N)`,
        );
      }
      for (const match of contractCell.matchAll(DOMAIN_FILE_RE)) {
        const domainPath = `${domainsDir}/${match[1]}`;
        if (!exists(domainPath)) {
          errors.push(
            `${detailedDesignPath} §11.1 (${invId}): referenced domain contract does not exist: ${domainPath}`,
          );
        }
      }

      const testPaths = [...guardCell.matchAll(TEST_PATH_RE)].map((m) => m[1]);
      for (const testPath of testPaths) {
        if (!exists(testPath)) {
          errors.push(
            `${detailedDesignPath} §11.1 (${invId}): referenced guard test does not exist: ${testPath}`,
          );
        } else {
          verifiedTestPathSet.add(testPath);
        }
      }

      if (testPaths.length === 0) {
        if (!statusCell.includes("无守护") || !ISSUE_REF_RE.test(guardCell)) {
          errors.push(
            `${detailedDesignPath} §11.1 (${invId}): must cite >=1 guard test path or mark "无守护" with a GitHub Issue (#NNN)`,
          );
        }
      }
    }
  }

  if (scnSection) {
    const scnRows = new Map();
    for (const cells of parseMarkdownTableRows(scnSection)) {
      const id = stripBackticks(cells[0]);
      if (scnRows.has(id)) {
        errors.push(`${detailedDesignPath} §11.2: duplicate row for ${id}`);
      }
      scnRows.set(id, cells);
    }

    for (const scnId of expectedScenarios) {
      const row = scnRows.get(scnId);
      if (!row) {
        errors.push(`${detailedDesignPath} §11.2: missing scenario ${scnId}`);
        continue;
      }
      const statusCell = row[2] ?? "";
      const suitesCell = row[3] ?? "";
      const gapCell = row[4] ?? "";

      const testPaths = [...suitesCell.matchAll(TEST_PATH_RE)].map((m) => m[1]);
      for (const testPath of testPaths) {
        if (!exists(testPath)) {
          errors.push(
            `${detailedDesignPath} §11.2 (${scnId}): referenced test suite does not exist: ${testPath}`,
          );
        } else {
          verifiedTestPathSet.add(testPath);
        }
      }

      if (statusCell.includes("缺失") && !ISSUE_REF_RE.test(gapCell)) {
        errors.push(
          `${detailedDesignPath} §11.2 (${scnId}): marked "缺失" but missing a GitHub Issue (#NNN)`,
        );
      } else if (testPaths.length === 0 && !ISSUE_REF_RE.test(gapCell)) {
        errors.push(
          `${detailedDesignPath} §11.2 (${scnId}): must cite >=1 test suite path or a tracking GitHub Issue (#NNN)`,
        );
      }
    }
  }

  return {
    errors,
    invariantCount: expectedInvariants.length,
    scenarioCount: expectedScenarios.length,
    verifiedTestPaths: verifiedTestPathSet.size,
  };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const root = fileURLToPath(new URL("../../", import.meta.url));
  const result = checkDesignTraceability(
    (relPath) => readFileSync(join(root, relPath), "utf8"),
    (relPath) => existsSync(join(root, relPath)),
  );
  console.log(JSON.stringify(result, null, 2));
  if (result.errors.length > 0) process.exitCode = 1;
}
