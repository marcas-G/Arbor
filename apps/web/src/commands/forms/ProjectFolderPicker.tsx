import type { Problem } from "@arbor/api-contracts";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import {
  requestModelSetupDialog,
  subscribeModelConfigured,
} from "../../api/modelConfigurationEvents.js";
import {
  browseProjectDirectories,
  ProjectDirectoryError,
  type ProjectDirectoryListing,
} from "../../api/projectDirectories.js";
import { Button } from "../../components/Button.js";
import { Icon } from "../../components/Icon.js";
import { Checkbox } from "../../components/ui/checkbox.js";
import { Input } from "../../components/ui/input.js";
import { useI18n } from "../../i18n/I18nProvider.js";

function parseBreadcrumbs(
  rawPath: string,
): ReadonlyArray<{ readonly label: string; readonly target: string }> {
  const trimmed = rawPath.trim();
  if (trimmed === "") return [];
  if (/^[A-Za-z]:/u.test(trimmed)) {
    const parts = trimmed.split(/[\\/]+/u).filter(Boolean);
    const drive = parts[0] ?? trimmed;
    const segments: Array<{ label: string; target: string }> = [
      { label: `${drive}\\`, target: `${drive}\\` },
    ];
    let current = drive;
    for (const part of parts.slice(1)) {
      current = `${current}\\${part}`;
      segments.push({ label: part, target: current });
    }
    return segments;
  }
  const parts = trimmed.split("/").filter(Boolean);
  const segments: Array<{ label: string; target: string }> = [
    { label: "/", target: "/" },
  ];
  let current = "";
  for (const part of parts) {
    current = `${current}/${part}`;
    segments.push({ label: part, target: current });
  }
  return segments;
}

export function ProjectFolderPicker({
  token,
  path,
  create,
  disabled,
  error: pathError,
  onPathChange,
  onCreateChange,
  onUnauthenticated,
}: {
  readonly token: string;
  readonly path: string;
  readonly create: boolean;
  readonly disabled: boolean;
  readonly error?: string | undefined;
  readonly onPathChange: (path: string) => void;
  readonly onCreateChange: (create: boolean) => void;
  readonly onUnauthenticated?: ((problem: Problem) => void) | undefined;
}) {
  const { locale, t } = useI18n();
  const pathInputId = useId();
  const pathErrorId = `${pathInputId}-error`;
  const filterInputId = useId();
  const [listing, setListing] = useState<ProjectDirectoryListing | null>(null);
  const [browsing, setBrowsing] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [errorCode, setErrorCode] = useState<string | null>(null);
  const [subFilter, setSubFilter] = useState("");
  const [showHidden, setShowHidden] = useState(false);
  const generation = useRef(0);
  const browsingRef = useRef(false);
  browsingRef.current = browsing;
  const lastTargetRef = useRef<string | undefined>(undefined);

  const browse = useCallback(
    async (target?: string): Promise<void> => {
      const requestGeneration = ++generation.current;
      lastTargetRef.current = target;
      setBrowsing(true);
      setLoading(true);
      setError(null);
      setErrorCode(null);
      setSubFilter("");
      try {
        const next = await browseProjectDirectories(token, target, {
          onUnauthenticated,
        });
        if (requestGeneration !== generation.current) return;
        setListing(next);
      } catch (failure) {
        if (requestGeneration !== generation.current) return;
        const code =
          failure instanceof ProjectDirectoryError
            ? (failure.code ?? null)
            : null;
        setErrorCode(code);
        setError(
          code === "connect-failed"
            ? t("shell.modelSetup.unavailable")
            : failure instanceof ProjectDirectoryError
              ? t(failure.messageKey)
              : failure instanceof Error
                ? failure.message
                : t("governance.forms.folderReadFailed"),
        );
      } finally {
        if (requestGeneration === generation.current) setLoading(false);
      }
    },
    [onUnauthenticated, t, token],
  );

  useEffect(() => {
    return subscribeModelConfigured(() => {
      setError(null);
      setErrorCode(null);
      if (browsingRef.current) {
        void browse(lastTargetRef.current);
      }
    });
  }, [browse]);

  const selectPath = (targetPath: string): void => {
    onPathChange(targetPath);
    onCreateChange(false);
    setBrowsing(false);
  };

  const trimmedFilter = subFilter.trim().toLocaleLowerCase();
  const revealHidden = showHidden || trimmedFilter.startsWith(".");
  const hiddenCount =
    listing?.entries.filter((entry) => entry.name.startsWith(".")).length ?? 0;
  const filteredEntries =
    listing?.entries.filter((entry) => {
      if (!revealHidden && entry.name.startsWith(".")) return false;
      if (trimmedFilter === "") return true;
      return entry.name.toLocaleLowerCase().includes(trimmedFilter);
    }) ?? [];
  const breadcrumbs = listing !== null ? parseBreadcrumbs(listing.path) : [];

  return (
    <div className="grid min-w-0 gap-ui-2">
      <div className="arbor-field grid gap-ui-1">
        <label
          htmlFor={pathInputId}
          className="arbor-field-label text-caption font-medium text-muted-foreground"
        >
          {t("governance.forms.folderLabel")}
        </label>
        <div className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-1.5">
          <div className="relative min-w-0">
            <Icon
              name="folder"
              size={14}
              className="pointer-events-none absolute top-1/2 left-2.5 -translate-y-1/2 text-subtle"
            />
            <Input
              id={pathInputId}
              value={path}
              disabled={disabled}
              placeholder={t("governance.forms.folderPlaceholder")}
              aria-invalid={pathError !== undefined}
              aria-describedby={
                pathError !== undefined ? pathErrorId : undefined
              }
              className="arbor-field-control pl-8 font-mono text-small"
              onChange={(event) => onPathChange(event.target.value)}
              onKeyDown={(event) => {
                if (
                  event.key === "Enter" &&
                  !event.nativeEvent.isComposing &&
                  event.keyCode !== 229
                ) {
                  event.preventDefault();
                  void browse(path.trim() || undefined);
                }
              }}
            />
          </div>
          <Button
            variant="quiet"
            className="h-9 rounded-md border-border/70 bg-surface-subtle/60 px-3 text-small text-foreground hover:border-border-strong/70 hover:bg-surface-subtle hover:text-foreground"
            disabled={disabled}
            onClick={() => {
              if (browsing) {
                generation.current += 1;
                setBrowsing(false);
                setLoading(false);
              } else {
                void browse(path.trim() || undefined);
              }
            }}
          >
            <Icon name="folder-open" size={14} />
            <span>
              {browsing
                ? t("governance.forms.folderCollapse")
                : t("governance.forms.folderBrowse")}
            </span>
          </Button>
        </div>
        {pathError === undefined ? null : (
          <p
            id={pathErrorId}
            role="alert"
            className="arbor-field-error m-0 text-small text-destructive"
          >
            {pathError}
          </p>
        )}
      </div>

      {browsing ? (
        <section
          aria-label={t("governance.forms.folderDialogLegend")}
          onKeyDown={(event) => {
            if (event.key === "Escape") {
              event.preventDefault();
              event.stopPropagation();
              generation.current += 1;
              setBrowsing(false);
              setLoading(false);
            }
          }}
          className="grid min-w-0 overflow-hidden rounded-lg border border-solid border-border/65 bg-card shadow-card"
        >
          <div className="flex items-center justify-between gap-1.5 border-b border-solid border-border/55 bg-surface-subtle/50 px-3 py-2">
            <div className="arbor-thin-scroll flex min-w-0 flex-1 items-center gap-0.5 overflow-x-auto font-mono text-caption">
              {breadcrumbs.map((crumb, idx) => (
                <span
                  key={crumb.target}
                  className="inline-flex shrink-0 items-center gap-0.5"
                >
                  {idx > 0 &&
                  crumb.label !== "/" &&
                  breadcrumbs[idx - 1]?.label !== "/" ? (
                    <span className="text-subtle select-none">/</span>
                  ) : null}
                  <button
                    type="button"
                    disabled={disabled || loading}
                    className="arbor-ui-ease cursor-pointer rounded-sm border-0 bg-transparent px-1.5 py-0.5 font-mono text-caption text-foreground hover:bg-accent hover:text-accent-foreground disabled:opacity-50"
                    onClick={() => void browse(crumb.target)}
                  >
                    {crumb.label}
                  </button>
                </span>
              ))}
            </div>
            <div className="flex shrink-0 items-center gap-0.5">
              <button
                type="button"
                aria-label={t("governance.forms.folderHome")}
                title={t("governance.forms.folderHome")}
                disabled={disabled || loading}
                onClick={() => void browse()}
                className="arbor-ui-ease grid h-6 w-6 cursor-pointer place-items-center rounded-sm border-0 bg-transparent text-muted-foreground hover:bg-accent hover:text-accent-foreground disabled:cursor-default disabled:opacity-40"
              >
                <Icon name="home" size={13} />
              </button>
              <button
                type="button"
                aria-label={t("governance.forms.folderParent")}
                title={t("governance.forms.folderParent")}
                disabled={
                  disabled ||
                  loading ||
                  listing === null ||
                  listing.parent === listing.path
                }
                onClick={() => void browse(listing?.parent)}
                className="arbor-ui-ease grid h-6 w-6 cursor-pointer place-items-center rounded-sm border-0 bg-transparent text-muted-foreground hover:bg-accent hover:text-accent-foreground disabled:cursor-default disabled:opacity-40"
              >
                <Icon name="arrow-up" size={13} />
              </button>
            </div>
          </div>

          {loading ? (
            <p
              role="status"
              className="m-0 px-3 py-4 text-small text-muted-foreground"
            >
              {t("governance.forms.folderLoading")}
            </p>
          ) : null}
          {error ? (
            <div
              role="alert"
              className="flex flex-wrap items-center justify-between gap-ui-2 p-ui-3 text-small text-destructive"
            >
              <p className="m-0 min-w-0 flex-1">{error}</p>
              {errorCode === "model/configuration-required" ? (
                <Button
                  type="button"
                  variant="primary"
                  onClick={() => requestModelSetupDialog("manual")}
                >
                  {t("settings.modelServices.gate.openModelSetupAction")}
                </Button>
              ) : null}
            </div>
          ) : null}

          {listing !== null && !loading && error === null ? (
            <>
              {listing.entries.length > 0 ? (
                <div className="relative flex items-center border-b border-solid border-border/55 bg-background/50 px-3 py-2 focus-within:bg-background focus-within:ring-1 focus-within:ring-ring/60 focus-within:ring-inset">
                  <Icon
                    name="command"
                    size={13}
                    className="pointer-events-none mr-1.5 shrink-0 text-subtle"
                  />
                  <input
                    id={filterInputId}
                    type="search"
                    value={subFilter}
                    disabled={disabled}
                    aria-label={t("governance.forms.folderFilterLabel")}
                    placeholder={t("governance.forms.folderFilterPlaceholder")}
                    onChange={(event) => setSubFilter(event.target.value)}
                    onKeyDown={(event) => {
                      if (
                        event.key === "Enter" &&
                        !event.nativeEvent.isComposing &&
                        event.keyCode !== 229
                      ) {
                        event.preventDefault();
                      }
                    }}
                    className="h-6 min-w-0 flex-1 border-0 bg-transparent font-sans text-caption text-foreground placeholder:text-muted-foreground focus-visible:outline-none"
                  />
                </div>
              ) : null}

              {filteredEntries.length > 0 ? (
                <ul className="arbor-thin-scroll m-0 grid max-h-52 list-none divide-y divide-border/40 overflow-y-auto p-0">
                  {filteredEntries.map((entry) => (
                    <li
                      key={entry.path}
                      className="group grid grid-cols-[minmax(0,1fr)_auto] items-center gap-1.5 px-2.5 py-1 transition-colors hover:bg-surface-subtle/70"
                    >
                      <button
                        type="button"
                        disabled={disabled}
                        className="flex min-h-8 w-full cursor-pointer items-center gap-2 truncate border-0 bg-transparent px-1 py-1 text-left font-sans text-small text-foreground hover:text-accent-foreground"
                        onClick={() => void browse(entry.path)}
                      >
                        <Icon
                          name="folder"
                          size={14}
                          className="shrink-0 text-muted-foreground group-hover:text-primary"
                        />
                        <span className="truncate">{entry.name}</span>
                      </button>
                      <Button
                        variant="quiet"
                        disabled={disabled}
                        aria-label={`${t("governance.forms.folderSelectEntry")} ${entry.name}`}
                        className="min-h-6 h-6 px-2 py-0 text-caption opacity-85 group-hover:opacity-100"
                        onClick={() => selectPath(entry.path)}
                      >
                        {t("governance.forms.folderSelectEntry")}
                      </Button>
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="m-0 px-3 py-4 text-caption text-muted-foreground">
                  {t("governance.forms.folderEmpty")}
                </p>
              )}
              {listing.truncated ? (
                <p className="m-0 border-t border-solid border-border/55 bg-surface-subtle/50 px-3 py-1.5 text-caption text-muted-foreground">
                  {t("governance.forms.folderTruncated")}
                </p>
              ) : null}
              <div className="flex items-center justify-between gap-2 border-t border-solid border-border/55 bg-surface-subtle/50 px-3 py-2">
                {hiddenCount > 0 ? (
                  <button
                    type="button"
                    disabled={disabled}
                    onClick={() => setShowHidden((prev) => !prev)}
                    className="cursor-pointer border-0 bg-transparent p-0 font-sans text-caption text-muted-foreground hover:text-foreground"
                  >
                    {revealHidden
                      ? locale === "en"
                        ? `Hide dotfiles (${hiddenCount})`
                        : `隐藏点目录 (${hiddenCount})`
                      : locale === "en"
                        ? `Show hidden (${hiddenCount})`
                        : `显示隐藏目录 (${hiddenCount})`}
                  </button>
                ) : (
                  <span />
                )}
                <Button
                  variant="primary"
                  className="min-h-7 h-7 px-2.5 py-0 text-caption"
                  disabled={disabled}
                  onClick={() => selectPath(listing.path)}
                >
                  {t("governance.forms.folderUseCurrent")}
                </Button>
              </div>
            </>
          ) : null}
        </section>
      ) : null}

      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1">
        <Checkbox
          label={t("governance.forms.folderCreateCheckbox")}
          checked={create}
          disabled={disabled}
          onCheckedChange={onCreateChange}
        />
        {create ? (
          <span className="text-caption text-muted-foreground">
            {t("governance.forms.folderCreateHint")}
          </span>
        ) : null}
      </div>
    </div>
  );
}
