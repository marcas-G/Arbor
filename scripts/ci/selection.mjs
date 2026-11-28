#!/usr/bin/env node

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  collectFunctionalShardFiles,
  shardFiles,
} from "../testing/functional-shard.mjs";

function argument(name, args) {
  const index = args.indexOf(name);
  const value = args[index + 1];
  if (index < 0 || !value) throw new Error(`${name} requires a value`);
  return value;
}

const args = process.argv.slice(2);
const planPath = resolve(argument("--plan", args));
const lane = argument("--lane", args);
const plan = JSON.parse(readFileSync(planPath, "utf8"));
const checkName =
  lane === "core" ? "unit" : lane === "functionalUi" ? "functional-ui" : lane;
const check = plan.requiredChecks?.[checkName];
const selection = plan.selection?.[lane] ?? { scope: "full", files: [] };

if (args.includes("--files-only")) {
  if (lane !== "functional") {
    throw new Error("--files-only is only supported for the functional lane");
  }
  const shard = argument("--shard", args).split("/").map(Number);
  const [index, total] = shard;
  if (
    !Number.isInteger(index) ||
    !Number.isInteger(total) ||
    index < 1 ||
    total < 1 ||
    index > total
  ) {
    throw new Error("invalid --shard value");
  }
  const candidates =
    Array.isArray(selection.files) && selection.files.length > 0
      ? selection.files
      : selection.scope === "full"
        ? collectFunctionalShardFiles().map((path) =>
            path.replaceAll("\\", "/").replace(`${process.cwd()}/`, ""),
          )
        : [];
  for (const file of shardFiles(candidates, index, total)) {
    console.log(file);
  }
  process.exit(0);
}

let required = check?.required === true;
if (lane === "functional" && args.includes("--shard")) {
  const [index] = argument("--shard", args).split("/").map(Number);
  if (Array.isArray(check?.shards)) {
    required = check.shards.includes(index);
  }
}

console.log(`required=${required}`);
console.log(`scope=${selection.scope ?? "full"}`);
console.log(`files=${selection.files?.length ?? 0}`);
