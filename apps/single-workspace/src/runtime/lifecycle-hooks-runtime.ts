import type { LifecycleHookRuleDto } from "@arbor/api-contracts";
import type { WorkspaceId } from "@arbor/domain";
import type {
  SandboxProcessRunner,
  TransactionPortService,
  WorkspaceRepositoryService,
} from "@arbor/ports";
import {
  type HookWebhookFetch,
  type LifecycleHookAggregateResult,
  type LifecycleHookPayload,
  type LifecycleHookRule,
  runLifecycleHooks,
} from "@arbor/tool-runtime";
import { Context, Effect, Option } from "effect";
import { resolveWorkspaceTreePath } from "../sandbox/workspace-isolation-materializer.js";
import {
  discoverPluginBundles,
  makeHooksConfigStore,
} from "../settings/mcp-and-plugins.js";

export interface LifecycleHooksRuntimeOptions {
  readonly hostConfigDir: string;
  readonly isWorkspaceRootTrusted?: (workspaceRoot: string) => boolean;
  readonly resolveProcessRunner?: (
    workspaceId: string,
  ) => SandboxProcessRunner | undefined;
  readonly fetchImpl?: HookWebhookFetch;
  readonly resolveHost?: (hostname: string) => Promise<ReadonlyArray<string>>;
}

export interface LifecycleHooksRuntime {
  readonly run: (input: {
    readonly payload: LifecycleHookPayload;
    readonly workspaceRoot?: string;
    readonly processRunner?: SandboxProcessRunner;
  }) => Promise<LifecycleHookAggregateResult>;
}

export class LifecycleHooksRuntimeService extends Context.Service<
  LifecycleHooksRuntimeService,
  LifecycleHooksRuntime
>()("arbor/LifecycleHooksRuntimeService") {}

const toHookRule = (dto: LifecycleHookRuleDto): LifecycleHookRule => ({
  id: dto.id,
  event: dto.event,
  enabled: dto.enabled,
  kind: dto.kind,
  ...(dto.matcher !== undefined ? { matcher: dto.matcher } : {}),
  ...(dto.command !== undefined ? { command: dto.command } : {}),
  ...(dto.args !== undefined ? { args: dto.args } : {}),
  ...(dto.webhookUrl !== undefined ? { webhookUrl: dto.webhookUrl } : {}),
  ...(dto.timeoutMs !== undefined ? { timeoutMs: dto.timeoutMs } : {}),
  ...(dto.failClosed !== undefined ? { failClosed: dto.failClosed } : {}),
});

export const makeLifecycleHooksRuntime = (
  options: LifecycleHooksRuntimeOptions,
): LifecycleHooksRuntime => {
  const loadRules = (
    workspaceRoot: string | undefined,
  ): ReadonlyArray<LifecycleHookRule> => {
    const trustedRoot =
      workspaceRoot !== undefined &&
      options.isWorkspaceRootTrusted?.(workspaceRoot) === true
        ? workspaceRoot
        : undefined;
    const byId = new Map<string, LifecycleHookRule>();
    const plugins = discoverPluginBundles({
      hostConfigDir: options.hostConfigDir,
      ...(trustedRoot !== undefined ? { workspaceRoot: trustedRoot } : {}),
    });
    for (const bundle of plugins) {
      if (!bundle.dto.enabled) continue;
      for (const hook of bundle.hooks) {
        byId.set(hook.id, toHookRule(hook));
      }
    }
    const stored = makeHooksConfigStore(options.hostConfigDir).read(
      trustedRoot,
    );
    for (const hook of stored) {
      byId.set(hook.id, toHookRule(hook));
    }
    return [...byId.values()];
  };

  return {
    run: async (input) => {
      const rules = loadRules(input.workspaceRoot);
      const hasMatchingEvent = rules.some(
        (rule) => rule.enabled && rule.event === input.payload.event,
      );
      if (!hasMatchingEvent) {
        return { allowed: true, records: [] };
      }
      const processRunner =
        input.processRunner ??
        options.resolveProcessRunner?.(input.payload.workspaceId);
      return runLifecycleHooks({
        rules,
        payload: input.payload,
        ...(processRunner !== undefined ? { processRunner } : {}),
        ...(options.fetchImpl !== undefined
          ? { fetchImpl: options.fetchImpl }
          : {}),
        ...(options.resolveHost !== undefined
          ? { resolveHost: options.resolveHost }
          : {}),
      });
    },
  };
};

export const runLifecycleHookForWorkspace = (input: {
  readonly runtime: LifecycleHooksRuntime;
  readonly tx: TransactionPortService;
  readonly workspaces: WorkspaceRepositoryService;
  readonly workspaceId: WorkspaceId;
  readonly payload: LifecycleHookPayload;
  readonly processRunner?: SandboxProcessRunner;
}): Effect.Effect<LifecycleHookAggregateResult> =>
  Effect.gen(function* () {
    const workspaceRoot = yield* Effect.match(
      input.tx.transact(input.workspaces.findById(input.workspaceId)),
      {
        onFailure: () => undefined,
        onSuccess: (found) =>
          Option.isNone(found)
            ? undefined
            : (resolveWorkspaceTreePath(found.value) ?? undefined),
      },
    );
    return yield* Effect.promise(() =>
      input.runtime.run({
        payload: input.payload,
        ...(workspaceRoot !== undefined ? { workspaceRoot } : {}),
        ...(input.processRunner !== undefined
          ? { processRunner: input.processRunner }
          : {}),
      }),
    );
  });
