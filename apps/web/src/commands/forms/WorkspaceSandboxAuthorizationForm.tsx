import type { WorkspaceDetailRes } from "@arbor/api-contracts";
import { useState } from "react";
import { Button } from "../../components/Button.js";
import { Card } from "../../components/Card.js";
import { Field } from "../../components/Field.js";
import { Icon } from "../../components/Icon.js";
import { useI18n } from "../../i18n/I18nProvider.js";
import type { CommandReceiptView } from "../submitCommand.js";
import { useCommandSubmission } from "../useCommandSubmission.js";
import { FormFeedback } from "./FormFeedback.js";

type Candidate = NonNullable<
  WorkspaceDetailRes["sandboxPolicyCandidateRead"]
>["candidates"][number];
const canonicalDestinations = (text: string): string[] | undefined => {
  try {
    const values = text
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line) => {
        const url = new URL(line);
        if (
          url.protocol !== "https:" ||
          url.username ||
          url.password ||
          url.pathname !== "/" ||
          url.search ||
          url.hash
        )
          throw new Error("HTTPS origin required");
        return url.origin;
      });
    return values.length > 0 && values.length <= 64
      ? [...new Set(values)].sort()
      : undefined;
  } catch {
    return undefined;
  }
};

type AuthorizationRead = NonNullable<
  WorkspaceDetailRes["workspaceSandboxAuthorization"]
>;

export function WorkspaceSandboxAuthorizationForm({
  projectId,
  workspaceId,
  actor,
  token,
  authorization,
  candidateRead,
  onSubmitted,
  onAbandonRefetch,
}: {
  readonly projectId: string;
  readonly workspaceId: string;
  readonly actor: string;
  readonly token?: string | undefined;
  readonly authorization: AuthorizationRead;
  readonly candidateRead?: WorkspaceDetailRes["sandboxPolicyCandidateRead"];
  readonly onSubmitted: (receipt: CommandReceiptView) => void;
  readonly onAbandonRefetch?: (() => void) | undefined;
}) {
  const { t } = useI18n();
  const { state, isLocked, submit, retryPending, abandonAndUnlock } =
    useCommandSubmission({ actor, token, onSubmitted, onAbandonRefetch });
  const [candidateId, setCandidateId] = useState("");
  const [duration, setDuration] = useState("persistent");
  const [destinationsText, setDestinationsText] = useState("");
  const [candidateError, setCandidateError] = useState<string | null>(null);
  const [destinationsError, setDestinationsError] = useState<string | null>(
    null,
  );
  const candidates =
    candidateRead?.candidates.filter(
      (candidate): candidate is Extract<Candidate, { kind: "OsEnforced" }> =>
        candidate.kind === "OsEnforced",
    ) ?? [];
  const candidate = candidates.find((item) => item.candidateId === candidateId);
  if (authorization.current === null) {
    return (
      <Card title={t("governance.forms.authUninitializedTitle")}>
        <p role="status">{t("governance.forms.authUninitializedDesc")}</p>
      </Card>
    );
  }
  const send = (action: "authorize" | "revoke") => {
    setCandidateError(null);
    setDestinationsError(null);
    if (action === "revoke") {
      void submit("RevokeWorkspaceSandboxAuthorization", projectId, {
        workspaceId,
        expectedAuthorizationRevision:
          authorization.expectedAuthorizationRevision,
      });
      return;
    }
    if (candidate === undefined) {
      setCandidateError(t("governance.forms.authErrSelect"));
      return;
    }
    const destinations =
      candidate.networkMode === "Restricted"
        ? canonicalDestinations(destinationsText)
        : [];
    if (destinations === undefined) {
      setDestinationsError(t("governance.forms.authErrHttps"));
      return;
    }
    const networkPolicy = {
      version: 1,
      mode: candidate.networkMode,
      destinations,
    };
    void submit("AuthorizeWorkspaceSandbox", projectId, {
      workspaceId,
      expectedAuthorizationRevision:
        authorization.expectedAuthorizationRevision,
      expectedResourceBoundaryRevision: authorization.resourceBoundaryRevision,
      expectedWorkspacePolicyRevision: authorization.workspacePolicyRevision,
      profile: candidate.profile,
      providerId: candidate.providerId,
      networkPolicy,
      expiresAt:
        duration === "persistent"
          ? null
          : new Date(Date.now() + Number(duration) * 3_600_000).toISOString(),
      source: { kind: "Human" },
    });
  };
  return (
    <Card title={t("governance.forms.authCardTitle")}>
      <form
        className="flex flex-col gap-ui-3"
        onSubmit={(event) => {
          event.preventDefault();
          send("authorize");
        }}
      >
        <p>{t("governance.forms.authScopeDesc")}</p>
        {authorization.current?.state === "Granted" ? (
          <p>{t("governance.forms.authGrantedNote")}</p>
        ) : authorization.current?.state === "Revoked" ? (
          <p role="status">{t("governance.forms.authRevokedNote")}</p>
        ) : (
          <p>{t("governance.forms.authNoneNote")}</p>
        )}
        {candidates.length === 0 ? (
          <p role="status">{t("governance.forms.authNoCandidates")}</p>
        ) : null}
        <Field
          control="select"
          label={t("governance.forms.authEnvLabel")}
          value={candidateId}
          error={candidateError ?? undefined}
          onChange={(next) => {
            setCandidateId(next);
            setCandidateError(null);
            setDestinationsError(null);
          }}
          disabled={isLocked}
          options={[
            { value: "", label: t("governance.forms.authEnvPlaceholder") },
            ...candidates.map((item) => ({
              value: item.candidateId,
              label: `${item.profile === "WorkspaceWrite" ? t("governance.forms.authProfileWrite") : t("governance.forms.authProfileReadOnly")} · ${item.networkMode === "Enabled" ? t("governance.forms.authNetEnabled") : item.networkMode === "Restricted" ? t("governance.forms.authNetRestricted") : t("governance.forms.authNetDisabled")}`,
            })),
          ]}
        />
        {candidate?.networkMode === "Restricted" ? (
          <Field
            control="textarea"
            label={t("governance.forms.authDestinationsLabel")}
            value={destinationsText}
            error={destinationsError ?? undefined}
            onChange={(next) => {
              setDestinationsText(next);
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
                send("authorize");
              }
            }}
            disabled={isLocked}
          />
        ) : null}
        <Field
          control="select"
          label={t("governance.forms.authDurationLabel")}
          value={duration}
          onChange={setDuration}
          disabled={isLocked}
          options={[
            {
              value: "persistent",
              label: t("governance.common.durationForever"),
            },
            { value: "1", label: t("governance.common.duration1h") },
            { value: "8", label: t("governance.common.duration8h") },
            { value: "24", label: t("governance.common.duration24h") },
          ]}
        />
        <Button type="submit" disabled={isLocked || candidate === undefined}>
          <Icon name="shield-check" size={15} />
          {t("governance.forms.authSubmit")}
        </Button>
        {authorization.current?.state === "Granted" ? (
          <Button
            type="button"
            variant="quiet"
            disabled={isLocked}
            onClick={() => send("revoke")}
          >
            <Icon name="close" size={15} />
            {t("governance.forms.authRevoke")}
          </Button>
        ) : null}
        <FormFeedback
          state={state}
          onRetry={() => void retryPending()}
          onAbandon={() => abandonAndUnlock(onAbandonRefetch)}
        />
      </form>
    </Card>
  );
}
