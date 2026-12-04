#!/usr/bin/env node

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  collectFunctionalShardFiles,
  shardFiles,
} from "../testing/functional-shard.mjs";
import { collectCoreUnitFiles, shardCoreFiles } from "./unit-selection.mjs";

export function parseShardSpec(raw) {
  const parts = String(raw).split("/");
  if (parts.length !== 2) throw new Error("invalid --shard value");
  const [index, total] = parts.map(Number);
  if (
    !Number.isInteger(index) ||
    !Number.isInteger(total) ||
    index < 1 ||
    total < 1 ||
    index > total
  ) {
    throw new Error("invalid --shard value");
  }
  return { index, total };
}

export function resolveSelectionFiles(
  plan,
  lane,
  { shard = null, cwd = process.cwd() } = {},
) {
  const selection = plan.selection?.[lane] ?? { scope: "full", files: [] };

  if (lane === "core") {
    const candidates =
      Array.isArray(selection.files) && selection.files.length > 0
        ? selection.files
        : selection.scope === "full"
          ? collectCoreUnitFiles()
          : [];
    if (shard) {
      const { index, total } = parseShardSpec(shard);
      return shardCoreFiles(candidates, index, total);
    }
    return [...new Set(candidates)].sort((a, b) =>
      a < b ? -1 : a > b ? 1 : 0,
    );
  }

  if (lane === "functional") {
    if (!shard) {
      throw new Error("--shard is required for functional --files-only");
    }
    const { index, total } = parseShardSpec(shard);
    const normalizedCwd = cwd.replaceAll("\\", "/").replace(/\/+$/, "");
    const candidates =
      Array.isArray(selection.files) && selection.files.length > 0
        ? selection.files
        : selection.scope === "full"
          ? collectFunctionalShardFiles().map((path) =>
              path.replaceAll("\\", "/").replace(`${normalizedCwd}/`, ""),
            )
          : [];
    return shardFiles(candidates, index, total);
  }

  throw new Error(
    "--files-only is only supported for the core and functional lanes",
  );
}

function argument(name, args) {
  const index = args.indexOf(name);
  const value = args[index + 1];
  if (index < 0 || !value) throw new Error(`${name} requires a value`);
  return value;
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  const args = process.argv.slice(2);
  const planPath = resolve(argument("--plan", args));
  const lane = argument("--lane", args);
  const plan = JSON.parse(readFileSync(planPath, "utf8"));
  const checkName =
    lane === "core" ? "unit" : lane === "functionalUi" ? "functional-ui" : lane;
  const check = plan.requiredChecks?.[checkName];
  const selection = plan.selection?.[lane] ?? { scope: "full", files: [] };

  if (args.includes("--files-only")) {
    const shard = args.includes("--shard") ? argument("--shard", args) : null;
    for (const file of resolveSelectionFiles(plan, lane, { shard })) {
      console.log(file);
    }
    process.exit(0);
  }

  let required = check?.required === true;
  if (lane === "functional" && args.includes("--shard")) {
    const { index } = parseShardSpec(argument("--shard", args));
    if (Array.isArray(check?.shards)) {
      required = check.shards.includes(index);
    }
  }

  console.log(`required=${required}`);
  console.log(`scope=${selection.scope ?? "full"}`);
  console.log(`files=${selection.files?.length ?? 0}`);
}
