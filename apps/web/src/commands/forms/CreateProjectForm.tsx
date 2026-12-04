/**
 * W-08 — CreateProject form (RHF + Zod over the user inputs). The full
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
  requestModelSetupDialog,
  subscribeModelConfigured,
} from "../../api/modelConfigurationEvents.js";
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

type ResourceSelection = {
  readonly _tag: "Profile";
  readonly resourceProfileRef: string;
  readonly version: string;
};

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
  left !== null &&
  left.resourceProfileRef === right.resourceProfileRef &&
  left.version === right.version;

const isSelectionAvailable = (
  catalog: ProjectResourceCatalog | null,
  selection: ResourceSelection | null,
): boolean => {
  if (catalog === null || selection === null) return false;
  return catalog.profiles.some(
    (profile) =>
      profile.available &&
      profile.resourceProfileRef === selection.resourceProfileRef &&
      profile.version === selection.version,
  );
};

function deriveFolderBasename(rawPath: string): string {
  const trimmed = rawPath.trim();
  if (trimmed === "") return "";
  const cleaned = trimmed.replace(/[\\/]+$/u, "");
  if (cleaned === "") return "/";
  return cleaned.split(/[\\/]/u).at(-1) ?? "";
}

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
  /** Homepage mode uses quick-start submit copy for zero-project onboarding. */
  readonly quickStart?: boolean | undefined;
  readonly onProjectOpened?: ((projectId: string) => void) | undefined;
}) {
  const { t } = useI18n();
  const session = useContext(SessionContext);
  const reportUnauthenticated = session?.reportUnauthenticated;
  const schema = useMemo(() => makeCreateProjectSchema(t), [t]);
  const idsRef = useRef<{
    readonly projectId: string;
    readonly rootWorkspaceId: string;
    readonly sessionId: string;
  } | null>(null);
  const nameEditedRef = useRef(false);
  const preparedSelection = useRef<ResourceSelection | null>(null);
  const {
    state,
    isLocked,
    submit,
    retryPending,
    abandonAndUnlock,
    reset: resetSubmission,
  } = useCommandSubmission({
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
  const { handleSubmit, setValue, watch, formState, clearErrors } =
    useForm<CreateValues>({
      resolver: zodResolver(schema) as Resolver<CreateValues>,
      defaultValues: { name: "" },
    });
  const [catalog, setCatalog] = useState<ProjectResourceCatalog | null>(null);
  const [catalogLoading, setCatalogLoading] = useState(true);
  const [catalogError, setCatalogError] = useState(false);
  const [catalogErrorCode, setCatalogErrorCode] = useState<string | null>(null);
  const [resourceSelection, setResourceSelection] =
    useState<ResourceSelection | null>(null);
  const [directoryPath, setDirectoryPath] = useState("");
  const [createDirectory, setCreateDirectory] = useState(false);
  const [directoryError, setDirectoryError] = useState<string | null>(null);
  const [directoryErrorCode, setDirectoryErrorCode] = useState<string | null>(
    null,
  );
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
        setCatalogErrorCode("project-resources/fetch-failed");
        return;
      }
      setCatalogLoading(false);
      if (!outcome.ok) {
        setCatalogError(true);
        setCatalogErrorCode(outcome.problem.code);
        return;
      }
      setCatalogError(false);
      setCatalogErrorCode(null);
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

  useEffect(() => {
    return subscribeModelConfigured(() => {
      setDirectoryError(null);
      setDirectoryErrorCode(null);
      resetSubmission();
      void loadCatalog();
    });
  }, [loadCatalog, resetSubmission]);

  const name = watch("name");
  const deferredDirectoryFallback =
    (quickStart && catalogError) ||
    catalogErrorCode === "model/configuration-required";
  const supportsDirectories =
    catalog !== null
      ? catalog.directorySelectionSupported === true
      : deferredDirectoryFallback;
  const resourceChoiceLocked = preparing || isLocked;
  const canCreate =
    !catalogLoading &&
    (supportsDirectories
      ? directoryPath.trim().length > 0 &&
        (!catalogError || deferredDirectoryFallback)
      : !catalogError && isSelectionAvailable(catalog, resourceSelection));

  const doSubmit = (event?: FormEvent): void => {
    event?.preventDefault();
    if (
      supportsDirectories &&
      name.trim() === "" &&
      directoryPath.trim() !== ""
    ) {
      const derivedName = deriveFolderBasename(directoryPath);
      if (derivedName !== "") {
        nameEditedRef.current = false;
        setValue("name", derivedName);
        clearErrors("name");
      }
    }
    void handleSubmit(async (values) => {
      if (preparingRef.current) return;
      let selection = resourceSelection;
      let projectName = values.name;
      if (supportsDirectories) {
        if (
          state.phase === "retry-locked" &&
          preparedSelection.current !== null
        ) {
          selection = preparedSelection.current;
        } else {
          preparingRef.current = true;
          setPreparing(true);
          setDirectoryError(null);
          setDirectoryErrorCode(null);
          try {
            const prepared = await prepareProjectDirectory(
              token ?? "local",
              directoryPath,
              createDirectory,
              { onUnauthenticated: reportUnauthenticated },
            );
            if (!mountedRef.current) return;
            if (prepared.existingProject !== null) {
              session?.setProjectId(prepared.existingProject.projectId);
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
            if (!nameEditedRef.current) projectName = prepared.name;
          } catch (failure) {
            const errCode =
              failure instanceof ProjectDirectoryError
                ? (failure.code ?? null)
                : null;
            setDirectoryErrorCode(errCode);
            setDirectoryError(
              errCode === "connect-failed"
                ? t("shell.modelSetup.unavailable")
                : failure instanceof ProjectDirectoryError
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
      }
      if (
        selection === null ||
        (!supportsDirectories &&
          (!isSelectionAvailable(catalog, selection) || catalogError))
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
    <form className="flex flex-col gap-ui-4" onSubmit={doSubmit}>
      {supportsDirectories ? (
        <>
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
              setDirectoryErrorCode(null);
              if (!nameEditedRef.current) {
                setValue("name", deriveFolderBasename(next));
              }
            }}
            onCreateChange={setCreateDirectory}
          />
          {directoryErrorCode === "model/configuration-required" ? (
            <div>
              <Button
                type="button"
                variant="primary"
                onClick={() => requestModelSetupDialog("manual")}
              >
                {t("settings.modelServices.gate.openModelSetupAction")}
              </Button>
            </div>
          ) : null}
        </>
      ) : (
        <fieldset
          className="m-0 flex flex-col gap-2 border-0 p-0 text-small text-muted-foreground"
          disabled={resourceChoiceLocked}
        >
          <legend className="mb-1.5 font-sans text-caption font-medium text-muted-foreground">
            {t("governance.forms.createFilesLegend")}
          </legend>
          {catalogLoading ? (
            <p role="status" className="m-0">
              {t("governance.forms.createLoadingProfiles")}
            </p>
          ) : catalogError ? (
            <div
              role="alert"
              className={cn(
                "m-0 flex flex-col items-start gap-ui-2 text-small text-destructive",
              )}
            >
              <p className="m-0">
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
              {catalog.profiles.every((profile) => !profile.available) ? (
                <p className="m-0 text-caption">
                  {t("governance.forms.createNoProfilesHint")}
                </p>
              ) : catalog.profiles.filter((profile) => profile.available)
                  .length > 1 && resourceSelection === null ? (
                <p className="m-0 text-caption">
                  {t("governance.forms.createSelectProfileHint")}
                </p>
              ) : null}
            </>
          ) : null}
        </fieldset>
      )}

      <div
        className={
          supportsDirectories
            ? "rounded-md bg-surface-subtle/40 px-3 py-2.5 [&_input]:h-8 [&_input]:bg-background/80 [&_input]:text-small"
            : undefined
        }
      >
        <Field
          control="input"
          label={t("governance.forms.createName")}
          disabled={resourceChoiceLocked}
          placeholder={
            supportsDirectories
              ? t("governance.forms.createNamePlaceholderQuick")
              : t("governance.forms.createNamePlaceholder")
          }
          error={formState.errors.name?.message}
          value={name}
          onChange={(next) => {
            nameEditedRef.current = next.trim().length > 0;
            setValue("name", next, { shouldDirty: true });
            if (next.trim().length > 0) {
              clearErrors("name");
            }
          }}
        />
      </div>

      {state.rejection === "ProjectResourceUnavailable" ? (
        <div
          role="alert"
          className={cn(
            "m-0 flex flex-col items-start gap-ui-2 rounded-sm border border-solid border-destructive/30 bg-destructive/5 px-3 py-2 text-small text-destructive",
          )}
        >
          <p className="m-0">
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
      <div className="flex justify-end pt-1">
        <Button
          variant="primary"
          type="submit"
          className="px-5"
          loading={preparing || state.phase === "submitting"}
          disabled={resourceChoiceLocked || !canCreate}
        >
          {quickStart
            ? t("governance.forms.createSubmitQuick")
            : t("governance.forms.createSubmit")}
        </Button>
      </div>
    </form>
  );
  return embedded ? (
    form
  ) : (
    <Card title={t("governance.forms.createCardTitle")}>{form}</Card>
  );
}
