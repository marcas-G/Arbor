import type { WorkspaceDetailRes } from "@arbor/api-contracts";
import { type FormEvent, useEffect, useMemo, useRef, useState } from "react";
import { Button } from "../../components/Button.js";
import { Card } from "../../components/Card.js";
import { Field } from "../../components/Field.js";
import { useI18n } from "../../i18n/I18nProvider.js";
import { cn } from "../../lib/utils.js";
import { decideSandboxPolicyPayloadFromCandidate } from "../sandbox-policy-selection.js";
import { makeSandboxPolicySelectionSchema } from "../schemas.js";
import type { CommandReceiptView } from "../submitCommand.js";
import { useCommandSubmission } from "../useCommandSubmission.js";
import { FormFeedback } from "./FormFeedback.js";

type CandidateRead = NonNullable<
  WorkspaceDetailRes["sandboxPolicyCandidateRead"]
>;

export function DecideSandboxPolicyForm({
  projectId,
  workspaceId,
  executionId,
  actor,
  token,
  candidateRead,
  onSubmitted,
  onStaleReceipt,
  onCandidateSelected,
}: {
  readonly projectId: string;
  readonly workspaceId: string;
  readonly executionId: string;
  readonly actor: string;
  readonly token?: string | undefined;
  readonly candidateRead: CandidateRead;
  readonly onSubmitted: (receipt: CommandReceiptView) => void;
  readonly onStaleReceipt: () => void;
  readonly onCandidateSelected: () => void;
}) {
  const { t } = useI18n();
  const selectionSchema = useMemo(
    () => makeSandboxPolicySelectionSchema(t),
    [t],
  );
  const profileLabel = (profile: "ReadOnly" | "WorkspaceWrite"): string =>
    profile === "ReadOnly"
      ? t("governance.forms.sandboxProfileReadOnly")
      : t("governance.forms.sandboxProfileWorkspaceWrite");
  const networkLabel = (mode: "Disabled" | "Restricted" | "Enabled"): string =>
    mode === "Disabled"
      ? t("governance.forms.sandboxNetworkDisabled")
      : mode === "Restricted"
        ? t("governance.forms.sandboxNetworkRestricted")
        : t("governance.forms.sandboxNetworkEnabled");
  const { state, submit } = useCommandSubmission({
    actor,
    token,
    onSubmitted,
  });
  const [candidateId, setCandidateId] = useState("");
  const [expiresAt, setExpiresAt] = useState("");
  const [networkDestinationsText, setNetworkDestinationsText] = useState("");
  const [trustedLocalConfirmed, setTrustedLocalConfirmed] = useState(false);
  const [validationError, setValidationError] = useState<string | null>(null);
  const staleNotified = useRef(false);
  const candidate = candidateRead.candidates.find(
    (item) => item.candidateId === candidateId,
  );
  const destinations = networkDestinationsText
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  const requiresRestrictedDestinations =
    candidate?.kind === "OsEnforced" && candidate.networkMode === "Restricted";
  useEffect(() => {
    if (
      state.rejection === "StaleSandboxPolicyInputs" &&
      !staleNotified.current
    ) {
      staleNotified.current = true;
      onStaleReceipt();
    }
  }, [onStaleReceipt, state.rejection]);

  const doSubmit = (event?: FormEvent): void => {
    event?.preventDefault();
    if (candidate === undefined) {
      setValidationError(t("governance.forms.sandboxErrSelect"));
      return;
    }
    const selection = selectionSchema.safeParse({
      candidateId,
      decisionExpiresAt: expiresAt,
      networkDestinations: destinations,
      trustedLocalConfirmed,
    });
    if (!selection.success) {
      setValidationError(
        selection.error.issues[0]?.message ??
          t("governance.forms.sandboxErrInvalid"),
      );
      return;
    }
    const mapped = decideSandboxPolicyPayloadFromCandidate({
      read: candidateRead,
      candidateId: selection.data.candidateId,
      projectId,
      workspaceId,
      executionId,
      decisionExpiresAt: selection.data.decisionExpiresAt,
      networkDestinations: selection.data.networkDestinations,
      trustedLocalConfirmed: selection.data.trustedLocalConfirmed,
    });
    if (mapped._tag !== "Ready") {
      setValidationError(
        mapped.reason === "TrustedLocalNeedsExplicitConfirmation"
          ? t("governance.forms.sandboxErrTrustedLocal")
          : mapped.reason === "NetworkDestinationsInvalid"
            ? t("governance.forms.sandboxErrDestinations")
            : t("governance.forms.sandboxErrNotInRead"),
      );
      return;
    }
    setValidationError(null);
    void submit("DecideSandboxPolicy", projectId, mapped.payload);
  };

  return (
    <Card title={t("governance.forms.sandboxCardTitle")}>
      <form
        className={cn("arbor-command-form", "flex flex-col gap-ui-3")}
        onSubmit={doSubmit}
      >
        <p>{t("governance.forms.sandboxIntro")}</p>
        <fieldset className="arbor-sandbox-candidate-list">
          <legend>{t("governance.forms.sandboxLegend")}</legend>
          {candidateRead.candidates.map((item) => {
            const label =
              item.kind === "TrustedLocalUnconfinedV1"
                ? t("governance.forms.sandboxTrustedLocalOption")
                : `${profileLabel(item.profile)} · ${item.providerId} ${item.providerVersion} · ${t("governance.forms.sandboxCapabilityRevision", { revision: item.capabilityRevision })} · ${networkLabel(item.networkMode)}`;
            return (
              <label
                className={cn(
                  "arbor-command-check",
                  "flex items-center gap-ui-2 text-muted-foreground text-small",
                )}
                key={item.candidateId}
              >
                <input
                  type="radio"
                  name="sandbox-policy-candidate"
                  value={item.candidateId}
                  checked={candidateId === item.candidateId}
                  onChange={() => {
                    setCandidateId(item.candidateId);
                    setTrustedLocalConfirmed(false);
                    setNetworkDestinationsText("");
                    setValidationError(null);
                    onCandidateSelected();
                  }}
                />
                {label}
              </label>
            );
          })}
        </fieldset>
        {candidate?.kind === "TrustedLocalUnconfinedV1" ? (
          <label
            className={cn(
              "arbor-command-check",
              "flex items-center gap-ui-2 text-muted-foreground text-small",
            )}
          >
            <input
              type="checkbox"
              checked={trustedLocalConfirmed}
              onChange={(event) =>
                setTrustedLocalConfirmed(event.currentTarget.checked)
              }
            />
            {t("governance.forms.sandboxTrustedLocalConfirm")}
          </label>
        ) : null}
        {requiresRestrictedDestinations ? (
          <Field
            control="textarea"
            label={t("governance.forms.sandboxDestinationsLabel")}
            value={networkDestinationsText}
            onChange={setNetworkDestinationsText}
            placeholder="https://service.example"
          />
        ) : candidate?.kind === "OsEnforced" &&
          candidate.networkMode === "Enabled" ? (
          <p>{t("governance.forms.sandboxEnabledNotice")}</p>
        ) : null}
        <Field
          control="input"
          label={t("governance.forms.sandboxExpiresLabel")}
          value={expiresAt}
          onChange={setExpiresAt}
          placeholder="2030-01-01T00:00:00Z"
        />
        {validationError === null ? null : (
          <p role="alert" className="arbor-form-error">
            {validationError}
          </p>
        )}
        <FormFeedback state={state} onRetry={() => doSubmit()} />
        {state.rejection === "StaleSandboxPolicyInputs" ? (
          <p role="status">{t("governance.forms.sandboxStaleNotice")}</p>
        ) : null}
        <div className="arbor-command-actions">
          <Button
            type="submit"
            disabled={
              candidate === undefined ||
              expiresAt.length === 0 ||
              (candidate.kind === "TrustedLocalUnconfinedV1" &&
                !trustedLocalConfirmed) ||
              (requiresRestrictedDestinations && destinations.length === 0) ||
              state.phase === "submitting"
            }
          >
            {t("governance.forms.sandboxSubmit")}
          </Button>
        </div>
      </form>
    </Card>
  );
}
