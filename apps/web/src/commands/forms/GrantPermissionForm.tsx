/**
 * W-08 — GrantPermission form (RHF + Zod). Frozen payload
 * CAPA v2 payload binds an explicit subject, capability, target and expiry;
 * `permissionGrantId`
 * caller-preallocated (`pgr_<uuid-v7>`) and held across retries;
 * **issuer = the current authenticated principal, UI read-only**
 * (W-00 proof ④ — no delegated issuance in Web v1).
 */
import { type FormEvent, useMemo, useRef, useState } from "react";
import { type Resolver, useForm } from "react-hook-form";
import { Button } from "../../components/Button.js";
import { Card } from "../../components/Card.js";
import { Field } from "../../components/Field.js";
import { COMMAND_CAPABILITY_MAP } from "../../i18n/enumMaps.js";
import { formatMessage, useI18n } from "../../i18n/I18nProvider.js";
import { zhCNMessages } from "../../i18n/locales/zh-CN/index.js";
import type { MessageKey, TranslateFn } from "../../i18n/types.js";
import { cn } from "../../lib/utils.js";
import { HUMAN_ACTIONABLE_COMMANDS } from "../catalog.js";
import { makeGrantPermissionSchema, zodResolver } from "../schemas.js";
import type { CommandReceiptView } from "../submitCommand.js";
import { useCommandSubmission } from "../useCommandSubmission.js";
import { uuidv7 } from "../uuid7.js";
import { FormFeedback } from "./FormFeedback.js";

const CUSTOM = "__custom__";

const CAPABILITY_LABELS_BY_KEY = COMMAND_CAPABILITY_MAP as Readonly<
  Record<string, MessageKey>
>;

export const capabilityLabel = (
  capability: string,
  translate?: TranslateFn,
): string => {
  const key = Object.hasOwn(CAPABILITY_LABELS_BY_KEY, capability)
    ? CAPABILITY_LABELS_BY_KEY[capability]
    : undefined;
  if (key === undefined) {
    return capability;
  }
  const t: TranslateFn =
    translate ??
    ((msgKey, params) => formatMessage(zhCNMessages, msgKey, params));
  return t(key);
};

type GrantValues = {
  subjectKind: "HumanPrincipal" | "WorkspaceAgent" | "Execution";
  subjectRef: string;
  capability: string;
  target: string;
  expiresAt: string;
};

export function GrantPermissionForm({
  actor,
  projectId,
  token,
  onSubmitted,
}: {
  readonly actor: string;
  readonly projectId: string;
  readonly token?: string | undefined;
  readonly onSubmitted: (receipt: CommandReceiptView) => void;
}) {
  const { t } = useI18n();
  const schema = useMemo(() => makeGrantPermissionSchema(t), [t]);
  const grantIdRef = useRef<string | null>(null);
  const handleSubmitted = (receipt: CommandReceiptView): void => {
    grantIdRef.current = null;
    onSubmitted(receipt);
  };
  const { state, submit } = useCommandSubmission({
    actor,
    token,
    onSubmitted: handleSubmitted,
  });
  const { handleSubmit, setValue, watch, formState } = useForm<GrantValues>({
    resolver: zodResolver(schema) as Resolver<GrantValues>,
    defaultValues: {
      subjectKind: "HumanPrincipal",
      subjectRef: actor,
      capability: HUMAN_ACTIONABLE_COMMANDS[0],
      target: "",
      expiresAt: "",
    },
  });
  const [selection, setSelection] = useState<string>(
    HUMAN_ACTIONABLE_COMMANDS[0],
  );
  const [customCapability, setCustomCapability] = useState("");
  const target = watch("target");
  const subjectKind = watch("subjectKind");
  const subjectRef = watch("subjectRef");
  const expiresAt = watch("expiresAt");
  const effectiveCapability =
    selection === CUSTOM ? customCapability.trim() : selection;
  const submissionLocked =
    state.phase === "submitting" || state.phase === "transport-failed";
  const subjectLabel =
    subjectKind === "HumanPrincipal"
      ? t("governance.forms.grantUserId")
      : subjectKind === "WorkspaceAgent"
        ? t("governance.forms.grantWorkspaceId")
        : t("governance.forms.grantExecutionId");
  const doSubmit = (event?: FormEvent): void => {
    event?.preventDefault();
    if (effectiveCapability.length === 0) {
      setValue("capability", "");
      return;
    }
    setValue("capability", effectiveCapability);
    void handleSubmit((values) => {
      const permissionGrantId = grantIdRef.current ?? `pgr_${uuidv7()}`;
      grantIdRef.current = permissionGrantId;
      void submit("GrantPermission", projectId, {
        permissionGrantId,
        issuer: actor,
        subject:
          values.subjectKind === "HumanPrincipal"
            ? { _tag: "HumanPrincipal", principal: values.subjectRef.trim() }
            : values.subjectKind === "WorkspaceAgent"
              ? {
                  _tag: "WorkspaceAgent",
                  workspaceId: values.subjectRef.trim(),
                }
              : {
                  _tag: "Execution",
                  executionId: values.subjectRef.trim(),
                },
        capability: values.capability,
        target: values.target,
        expiresAt: values.expiresAt,
      });
    })();
  };
  return (
    <Card title={t("governance.forms.grantTitle")}>
      <form
        className={cn("arbor-command-form", "flex flex-col gap-ui-3")}
        onSubmit={doSubmit}
      >
        <Field
          control="select"
          label={t("governance.forms.grantWho")}
          disabled={submissionLocked}
          value={subjectKind}
          onChange={(next) => {
            setValue("subjectKind", next as GrantValues["subjectKind"]);
          }}
          options={[
            { value: "HumanPrincipal", label: t("governance.forms.grantUser") },
            {
              value: "WorkspaceAgent",
              label: t("governance.forms.grantWorkspaceAgent"),
            },
            {
              value: "Execution",
              label: t("governance.forms.grantExecution"),
            },
          ]}
        />
        <Field
          control="input"
          label={subjectLabel}
          disabled={submissionLocked}
          placeholder={t("governance.forms.grantEnterSubject", {
            subject: subjectLabel,
          })}
          value={subjectRef}
          onChange={(next) => setValue("subjectRef", next)}
        />
        <Field
          control="select"
          label={t("governance.forms.grantOperations")}
          disabled={submissionLocked}
          value={selection}
          onChange={(next) => {
            setSelection(next);
          }}
          options={[
            ...HUMAN_ACTIONABLE_COMMANDS.map((value) => ({
              value,
              label: capabilityLabel(value, t),
            })),
            {
              value: CUSTOM,
              label: t("governance.forms.grantOtherOperation"),
            },
          ]}
        />
        {selection === CUSTOM ? (
          <Field
            control="input"
            label={t("governance.forms.grantOperationName")}
            disabled={submissionLocked}
            placeholder={t("governance.forms.grantOperationPlaceholder")}
            value={customCapability}
            onChange={(next) => {
              setCustomCapability(next);
            }}
          />
        ) : null}
        <Field
          control="input"
          label={t("governance.forms.grantScope")}
          disabled={submissionLocked}
          placeholder={t("governance.forms.grantScopePlaceholder")}
          value={target}
          onChange={(next) => {
            setValue("target", next);
          }}
        />
        {formState.errors.target ? (
          <p
            className={cn(
              "arbor-command-error",
              "m-0 text-small text-destructive",
            )}
          >
            {formState.errors.target.message}
          </p>
        ) : null}
        <Field
          control="input"
          label={t("governance.forms.grantExpires")}
          disabled={submissionLocked}
          placeholder={t("governance.forms.grantExpiresPlaceholder")}
          value={expiresAt}
          onChange={(next) => {
            setValue("expiresAt", next);
          }}
        />
        {formState.errors.expiresAt ? (
          <p
            className={cn(
              "arbor-command-error",
              "m-0 text-small text-destructive",
            )}
          >
            {formState.errors.expiresAt.message}
          </p>
        ) : null}
        <FormFeedback state={state} onRetry={() => doSubmit()} />
        <Button
          variant="primary"
          type="submit"
          disabled={
            state.phase === "submitting" || effectiveCapability.length === 0
          }
        >
          {t("governance.forms.grantSubmit")}
        </Button>
      </form>
    </Card>
  );
}
