import type {
  WorkspaceContextMention,
  WorkspaceCustomizationsResponse,
  WorkspaceMentionCandidate,
} from "@arbor/api-contracts";
import { useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useState } from "react";
import type { HostModelsSnapshot } from "../../api/hostConfig.js";
import { subscribeModelConfigured } from "../../api/modelConfigurationEvents.js";
import {
  fetchWorkspaceCustomizations,
  fetchWorkspaceMentions,
} from "../../api/workspaceInteractions.js";
import type { Locale } from "../../i18n/types.js";
import {
  extractMentionToken,
  resolveContextWindowFromModels,
} from "./composerDraftAndBody.js";
import { buildComposerCommandCatalog } from "./slashCommandParser.js";

export function useResolvedContextWindow(
  contextWindowTokens: number | undefined,
  token: string | undefined,
): number {
  const queryClient = useQueryClient();
  const [modelCacheEpoch, setModelCacheEpoch] = useState(0);

  useEffect(() => {
    let active = true;
    const unsubConfig = subscribeModelConfigured(() => {
      if (active) {
        setModelCacheEpoch((n) => n + 1);
      }
    });
    const unsubCache = queryClient.getQueryCache().subscribe((event) => {
      if (event.type !== "updated") return;
      const key = event.query.queryKey;
      if (key[0] === "host-config" && key[1] === "models") {
        queueMicrotask(() => {
          if (active) {
            setModelCacheEpoch((n) => n + 1);
          }
        });
      }
    });
    return () => {
      active = false;
      unsubConfig();
      unsubCache();
    };
  }, [queryClient]);

  return useMemo(() => {
    if (
      contextWindowTokens !== undefined &&
      Number.isFinite(contextWindowTokens) &&
      contextWindowTokens > 0
    ) {
      return contextWindowTokens;
    }
    void modelCacheEpoch;
    const cachedModels = queryClient.getQueryData<HostModelsSnapshot>([
      "host-config",
      "models",
      token ?? null,
    ]);
    return resolveContextWindowFromModels(cachedModels);
  }, [contextWindowTokens, modelCacheEpoch, queryClient, token]);
}

export function useComposerQueriesAndMentions(input: {
  readonly bodyRef: string;
  readonly targetWorkspaceId: string;
  readonly token: string | undefined;
  readonly locale: Locale;
}) {
  const { bodyRef, targetWorkspaceId, token, locale } = input;
  const [customizations, setCustomizations] =
    useState<WorkspaceCustomizationsResponse | null>(null);
  const [selectedMentions, setSelectedMentions] = useState<
    WorkspaceContextMention[]
  >([]);
  const [mentionCandidates, setMentionCandidates] = useState<
    ReadonlyArray<WorkspaceMentionCandidate>
  >([]);
  const [slashDismissedFor, setSlashDismissedFor] = useState<string | null>(
    null,
  );

  const slashQuery = useMemo(() => {
    if (slashDismissedFor === bodyRef) return null;
    const trimmed = bodyRef.trimStart();
    if (!trimmed.startsWith("/") || /\s/u.test(trimmed)) return null;
    return trimmed.slice(1).toLowerCase();
  }, [bodyRef, slashDismissedFor]);

  const mentionQuery = useMemo(
    () => (slashQuery === null ? extractMentionToken(bodyRef) : null),
    [bodyRef, slashQuery],
  );

  const ensureCustomizations =
    useCallback(async (): Promise<WorkspaceCustomizationsResponse | null> => {
      if (customizations !== null) return customizations;
      try {
        const loaded = await fetchWorkspaceCustomizations(
          targetWorkspaceId,
          token,
        );
        if (loaded !== null) setCustomizations(loaded);
        return loaded;
      } catch {
        return null;
      }
    }, [customizations, targetWorkspaceId, token]);

  useEffect(() => {
    if (slashQuery === null || customizations !== null) return;
    void ensureCustomizations();
  }, [slashQuery, customizations, ensureCustomizations]);

  useEffect(() => {
    if (mentionQuery === null) {
      setMentionCandidates([]);
      return;
    }
    const controller = new AbortController();
    void fetchWorkspaceMentions(
      targetWorkspaceId,
      mentionQuery,
      token,
      controller.signal,
    )
      .then((res) => {
        setMentionCandidates(res?.candidates ?? []);
      })
      .catch(() => {
        setMentionCandidates([]);
      });
    return () => controller.abort();
  }, [mentionQuery, targetWorkspaceId, token]);

  const slashItems = useMemo(() => {
    if (slashQuery === null) return [];
    const catalog = buildComposerCommandCatalog(
      customizations?.skills ?? [],
      customizations?.customCommands ?? [],
      locale,
    );
    return catalog.filter(
      (item) =>
        slashQuery.length === 0 ||
        item.name.toLowerCase().includes(slashQuery) ||
        item.description.toLowerCase().includes(slashQuery),
    );
  }, [slashQuery, customizations, locale]);

  return {
    customizations,
    setCustomizations,
    selectedMentions,
    setSelectedMentions,
    mentionCandidates,
    setMentionCandidates,
    setSlashDismissedFor,
    ensureCustomizations,
    slashItems,
  };
}
