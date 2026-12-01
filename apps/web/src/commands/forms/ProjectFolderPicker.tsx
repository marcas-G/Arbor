import type { Problem } from "@arbor/api-contracts";
import { useId, useRef, useState } from "react";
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
  const { t } = useI18n();
  const pathInputId = useId();
  const pathErrorId = `${pathInputId}-error`;
  const filterInputId = useId();
  const [listing, setListing] = useState<ProjectDirectoryListing | null>(null);
  const [browsing, setBrowsing] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [subFilter, setSubFilter] = useState("");
  const generation = useRef(0);

  const browse = async (target?: string): Promise<void> => {
    const requestGeneration = ++generation.current;
    setBrowsing(true);
    setLoading(true);
    setError(null);
    setSubFilter("");
    try {
      const next = await browseProjectDirectories(token, target, {
        onUnauthenticated,
      });
      if (requestGeneration !== generation.current) return;
      setListing(next);
    } catch (failure) {
      if (requestGeneration !== generation.current) return;
      setError(
        failure instanceof ProjectDirectoryError
          ? t(failure.messageKey)
          : failure instanceof Error
            ? failure.message
            : t("governance.forms.folderReadFailed"),
      );
    } finally {
      if (requestGeneration === generation.current) setLoading(false);
    }
  };

  const selectPath = (targetPath: string): void => {
    onPathChange(targetPath);
    onCreateChange(false);
    setBrowsing(false);
  };

  const filteredEntries =
    listing?.entries.filter((entry) =>
      entry.name
        .toLocaleLowerCase()
        .includes(subFilter.trim().toLocaleLowerCase()),
    ) ?? [];
  const breadcrumbs = listing !== null ? parseBreadcrumbs(listing.path) : [];

  return (
    <div className="grid min-w-0 gap-ui-2">
      <div className="arbor-field grid gap-ui-1">
        <label
          htmlFor={pathInputId}
          className="arbor-field-label text-caption font-semibold text-muted-foreground"
        >
          {t("governance.forms.folderLabel")}
        </label>
        <div className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-ui-2">
          <Input
            id={pathInputId}
            value={path}
            disabled={disabled}
            placeholder={t("governance.forms.folderPlaceholder")}
            aria-invalid={pathError !== undefined}
            aria-describedby={pathError !== undefined ? pathErrorId : undefined}
            className="arbor-field-control font-mono text-small"
            onChange={(event) => onPathChange(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter") {
                event.preventDefault();
                void browse(path.trim() || undefined);
              }
            }}
          />
          <Button
            variant="quiet"
            className="border-border bg-surface-subtle text-foreground hover:border-border-strong hover:bg-rail-raised hover:text-foreground"
            disabled={disabled}
            aria-label={t("governance.forms.folderBrowse")}
            title={t("governance.forms.folderBrowse")}
            onClick={() => void browse(path.trim() || undefined)}
          >
            <Icon name="folder-open" size={15} />
            <span className="max-[28rem]:sr-only">
              {t("governance.forms.folderBrowse")}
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

      <div className="flex flex-wrap items-center justify-between gap-x-ui-4 gap-y-ui-1">
        <Checkbox
          label={t("governance.forms.folderCreateCheckbox")}
          checked={create}
          disabled={disabled}
          onCheckedChange={onCreateChange}
        />
      </div>

      {create ? (
        <p className="m-0 text-caption text-muted-foreground">
          {t("governance.forms.folderCreateHint")}
        </p>
      ) : (
        <p className="m-0 text-caption text-muted-foreground">
          {t("governance.forms.folderHostHint")}
        </p>
      )}

      {browsing ? (
        <section
          aria-label={t("governance.forms.folderDialogLegend")}
          className="grid min-w-0 overflow-hidden rounded-sm border border-solid border-border bg-card"
        >
          <div className="flex flex-wrap items-center justify-between gap-ui-2 border-b border-solid border-border bg-surface-subtle px-ui-2 py-ui-1">
            <div className="flex min-w-0 flex-1 flex-wrap items-center gap-0.5 font-mono text-caption">
              {breadcrumbs.map((crumb, idx) => (
                <span
                  key={crumb.target}
                  className="inline-flex items-center gap-0.5"
                >
                  {idx > 0 && crumb.label !== "/" ? (
                    <span className="text-subtle select-none">/</span>
                  ) : null}
                  <button
                    type="button"
                    disabled={disabled || loading}
                    className="cursor-pointer rounded-sm border-0 bg-transparent px-1 py-0.5 font-mono text-caption text-foreground hover:bg-accent hover:text-accent-foreground disabled:opacity-50"
                    onClick={() => void browse(crumb.target)}
                  >
                    {crumb.label}
                  </button>
                </span>
              ))}
            </div>
            <div className="flex flex-wrap items-center gap-1">
              <Button
                variant="quiet"
                className="size-7 min-h-7 p-0 text-muted-foreground"
                disabled={disabled || loading}
                aria-label={t("governance.forms.folderHome")}
                title={t("governance.forms.folderHome")}
                onClick={() => void browse()}
              >
                <Icon name="house" size={14} />
              </Button>
              <Button
                variant="quiet"
                className="size-7 min-h-7 p-0 text-muted-foreground"
                disabled={
                  disabled ||
                  loading ||
                  listing === null ||
                  listing.parent === listing.path
                }
                aria-label={t("governance.forms.folderParent")}
                title={t("governance.forms.folderParent")}
                onClick={() => void browse(listing?.parent)}
              >
                <Icon name="arrow-up" size={14} />
              </Button>
              <Button
                variant="quiet"
                className="size-7 min-h-7 p-0 text-muted-foreground"
                disabled={disabled}
                aria-label={t("governance.forms.folderCollapse")}
                title={t("governance.forms.folderCollapse")}
                onClick={() => {
                  generation.current += 1;
                  setBrowsing(false);
                  setLoading(false);
                }}
              >
                <Icon name="close" size={14} />
              </Button>
              {listing !== null && !loading && error === null ? (
                <Button
                  variant="primary"
                  className="min-h-7 h-7 px-2.5 py-0 text-caption"
                  disabled={disabled}
                  onClick={() => selectPath(listing.path)}
                >
                  {t("governance.forms.folderUseCurrent")}
                </Button>
              ) : null}
            </div>
          </div>

          {loading ? (
            <p
              role="status"
              className="m-0 p-ui-3 text-small text-muted-foreground"
            >
              {t("governance.forms.folderLoading")}
            </p>
          ) : null}
          {error ? (
            <p role="alert" className="m-0 p-ui-3 text-small text-destructive">
              {error}
            </p>
          ) : null}

          {listing !== null && !loading && error === null ? (
            <>
              <div className="flex flex-wrap items-center justify-between gap-ui-2 border-b border-solid border-border px-ui-2 py-1">
                <p
                  className="m-0 flex min-w-0 flex-1 items-center gap-1.5 truncate font-mono text-caption text-muted-foreground"
                  title={listing.path}
                >
                  <Icon
                    name="folder-open"
                    size={13}
                    className="shrink-0 text-accent-foreground"
                  />
                  <span className="truncate">{listing.path}</span>
                </p>
                {listing.entries.length > 4 ? (
                  <label className="relative flex w-44 items-center max-[28rem]:w-full">
                    <Icon
                      name="search"
                      size={13}
                      className="pointer-events-none absolute left-2 text-muted-foreground"
                    />
                    <input
                      id={filterInputId}
                      type="search"
                      value={subFilter}
                      disabled={disabled}
                      aria-label={t("governance.forms.folderFilterLabel")}
                      placeholder={t(
                        "governance.forms.folderFilterPlaceholder",
                      )}
                      onChange={(event) => setSubFilter(event.target.value)}
                      className="h-7 w-full rounded-sm border border-solid border-border bg-background py-1 pr-2 pl-7 font-sans text-caption text-foreground placeholder:text-muted-foreground focus-visible:border-ring focus-visible:outline-1 focus-visible:outline-ring"
                    />
                  </label>
                ) : null}
              </div>

              {filteredEntries.length > 0 ? (
                <ul className="m-0 grid max-h-60 list-none divide-y divide-border overflow-y-auto p-0">
                  {filteredEntries.map((entry) => (
                    <li
                      key={entry.path}
                      className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-1 px-1.5 py-0.5 hover:bg-surface-subtle"
                    >
                      <button
                        type="button"
                        disabled={disabled}
                        className="flex min-h-7 w-full cursor-pointer items-center gap-1.5 wrap-anywhere border-0 bg-transparent px-1.5 py-1 text-left font-mono text-small text-foreground hover:text-accent-foreground"
                        onClick={() => void browse(entry.path)}
                      >
                        <Icon
                          name="folder"
                          size={13}
                          className="shrink-0 text-muted-foreground"
                        />
                        <span>{entry.name} /</span>
                      </button>
                      <Button
                        variant="quiet"
                        disabled={disabled}
                        aria-label={`${t("governance.forms.folderSelectEntry")} ${entry.name}`}
                        title={`${t("governance.forms.folderSelectEntry")} ${entry.name}`}
                        className="size-7 min-h-7 p-0 text-muted-foreground hover:bg-accent hover:text-accent-foreground"
                        onClick={() => selectPath(entry.path)}
                      >
                        <Icon name="check" size={14} />
                      </Button>
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="m-0 p-ui-3 text-caption text-muted-foreground">
                  {t("governance.forms.folderEmpty")}
                </p>
              )}
              {listing.truncated ? (
                <p className="m-0 border-t border-solid border-border bg-surface-subtle px-ui-2 py-1 text-caption text-muted-foreground">
                  {t("governance.forms.folderTruncated")}
                </p>
              ) : null}
            </>
          ) : null}
        </section>
      ) : null}
    </div>
  );
}
