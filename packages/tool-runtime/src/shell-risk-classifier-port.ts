import { ShellRiskClassifierPort } from "@arbor/ports";
import { Layer } from "effect";
import { classifyShellCommand } from "./shell-risk-classifier.js";

/**
 * Exports `ShellRiskClassifierPort` from `packages/tool-runtime` so runtime
 * layers can classify post-bound shell commands without violating the package
 * DAG (`tool-runtime` never depends on `application`).
 */
export const ShellRiskClassifierPortLive: Layer.Layer<ShellRiskClassifierPort> =
  Layer.succeed(ShellRiskClassifierPort, {
    classify: ({ command, mode, rememberedPatterns }) =>
      classifyShellCommand(command, {
        mode,
        ...(rememberedPatterns !== undefined ? { rememberedPatterns } : {}),
      }),
  });
