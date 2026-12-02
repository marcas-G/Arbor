import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { analyzeRepository } from "./analyze-reachability-lib.mjs";

const rootDir = fileURLToPath(new URL("../../", import.meta.url));
const trackedFiles = execFileSync("git", ["ls-files", "-z"], {
  cwd: rootDir,
  encoding: "utf8",
  maxBuffer: 64 * 1024 * 1024,
})
  .split("\0")
  .filter(Boolean);

const { _internal: _unused, ...report } = analyzeRepository({
  rootDir,
  trackedFiles,
});
const args = new Set(process.argv.slice(2));

if (args.has("--summary")) {
  console.log(
    JSON.stringify(
      {
        coverage: report.coverage,
        diagnostics: {
          parseErrorCount: report.diagnostics.parseErrorCount,
          unresolvedRelativeImportCount:
            report.diagnostics.unresolvedRelativeImportCount,
          dynamicNonLiteralImportCount:
            report.diagnostics.dynamicNonLiteralImportCount,
        },
        summary: report.summary,
      },
      null,
      2,
    ),
  );
} else {
  console.log(JSON.stringify(report, null, 2));
}
