import type { Problem } from "@arbor/api-contracts";
import { useRef, useState } from "react";
import {
  browseProjectDirectories,
  ProjectDirectoryError,
  type ProjectDirectoryListing,
} from "../../api/projectDirectories.js";
import { Button } from "../../components/Button.js";
import { Field } from "../../components/Field.js";
import { Checkbox } from "../../components/ui/checkbox.js";
import { useI18n } from "../../i18n/I18nProvider.js";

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
  const [listing, setListing] = useState<ProjectDirectoryListing | null>(null);
  const [browsing, setBrowsing] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const generation = useRef(0);
  const browse = async (target?: string): Promise<void> => {
    const requestGeneration = ++generation.current;
    setBrowsing(true);
    setLoading(true);
    setError(null);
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
  return (
    <div className="grid min-w-0 gap-ui-2">
      <Field
        control="input"
        label={t("governance.forms.folderLabel")}
        value={path}
        disabled={disabled}
        placeholder={t("governance.forms.folderPlaceholder")}
        error={pathError}
        onChange={onPathChange}
      />
      <div className="flex flex-wrap items-center gap-ui-2">
        <Button
          disabled={disabled}
          onClick={() => void browse(path || undefined)}
        >
          {t("governance.forms.folderBrowse")}
        </Button>
        <Checkbox
          label={t("governance.forms.folderCreateCheckbox")}
          checked={create}
          disabled={disabled}
          onCheckedChange={onCreateChange}
        />
      </div>
      <p className="m-0 text-caption text-muted-foreground">
        {t("governance.forms.folderHostHint")}
      </p>
      {create ? (
        <p className="m-0 text-caption text-muted-foreground">
          {t("governance.forms.folderCreateHint")}
        </p>
      ) : null}
      {browsing ? (
        <fieldset
          disabled={disabled}
          className="grid min-w-0 gap-ui-2 rounded-sm border border-solid border-border p-ui-3"
        >
          <legend>{t("governance.forms.folderDialogLegend")}</legend>
          <div className="flex flex-wrap gap-ui-2">
            <Button disabled={loading} onClick={() => void browse()}>
              {t("governance.forms.folderHome")}
            </Button>
            <Button
              disabled={
                loading || listing === null || listing.parent === listing.path
              }
              onClick={() => void browse(listing?.parent)}
            >
              {t("governance.forms.folderParent")}
            </Button>
            <Button
              onClick={() => {
                generation.current += 1;
                setBrowsing(false);
                setLoading(false);
              }}
            >
              {t("governance.forms.folderCollapse")}
            </Button>
          </div>
          {loading ? (
            <p role="status" className="m-0 text-muted-foreground">
              {t("governance.forms.folderLoading")}
            </p>
          ) : null}
          {error ? (
            <p role="alert" className="m-0 text-destructive">
              {error}
            </p>
          ) : null}
          {listing !== null && !loading && error === null ? (
            <>
              <p className="m-0 wrap-anywhere font-mono text-foreground">
                {listing.path}
              </p>
              <Button
                onClick={() => {
                  onPathChange(listing.path);
                  onCreateChange(false);
                  setBrowsing(false);
                }}
              >
                {t("governance.forms.folderUseCurrent")}
              </Button>
              <ul className="m-0 grid max-h-72 list-none overflow-y-auto p-0">
                {listing.entries.map((entry) => (
                  <li key={entry.path}>
                    <button
                      type="button"
                      className="w-full wrap-anywhere border-0 bg-card p-ui-2 text-left font-sans text-foreground hover:bg-accent"
                      onClick={() => void browse(entry.path)}
                    >
                      {entry.name} /
                    </button>
                  </li>
                ))}
              </ul>
              {listing.entries.length === 0 ? (
                <p className="m-0 text-muted-foreground">
                  {t("governance.forms.folderEmpty")}
                </p>
              ) : null}
              {listing.truncated ? (
                <p className="m-0 text-muted-foreground">
                  {t("governance.forms.folderTruncated")}
                </p>
              ) : null}
            </>
          ) : null}
        </fieldset>
      ) : null}
    </div>
  );
}
