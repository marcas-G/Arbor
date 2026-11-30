import { useRef, useState } from "react";
import { Button } from "../../components/Button.js";
import { Card } from "../../components/Card.js";
import { Field } from "../../components/Field.js";
import { Icon } from "../../components/Icon.js";
import { useI18n } from "../../i18n/I18nProvider.js";
import type { CommandReceiptView } from "../submitCommand.js";
import { useCommandSubmission } from "../useCommandSubmission.js";
import { uuidv7 } from "../uuid7.js";
import { FormFeedback } from "./FormFeedback.js";

type PermissionProps = {
  readonly actor: string;
  readonly projectId: string;
  readonly workspaceId: string;
  readonly objective: string;
  readonly token?: string | undefined;
  readonly onSubmitted: (receipt: CommandReceiptView) => void;
  readonly onAbandonRefetch?: (() => void) | undefined;
};

export function WorkspaceFilePermissionForm(props: PermissionProps) {
  return <WorkspaceToolPermissionForm {...props} capability="fs:write" />;
}

export function WorkspaceCommandPermissionForm(props: PermissionProps) {
  return <WorkspaceToolPermissionForm {...props} capability="shell:exec" />;
}

/** A contextual projection of CAPA v2, with no editable subject or target. */
function WorkspaceToolPermissionForm({
  actor,
  projectId,
  workspaceId,
  objective,
  token,
  onSubmitted,
  onAbandonRefetch,
  capability,
}: PermissionProps & {
  readonly capability: "fs:write" | "shell:exec";
}) {
  const { t } = useI18n();
  const commands = capability === "shell:exec";
  const [hours, setHours] = useState("persistent");
  const grantId = useRef<string | null>(null);
  const { state, isLocked, submit, retryPending, abandonAndUnlock } =
    useCommandSubmission({
      actor,
      token,
      onSubmitted: (receipt) => {
        grantId.current = null;
        onSubmitted(receipt);
      },
      onAbandonRefetch,
      onReleasePending: () => {
        grantId.current = null;
      },
    });
  const doSubmit = (): void => {
    const duration = Number(hours);
    if (hours !== "persistent" && ![1, 8, 24].includes(duration)) return;
    const permissionGrantId = grantId.current ?? `pgr_${uuidv7()}`;
    grantId.current = permissionGrantId;
    void submit("GrantPermission", projectId, {
      permissionGrantId,
      issuer: actor,
      subject: { _tag: "WorkspaceAgent", workspaceId },
      capability,
      target: workspaceId,
      expiresAt:
        hours === "persistent"
          ? null
          : new Date(Date.now() + duration * 60 * 60 * 1000).toISOString(),
    });
  };
  return (
    <Card
      title={
        commands
          ? t("governance.forms.filePermCommandTitle")
          : t("governance.forms.filePermWriteTitle")
      }
    >
      <form
        className="flex flex-col gap-ui-3"
        onSubmit={(event) => {
          event.preventDefault();
          doSubmit();
        }}
      >
        <p>{objective}</p>
        <p>
          {commands
            ? t("governance.forms.filePermCommandDesc")
            : t("governance.forms.filePermWriteDesc")}
        </p>
        <p>{t("governance.forms.filePermPersistNote")}</p>
        <Field
          control="select"
          label={
            commands
              ? t("governance.forms.filePermCommandDuration")
              : t("governance.forms.filePermWriteDuration")
          }
          disabled={isLocked}
          value={hours}
          onChange={setHours}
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
        <FormFeedback
          state={state}
          onRetry={() => void retryPending()}
          onAbandon={() => abandonAndUnlock(onAbandonRefetch)}
        />
        {state.phase === "committed" ? (
          <p role="status">
            {commands
              ? t("governance.forms.filePermCommandGranted")
              : t("governance.forms.filePermWriteGranted")}
            {t("governance.forms.filePermPostGrantHint")}
          </p>
        ) : null}
        <Button variant="primary" type="submit" disabled={isLocked}>
          <Icon name="shield-check" size={15} />
          {commands
            ? t("governance.forms.filePermCommandSubmit")
            : t("governance.forms.filePermWriteSubmit")}
        </Button>
      </form>
    </Card>
  );
}
