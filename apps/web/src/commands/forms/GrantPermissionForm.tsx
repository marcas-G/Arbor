/**
 * W-08 — GrantPermission form (RHF + Zod). Frozen payload
 * CAPA v2 payload binds an explicit subject, capability, target and expiry;
 * `permissionGrantId`
 * caller-preallocated (`pgr_<uuid-v7>`) and held across retry-locked retries;
 * **issuer = the current authenticated principal, UI read-only**
 * (W-00 proof ④ — no delegated issuance in Web v1).
 */
import { type FormEvent, useEffect, useMemo, useRef, useState } from "react";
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
import {
  type DurationPreset,
  durationPresetOptions,
  resolveDurationExpiryIso,
} from "./durationPreset.js";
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
  onAbandonRefetch,
}: {
  readonly actor: string;
  readonly projectId: string;
  readonly token?: string | undefined;
  readonly onSubmitted: (receipt: CommandReceiptView) => void;
  readonly onAbandonRefetch?: (() => void) | undefined;
}) {
  const { t } = useI18n();
  const schema = useMemo(() => makeGrantPermissionSchema(t), [t]);
  const grantIdRef = useRef<string | null>(null);
  const { state, isLocked, submit, retryPending, abandonAndUnlock } =
    useCommandSubmission({
      actor,
      token,
      onSubmitted: (receipt) => {
        grantIdRef.current = null;
        onSubmitted(receipt);
      },
      onAbandonRefetch,
      onReleasePending: () => {
        grantIdRef.current = null;
      },
    });
  const { handleSubmit, setValue, watch, formState, clearErrors } =
    useForm<GrantValues>({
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
  const [durationPreset, setDurationPreset] = useState<DurationPreset>("8h");
  const [customExpiry, setCustomExpiry] = useState("");
  const [customExpiryError, setCustomExpiryError] = useState<string | null>(
    null,
  );
  const target = watch("target");
  const subjectKind = watch("subjectKind");
  const subjectRef = watch("subjectRef");
  useEffect(() => {
    if (
      !isLocked &&
      subjectKind === "HumanPrincipal" &&
      !formState.dirtyFields.subjectRef
    ) {
      setValue("subjectRef", actor);
    }
  }, [
    actor,
    formState.dirtyFields.subjectRef,
    isLocked,
    setValue,
    subjectKind,
  ]);
  const effectiveCapability =
    selection === CUSTOM ? customCapability.trim() : selection;
  const subjectLabel =
    subjectKind === "HumanPrincipal"
      ? t("governance.forms.grantUserId")
      : subjectKind === "WorkspaceAgent"
        ? t("governance.forms.grantWorkspaceId")
        : t("governance.forms.grantExecutionId");

  const doSubmit = (event?: FormEvent): void => {
    event?.preventDefault();
    setCustomExpiryError(null);
    setValue("capability", effectiveCapability);
    const expiry = resolveDurationExpiryIso(durationPreset, customExpiry, t);
    if (expiry.ok) {
      setValue("expiresAt", expiry.iso);
    } else {
      setValue("expiresAt", "");
      setCustomExpiryError(expiry.error);
    }
    void handleSubmit((values) => {
      if (!expiry.ok) return;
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
          disabled={isLocked}
          value={subjectKind}
          onChange={(next) => {
            const nextKind = next as GrantValues["subjectKind"];
            setValue("subjectKind", nextKind);
            setValue("subjectRef", nextKind === "HumanPrincipal" ? actor : "");
            clearErrors("subjectRef");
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
          disabled={isLocked}
          placeholder={t("governance.forms.grantEnterSubject", {
            subject: subjectLabel,
          })}
          error={formState.errors.subjectRef?.message}
          value={subjectRef}
          onChange={(next) => {
            setValue("subjectRef", next);
            clearErrors("subjectRef");
          }}
        />
        <Field
          control="select"
          label={t("governance.forms.grantOperations")}
          disabled={isLocked}
          value={selection}
          onChange={(next) => {
            setSelection(next);
            clearErrors("capability");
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
            disabled={isLocked}
            placeholder={t("governance.forms.grantOperationPlaceholder")}
            error={formState.errors.capability?.message}
            value={customCapability}
            onChange={(next) => {
              setCustomCapability(next);
              clearErrors("capability");
            }}
          />
        ) : null}
        <Field
          control="input"
          label={t("governance.forms.grantScope")}
          disabled={isLocked}
          placeholder={t("governance.forms.grantScopePlaceholder")}
          error={formState.errors.target?.message}
          value={target}
          onChange={(next) => {
            setValue("target", next);
            clearErrors("target");
          }}
        />
        <Field
          control="select"
          label={t("governance.forms.grantExpires")}
          disabled={isLocked}
          value={durationPreset}
          error={
            durationPreset === "custom"
              ? undefined
              : formState.errors.expiresAt?.message
          }
          onChange={(next) => {
            setDurationPreset(next as DurationPreset);
            setCustomExpiryError(null);
            clearErrors("expiresAt");
          }}
          options={durationPresetOptions(t)}
        />
        {durationPreset === "custom" ? (
          <Field
            control="input"
            type="datetime-local"
            label={t("governance.forms.customExpiryLabel")}
            disabled={isLocked}
            value={customExpiry}
            error={customExpiryError ?? formState.errors.expiresAt?.message}
            onChange={(next) => {
              setCustomExpiry(next);
              setCustomExpiryError(null);
              clearErrors("expiresAt");
            }}
          />
        ) : null}
        <FormFeedback
          state={state}
          onRetry={() => void retryPending()}
          onAbandon={() => abandonAndUnlock(onAbandonRefetch)}
        />
        <Button variant="primary" type="submit" disabled={isLocked}>
          {t("governance.forms.grantSubmit")}
        </Button>
      </form>
    </Card>
  );
}
