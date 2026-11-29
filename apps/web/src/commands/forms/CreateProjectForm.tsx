/**
 * W-08 — CreateProject form (RHF + Zod over the two user inputs). The full
 * frozen payload is assembled with caller-preallocated prj_/ws_/ses_
 * uuid-v7 ids (DID §4.1 single-transaction bootstrap; ids held across
 * retry-locked retries like the commandId, cleared on settlement or abandon).
 */
import type { FormEvent } from "react";
import {
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { type Resolver, useForm } from "react-hook-form";
import {
  ProjectDirectoryError,
  prepareProjectDirectory,
} from "../../api/projectDirectories.js";
import { navigate } from "../../api/router.js";
import type {
  ProjectResourceCatalog,
  ProjectResourceProfileEntry,
} from "../../api/transport.js";
import { fetchProjectResources } from "../../api/transport.js";
import { Button } from "../../components/Button.js";
import { Card } from "../../components/Card.js";
import { Field } from "../../components/Field.js";
import { Checkbox } from "../../components/ui/checkbox.js";
import { RadioOption } from "../../components/ui/radio-group.js";
import { useI18n } from "../../i18n/I18nProvider.js";
import { cn } from "../../lib/utils.js";
import { SessionContext } from "../../session/SessionContext.js";
import { makeCreateProjectSchema, zodResolver } from "../schemas.js";
import type { CommandReceiptView } from "../submitCommand.js";
import { useCommandSubmission } from "../useCommandSubmission.js";
import { uuidv7 } from "../uuid7.js";
import { FormFeedback } from "./FormFeedback.js";
import { ProjectFolderPicker } from "./ProjectFolderPicker.js";

type CreateValues = { name: string };

type ResourceSelection =
  | {
      readonly _tag: "Profile";
      readonly resourceProfileRef: string;
      readonly version: string;
    }
  | { readonly _tag: "ConversationOnly" };

const profileSelectionOf = (
  profile: ProjectResourceProfileEntry,
): ResourceSelection => ({
  _tag: "Profile",
  resourceProfileRef: profile.resourceProfileRef,
  version: profile.version,
});

const isSameSelection = (
  left: ResourceSelection | null,
  right: ResourceSelection,
): boolean =>
  left?._tag === right._tag &&
  (right._tag === "ConversationOnly" ||
    (left?._tag === "Profile" &&
      left.resourceProfileRef === right.resourceProfileRef &&
      left.version === right.version));

const isSelectionAvailable = (
  catalog: ProjectResourceCatalog | null,
  selection: ResourceSelection | null,
): boolean => {
  if (catalog === null || selection === null) return false;
  if (selection._tag === "ConversationOnly") {
    return catalog.conversationOnlySupported;
  }
  return catalog.profiles.some(
    (profile) =>
      profile.available &&
      profile.resourceProfileRef === selection.resourceProfileRef &&
      profile.version === selection.version,
  );
};

export function CreateProjectForm({
  actor,
  token,
  onSubmitted,
  onAbandonRefetch,
  embedded = false,
  quickStart = false,
  onProjectOpened,
}: {
  readonly actor: string;
  readonly token?: string | undefined;
  readonly onSubmitted: (receipt: CommandReceiptView) => void;
  readonly onAbandonRefetch?: (() => void) | undefined;
  readonly embedded?: boolean | undefined;
  /** Homepage mode supplies a default project name before folder selection. */
  readonly quickStart?: boolean | undefined;
  readonly onProjectOpened?: ((projectId: string) => void) | undefined;
}) {
  const { t } = useI18n();
  const session = useContext(SessionContext);
  const reportUnauthenticated = session?.reportUnauthenticated;
  const schema = useMemo(() => makeCreateProjectSchema(t), [t]);
  const defaultQuickStartName = t("governance.forms.createDefaultName");
  const idsRef = useRef<{
    readonly projectId: string;
    readonly rootWorkspaceId: string;
    readonly sessionId: string;
  } | null>(null);
  const preparedSelection = useRef<ResourceSelection | null>(null);
  const { state, isLocked, submit, retryPending, abandonAndUnlock } =
    useCommandSubmission({
      actor,
      token,
      onSubmitted: (receipt) => {
        idsRef.current = null;
        preparedSelection.current = null;
        onSubmitted(receipt);
      },
      onAbandonRefetch,
      onReleasePending: () => {
        idsRef.current = null;
        preparedSelection.current = null;
      },
    });
  const { handleSubmit, setValue, watch, formState } = useForm<CreateValues>({
    resolver: zodResolver(schema) as Resolver<CreateValues>,
    defaultValues: { name: quickStart ? defaultQuickStartName : "" },
  });
  const [catalog, setCatalog] = useState<ProjectResourceCatalog | null>(null);
  const [catalogLoading, setCatalogLoading] = useState(true);
  const [catalogError, setCatalogError] = useState(false);
  const [resourceSelection, setResourceSelection] =
    useState<ResourceSelection | null>(null);
  const [directoryPath, setDirectoryPath] = useState("");
  const [createDirectory, setCreateDirectory] = useState(false);
  const [conversationOnly, setConversationOnly] = useState(false);
  const [directoryError, setDirectoryError] = useState<string | null>(null);
  const [preparing, setPreparing] = useState(false);
  const preparingRef = useRef(false);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const loadCatalog = useCallback(
    async (signal?: AbortSignal): Promise<void> => {
      setCatalogLoading(true);
      let outcome: Awaited<ReturnType<typeof fetchProjectResources>>;
      try {
        outcome = await fetchProjectResources({
          token: token ?? null,
          onUnauthenticated: reportUnauthenticated,
          ...(signal === undefined ? {} : { signal }),
        });
      } catch (error) {
        if (error instanceof DOMException && error.name === "AbortError")
          return;
        setCatalogLoading(false);
        setCatalogError(true);
        return;
      }
      setCatalogLoading(false);
      if (!outcome.ok) {
        setCatalogError(true);
        return;
      }
      setCatalogError(false);
      setCatalog(outcome.dto);
      setResourceSelection((current) => {
        if (current !== null && isSelectionAvailable(outcome.dto, current)) {
          return current;
        }
        if (current !== null) return null;
        const available = outcome.dto.profiles.filter(
          (profile) => profile.available,
        );
        return available.length === 1 && available[0] !== undefined
          ? profileSelectionOf(available[0])
          : null;
      });
    },
    [reportUnauthenticated, token],
  );
  useEffect(() => {
    const controller = new AbortController();
    void loadCatalog(controller.signal);
    return () => controller.abort();
  }, [loadCatalog]);
  const name = watch("name");
  const supportsDirectories = catalog?.directorySelectionSupported === true;
  const resourceChoiceLocked = preparing || isLocked;
  const canCreate =
    !catalogLoading &&
    !catalogError &&
    (supportsDirectories
      ? conversationOnly || directoryPath.trim().length > 0
      : isSelectionAvailable(catalog, resourceSelection));
  const doSubmit = (event?: FormEvent): void => {
    event?.preventDefault();
    void handleSubmit(async (values) => {
      if (preparingRef.current) return;
      let selection = resourceSelection;
      let projectName = values.name;
      if (supportsDirectories && !conversationOnly) {
        if (
          state.phase === "retry-locked" &&
          preparedSelection.current !== null
        ) {
          selection = preparedSelection.current;
        } else {
          preparingRef.current = true;
          setPreparing(true);
          setDirectoryError(null);
          try {
            const prepared = await prepareProjectDirectory(
              token ?? "local",
              directoryPath,
              createDirectory,
              { onUnauthenticated: reportUnauthenticated },
            );
            if (!mountedRef.current) return;
            if (prepared.existingProject !== null) {
              if (onProjectOpened !== undefined)
                onProjectOpened(prepared.existingProject.projectId);
              else
                navigate({
                  name: "workbench",
                  projectId: prepared.existingProject.projectId,
                });
              return;
            }
            selection = prepared.selection;
            preparedSelection.current = selection;
            setDirectoryPath(prepared.path);
            if (!formState.dirtyFields.name) projectName = prepared.name;
          } catch (failure) {
            setDirectoryError(
              failure instanceof ProjectDirectoryError
                ? t(failure.messageKey)
                : failure instanceof Error
                  ? failure.message
                  : t("governance.forms.createDirFailedFallback"),
            );
            return;
          } finally {
            preparingRef.current = false;
            setPreparing(false);
          }
        }
      } else if (supportsDirectories) {
        selection = { _tag: "ConversationOnly" };
      }
      if (
        selection === null ||
        (!supportsDirectories && !isSelectionAvailable(catalog, selection)) ||
        catalogError
      ) {
        return;
      }
      const ids = idsRef.current ?? {
        projectId: `prj_${uuidv7()}`,
        rootWorkspaceId: `ws_${uuidv7()}`,
        sessionId: `ses_${uuidv7()}`,
      };
      idsRef.current = ids;
      void submit("CreateProject", ids.projectId, {
        name: projectName,
        revision: 0,
        projectPolicy: {},
        projectPolicyRevision: 0,
        defaultConfiguration: {},
        environmentRef: "local",
        rootWorkspaceId: ids.rootWorkspaceId,
        primarySession: {
          sessionId: ids.sessionId,
          contextEpoch: 0,
        },
        rootWorkspace: {
          name: projectName,
          responsibilityDefinition: {
            purpose: projectName,
            ownedResponsibilities: [],
            obligations: [],
            includes: [],
            excludes: [],
            interfaces: [],
          },
          responsibilityRevision: 0,
          resourceSelection: selection,
          agentBinding: {
            _tag: "ResponsibilityBoundAgentBinding",
            workspaceId: ids.rootWorkspaceId,
          },
          workspacePolicy: {},
          workspacePolicyRevision: 0,
          revision: 0,
        },
      });
    })();
  };
  const form = (
    <form className="flex flex-col gap-ui-3" onSubmit={doSubmit}>
      <Field
        control="input"
        label={
          quickStart
            ? t("governance.forms.createNameOptional")
            : t("governance.forms.createName")
        }
        disabled={resourceChoiceLocked}
        placeholder={
          quickStart
            ? t("governance.forms.createNamePlaceholderQuick")
            : t("governance.forms.createNamePlaceholder")
        }
        error={formState.errors.name?.message}
        value={name}
        onChange={(next) => {
          setValue("name", next, { shouldDirty: true });
        }}
      />
      {supportsDirectories ? (
        <fieldset
          disabled={resourceChoiceLocked}
          className="flex flex-col gap-ui-2 rounded-md border border-border p-ui-3 text-small text-muted-foreground"
        >
          <legend>{t("governance.forms.createLocationLegend")}</legend>
          {!conversationOnly ? (
            <ProjectFolderPicker
              token={token ?? "local"}
              path={directoryPath}
              create={createDirectory}
              disabled={resourceChoiceLocked}
              error={directoryError ?? undefined}
              onUnauthenticated={reportUnauthenticated}
              onPathChange={(next) => {
                setDirectoryPath(next);
                setDirectoryError(null);
                if (!formState.dirtyFields.name) {
                  const folder = next
                    .replace(/[\\/]+$/u, "")
                    .split(/[\\/]/u)
                    .at(-1);
                  if (folder) setValue("name", folder);
                }
              }}
              onCreateChange={setCreateDirectory}
            />
          ) : (
            <p>{t("governance.forms.createUnboundNotice")}</p>
          )}
          <Checkbox
            label={t("governance.forms.createUnboundCheckbox")}
            checked={conversationOnly}
            disabled={resourceChoiceLocked}
            onCheckedChange={(checked) => {
              setConversationOnly(checked);
              if (checked) setDirectoryError(null);
            }}
          />
        </fieldset>
      ) : (
        <fieldset
          className="flex flex-col gap-ui-2 rounded-md border border-border p-ui-3 text-small text-muted-foreground"
          disabled={resourceChoiceLocked}
        >
          <legend>{t("governance.forms.createFilesLegend")}</legend>
          {catalogLoading ? (
            <p role="status">{t("governance.forms.createLoadingProfiles")}</p>
          ) : catalogError ? (
            <div role="alert" className={cn("m-0 text-small text-destructive")}>
              <p>
                {quickStart
                  ? t("governance.forms.createProfilesErrorQuick")
                  : t("governance.forms.createProfilesError")}
              </p>
              <Button type="button" onClick={() => void loadCatalog()}>
                {t("governance.common.retry")}
              </Button>
            </div>
          ) : catalog !== null ? (
            <>
              {catalog.profiles.map((profile) => {
                const choice = profileSelectionOf(profile);
                return (
                  <RadioOption
                    key={`${profile.resourceProfileRef}\u0000${profile.version}`}
                    name="project-resource-selection"
                    value={`${profile.resourceProfileRef}:${profile.version}`}
                    checked={isSameSelection(resourceSelection, choice)}
                    disabled={resourceChoiceLocked || !profile.available}
                    label={profile.displayName}
                    description={
                      profile.available
                        ? t("governance.forms.createProfileAvailable")
                        : t("governance.forms.createProfileUnavailable")
                    }
                    onSelect={() => setResourceSelection(choice)}
                  />
                );
              })}
              {catalog.conversationOnlySupported ? (
                <RadioOption
                  name="project-resource-selection"
                  value="__conversation_only__"
                  checked={resourceSelection?._tag === "ConversationOnly"}
                  disabled={resourceChoiceLocked}
                  label={t("governance.forms.createConversationOnly")}
                  onSelect={() =>
                    setResourceSelection({ _tag: "ConversationOnly" })
                  }
                />
              ) : null}
              {catalog.profiles.every((profile) => !profile.available) ? (
                <p>{t("governance.forms.createNoProfilesHint")}</p>
              ) : catalog.profiles.filter((profile) => profile.available)
                  .length > 1 && resourceSelection === null ? (
                <p>{t("governance.forms.createSelectProfileHint")}</p>
              ) : null}
            </>
          ) : null}
        </fieldset>
      )}
      {state.rejection === "ProjectResourceUnavailable" ? (
        <div role="alert" className={cn("m-0 text-small text-destructive")}>
          <p>
            {supportsDirectories
              ? t("governance.forms.createStaleDirectory")
              : t("governance.forms.createStaleProfile")}
          </p>
          <Button type="button" onClick={() => void loadCatalog()}>
            {t("governance.forms.createReloadCatalog")}
          </Button>
        </div>
      ) : (
        <FormFeedback
          state={state}
          onRetry={() => void retryPending()}
          onAbandon={() => abandonAndUnlock(onAbandonRefetch)}
        />
      )}
      <Button
        variant="primary"
        type="submit"
        disabled={resourceChoiceLocked || !canCreate}
      >
        {quickStart
          ? t("governance.forms.createSubmitQuick")
          : t("governance.forms.createSubmit")}
      </Button>
    </form>
  );
  return embedded ? (
    form
  ) : (
    <Card title={t("governance.forms.createCardTitle")}>{form}</Card>
  );
}
