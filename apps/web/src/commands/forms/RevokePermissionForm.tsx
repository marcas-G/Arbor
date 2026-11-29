/**
 * W-08 — RevokePermission form (RHF + Zod). Frozen payload
 * {permissionGrantId}; grant list comes from a structured source (settings
 * currently shows the empty state pending transport DTO enhancement).
 */
import { type FormEvent, useEffect, useMemo } from "react";
import { type Resolver, useForm } from "react-hook-form";
import { Button } from "../../components/Button.js";
import { Card } from "../../components/Card.js";
import { Empty } from "../../components/Empty.js";
import { Field } from "../../components/Field.js";
import { useI18n } from "../../i18n/I18nProvider.js";
import { cn } from "../../lib/utils.js";
import { makeRevokePermissionSchema, zodResolver } from "../schemas.js";
import type { CommandReceiptView } from "../submitCommand.js";
import { useCommandSubmission } from "../useCommandSubmission.js";
import { FormFeedback } from "./FormFeedback.js";
import { capabilityLabel } from "./GrantPermissionForm.js";

export interface GrantListItem {
  readonly grantId: string;
  readonly principal: string;
  readonly commandType: string;
}

type RevokeValues = { permissionGrantId: string };

export function RevokePermissionForm({
  actor,
  projectId,
  grants,
  token,
  onSubmitted,
  onAbandonRefetch,
}: {
  readonly actor: string;
  readonly projectId: string;
  readonly grants: ReadonlyArray<GrantListItem>;
  readonly token?: string | undefined;
  readonly onSubmitted: (receipt: CommandReceiptView) => void;
  readonly onAbandonRefetch?: (() => void) | undefined;
}) {
  const { t } = useI18n();
  const schema = useMemo(() => makeRevokePermissionSchema(t), [t]);
  const { state, isLocked, submit, retryPending, abandonAndUnlock } =
    useCommandSubmission({
      actor,
      token,
      onSubmitted,
      onAbandonRefetch,
    });
  const { handleSubmit, setValue, watch, formState, clearErrors } =
    useForm<RevokeValues>({
      resolver: zodResolver(schema) as Resolver<RevokeValues>,
      defaultValues: { permissionGrantId: grants[0]?.grantId ?? "" },
    });
  const permissionGrantId = watch("permissionGrantId");
  useEffect(() => {
    if (isLocked) return;
    if (
      grants.length > 0 &&
      !grants.some((grant) => grant.grantId === permissionGrantId)
    ) {
      setValue("permissionGrantId", grants[0]?.grantId ?? "");
    }
  }, [grants, isLocked, permissionGrantId, setValue]);
  if (grants.length === 0) {
    return (
      <Card title={t("governance.forms.revokeTitle")}>
        <Empty>{t("governance.forms.revokeEmpty")}</Empty>
      </Card>
    );
  }
  const doSubmit = (event?: FormEvent): void => {
    event?.preventDefault();
    void handleSubmit((values) =>
      submit("RevokePermission", projectId, {
        permissionGrantId: values.permissionGrantId,
      }),
    )();
  };
  return (
    <Card title={t("governance.forms.revokeTitle")}>
      <form
        className={cn("arbor-command-form", "flex flex-col gap-ui-3")}
        onSubmit={doSubmit}
      >
        <Field
          control="select"
          label={t("governance.forms.revokeSelect")}
          disabled={isLocked}
          error={formState.errors.permissionGrantId?.message}
          value={permissionGrantId}
          onChange={(next) => {
            setValue("permissionGrantId", next);
            clearErrors("permissionGrantId");
          }}
          options={grants.map((grant) => ({
            value: grant.grantId,
            label: `${grant.principal} · ${capabilityLabel(grant.commandType, t)}`,
          }))}
        />
        <FormFeedback
          state={state}
          onRetry={() => void retryPending()}
          onAbandon={() => abandonAndUnlock(onAbandonRefetch)}
        />
        <Button variant="primary" type="submit" disabled={isLocked}>
          {t("governance.forms.revokeSubmit")}
        </Button>
      </form>
    </Card>
  );
}
