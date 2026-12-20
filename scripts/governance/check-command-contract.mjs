import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "@babel/parser";

export const commandPayloadsPath =
  "packages/api-contracts/src/command-payloads.ts";
export const detailedDesignPath =
  "docs/design/03-detailed-implementation-design.md";

const INTERFACE_NAME = "HumanActionableCommandPayloadMap";
const BACKTICK_COMMAND_RE = /`([A-Z][A-Za-z0-9]*)`/gu;

export function extractPayloadCommands(tsSource) {
  const ast = parse(tsSource, {
    sourceType: "module",
    plugins: ["typescript"],
  });

  let iface = null;
  for (const stmt of ast.program.body) {
    const candidate =
      stmt.type === "ExportNamedDeclaration" ? stmt.declaration : stmt;
    if (
      candidate?.type === "TSInterfaceDeclaration" &&
      candidate.id?.name === INTERFACE_NAME
    ) {
      iface = candidate;
      break;
    }
  }

  if (!iface) {
    throw new Error(
      `Cannot find TypeScript interface ${INTERFACE_NAME} in ${commandPayloadsPath}`,
    );
  }

  const commands = [];
  for (const member of iface.body.body) {
    if (member.type !== "TSPropertySignature") continue;
    if (member.key.type === "Identifier") {
      commands.push(member.key.name);
    } else if (member.key.type === "StringLiteral") {
      commands.push(member.key.value);
    }
  }

  if (commands.length === 0) {
    throw new Error(
      `Interface ${INTERFACE_NAME} in ${commandPayloadsPath} contains no commands`,
    );
  }

  return commands;
}

export function extractDesignCommandSection(markdown) {
  const lines = markdown.split(/\r?\n/u);
  const start = lines.findIndex((line) => /^##\s+3\.\s+/u.test(line));
  if (start === -1) {
    throw new Error(`Cannot find "## 3." section in ${detailedDesignPath}`);
  }
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i += 1) {
    if (/^##\s+\d+\./u.test(lines[i])) {
      end = i;
      break;
    }
  }
  return lines.slice(start, end).join("\n");
}

function collectBacktickCommands(text, targetSet) {
  for (const match of text.matchAll(BACKTICK_COMMAND_RE)) {
    targetSet.add(match[1]);
  }
}

export function extractDocumentedCommands(sectionMarkdown) {
  const activeCommands = new Set();
  const retiredCommands = new Set();

  for (const rawLine of sectionMarkdown.split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (line.startsWith("|")) {
      const cells = line.split("|").slice(1, -1);
      if (cells.length >= 2) {
        const firstCell = cells[0].trim();
        if (
          firstCell.length > 0 &&
          firstCell !== "命令" &&
          !/^:?-+:?$/u.test(firstCell)
        ) {
          collectBacktickCommands(firstCell, activeCommands);
        }
      }
      continue;
    }

    if (/^>\s*-\s+/u.test(line)) {
      collectBacktickCommands(line, retiredCommands);
    }
  }

  return {
    activeCommands: [...activeCommands].sort(),
    retiredCommands: [...retiredCommands].sort(),
    allDocumented: new Set([...activeCommands, ...retiredCommands]),
  };
}

export function checkCommandContract(read) {
  const errors = [];
  let payloadCommands = [];
  try {
    payloadCommands = extractPayloadCommands(read(commandPayloadsPath));
  } catch (error) {
    return {
      errors: [`${commandPayloadsPath}: ${String(error)}`],
      payloadCommandCount: 0,
      documentedActiveCount: 0,
      documentedRetiredCount: 0,
      missingFromDesign: [],
    };
  }

  let sectionMarkdown = "";
  try {
    sectionMarkdown = extractDesignCommandSection(read(detailedDesignPath));
  } catch (error) {
    return {
      errors: [`${detailedDesignPath}: ${String(error)}`],
      payloadCommandCount: payloadCommands.length,
      documentedActiveCount: 0,
      documentedRetiredCount: 0,
      missingFromDesign: payloadCommands,
    };
  }

  const { activeCommands, retiredCommands, allDocumented } =
    extractDocumentedCommands(sectionMarkdown);

  const missingFromDesign = payloadCommands.filter(
    (name) => !allDocumented.has(name),
  );
  for (const name of missingFromDesign) {
    errors.push(
      `Command "${name}" in ${commandPayloadsPath} is missing from ${detailedDesignPath} §3`,
    );
  }

  return {
    errors,
    payloadCommandCount: payloadCommands.length,
    documentedActiveCount: activeCommands.length,
    documentedRetiredCount: retiredCommands.length,
    missingFromDesign,
  };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const root = fileURLToPath(new URL("../../", import.meta.url));
  const result = checkCommandContract((relPath) =>
    readFileSync(join(root, relPath), "utf8"),
  );
  console.log(JSON.stringify(result, null, 2));
  if (result.errors.length > 0) process.exitCode = 1;
}
