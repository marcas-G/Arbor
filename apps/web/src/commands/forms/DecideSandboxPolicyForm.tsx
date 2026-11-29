import type { WorkspaceDetailRes } from "@arbor/api-contracts";
import {
  type FormEvent,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import { Button } from "../../components/Button.js";
import { Card } from "../../components/Card.js";
import { Field } from "../../components/Field.js";
import { Checkbox } from "../../components/ui/checkbox.js";
import { RadioOption } from "../../components/ui/radio-group.js";
import { useI18n } from "../../i18n/I18nProvider.js";
import { cn } from "../../lib/utils.js";
import { decideSandboxPolicyPayloadFromCandidate } from "../sandbox-policy-selection.js";
import { makeSandboxPolicySelectionSchema } from "../schemas.js";
import type { CommandReceiptView } from "../submitCommand.js";
import { useCommandSubmission } from "../useCommandSubmission.js";
import {
  type DurationPreset,
  durationPresetOptions,
  resolveDurationExpiryIso,
} from "./durationPreset.js";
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
  onAbandonRefetch,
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
  readonly onAbandonRefetch?: (() => void) | undefined;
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
  const { state, isLocked, submit, retryPending, abandonAndUnlock } =
    useCommandSubmission({
      actor,
      token,
      onSubmitted,
      onAbandonRefetch,
    });
  const [candidateId, setCandidateId] = useState("");
  const [durationPreset, setDurationPreset] = useState<DurationPreset>("8h");
  const [customExpiry, setCustomExpiry] = useState("");
  const [networkDestinationsText, setNetworkDestinationsText] = useState("");
  const [trustedLocalConfirmed, setTrustedLocalConfirmed] = useState(false);
  const [selectionError, setSelectionError] = useState<string | null>(null);
  const [destinationsError, setDestinationsError] = useState<string | null>(
    null,
  );
  const [customExpiryError, setCustomExpiryError] = useState<string | null>(
    null,
  );
  const selectionErrorId = useId();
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
    setSelectionError(null);
    setDestinationsError(null);
    setCustomExpiryError(null);
    if (candidate === undefined) {
      setSelectionError(t("governance.forms.sandboxErrSelect"));
      return;
    }
    const expiry = resolveDurationExpiryIso(durationPreset, customExpiry, t);
    if (!expiry.ok) {
      setCustomExpiryError(expiry.error);
      return;
    }
    const selection = selectionSchema.safeParse({
      candidateId,
      decisionExpiresAt: expiry.iso,
      networkDestinations: destinations,
      trustedLocalConfirmed,
    });
    if (!selection.success) {
      const issue = selection.error.issues[0];
      const message = issue?.message ?? t("governance.forms.sandboxErrInvalid");
      if (issue?.path[0] === "networkDestinations") {
        setDestinationsError(message);
      } else if (issue?.path[0] === "decisionExpiresAt") {
        setCustomExpiryError(message);
      } else {
        setSelectionError(message);
      }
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
      if (mapped.reason === "NetworkDestinationsInvalid") {
        setDestinationsError(t("governance.forms.sandboxErrDestinations"));
      } else if (mapped.reason === "TrustedLocalNeedsExplicitConfirmation") {
        setSelectionError(t("governance.forms.sandboxErrTrustedLocal"));
      } else {
        setSelectionError(t("governance.forms.sandboxErrNotInRead"));
      }
      return;
    }
    void submit("DecideSandboxPolicy", projectId, mapped.payload);
  };

  return (
    <Card title={t("governance.forms.sandboxCardTitle")}>
      <form
        className={cn("arbor-command-form", "flex flex-col gap-ui-3")}
        onSubmit={doSubmit}
      >
        <p>{t("governance.forms.sandboxIntro")}</p>
        <fieldset
          className="arbor-sandbox-candidate-list flex flex-col gap-ui-2 rounded-md border border-border p-ui-3"
          disabled={isLocked}
          aria-invalid={selectionError !== null ? true : undefined}
          aria-describedby={
            selectionError !== null ? selectionErrorId : undefined
          }
        >
          <legend>{t("governance.forms.sandboxLegend")}</legend>
          {candidateRead.candidates.map((item) => {
            const label =
              item.kind === "TrustedLocalUnconfinedV1"
                ? t("governance.forms.sandboxTrustedLocalOption")
                : `${profileLabel(item.profile)} · ${item.providerId} ${item.providerVersion} · ${t("governance.forms.sandboxCapabilityRevision", { revision: item.capabilityRevision })} · ${networkLabel(item.networkMode)}`;
            return (
              <RadioOption
                key={item.candidateId}
                name="sandbox-policy-candidate"
                value={item.candidateId}
                checked={candidateId === item.candidateId}
                disabled={isLocked}
                label={label}
                onSelect={() => {
                  setCandidateId(item.candidateId);
                  setTrustedLocalConfirmed(false);
                  setNetworkDestinationsText("");
                  setSelectionError(null);
                  setDestinationsError(null);
                  onCandidateSelected();
                }}
              />
            );
          })}
          {selectionError === null ? null : (
            <p
              id={selectionErrorId}
              role="alert"
              className="m-0 text-small text-destructive"
            >
              {selectionError}
            </p>
          )}
        </fieldset>
        {candidate?.kind === "TrustedLocalUnconfinedV1" ? (
          <Checkbox
            label={t("governance.forms.sandboxTrustedLocalConfirm")}
            checked={trustedLocalConfirmed}
            disabled={isLocked}
            onCheckedChange={(checked) => {
              setTrustedLocalConfirmed(checked);
              setSelectionError(null);
            }}
          />
        ) : null}
        {requiresRestrictedDestinations ? (
          <Field
            control="textarea"
            label={t("governance.forms.sandboxDestinationsLabel")}
            value={networkDestinationsText}
            disabled={isLocked}
            error={destinationsError ?? undefined}
            onChange={(next) => {
              setNetworkDestinationsText(next);
              setDestinationsError(null);
            }}
            onKeyDown={(event) => {
              if (
                (event.ctrlKey || event.metaKey) &&
                event.key === "Enter" &&
                !event.nativeEvent.isComposing &&
                !isLocked
              ) {
                event.preventDefault();
                doSubmit();
              }
            }}
            placeholder="https://service.example"
          />
        ) : candidate?.kind === "OsEnforced" &&
          candidate.networkMode === "Enabled" ? (
          <p>{t("governance.forms.sandboxEnabledNotice")}</p>
        ) : null}
        <Field
          control="select"
          label={t("governance.forms.grantExpires")}
          value={durationPreset}
          disabled={isLocked}
          options={durationPresetOptions(t)}
          onChange={(next) => {
            setDurationPreset(next as DurationPreset);
            setCustomExpiryError(null);
          }}
        />
        {durationPreset === "custom" ? (
          <Field
            control="input"
            type="datetime-local"
            label={t("governance.forms.customExpiryLabel")}
            value={customExpiry}
            disabled={isLocked}
            error={customExpiryError ?? undefined}
            onChange={(next) => {
              setCustomExpiry(next);
              setCustomExpiryError(null);
            }}
          />
        ) : null}
        <FormFeedback
          state={state}
          onRetry={() => void retryPending()}
          onAbandon={() => abandonAndUnlock(onAbandonRefetch)}
        />
        {state.rejection === "StaleSandboxPolicyInputs" ? (
          <p role="status">{t("governance.forms.sandboxStaleNotice")}</p>
        ) : null}
        <div className="arbor-command-actions">
          <Button
            type="submit"
            disabled={
              isLocked ||
              candidate === undefined ||
              (candidate.kind === "TrustedLocalUnconfinedV1" &&
                !trustedLocalConfirmed) ||
              (requiresRestrictedDestinations && destinations.length === 0)
            }
          >
            {t("governance.forms.sandboxSubmit")}
          </Button>
        </div>
      </form>
    </Card>
  );
}
