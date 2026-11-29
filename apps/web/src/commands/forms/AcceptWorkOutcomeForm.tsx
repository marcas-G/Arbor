/**
 * W-08 — AcceptWorkOutcome form (RHF + Zod). Frozen payload
 * {acceptanceId, workId, targetWorkRevision, verificationId};
 * `acceptanceId` caller-preallocated (`acc_<uuid-v7>`) and held across
 * retry-locked transport retries like the commandId, cleared on settlement or
 * explicit abandon.
 */
import type { FormEvent } from "react";
import { useEffect, useMemo, useRef } from "react";
import { type Resolver, useForm } from "react-hook-form";
import { Button } from "../../components/Button.js";
import { Card } from "../../components/Card.js";
import { useI18n } from "../../i18n/I18nProvider.js";
import { cn } from "../../lib/utils.js";
import { makeAcceptWorkOutcomeSchema, zodResolver } from "../schemas.js";
import type { CommandReceiptView } from "../submitCommand.js";
import { useCommandSubmission } from "../useCommandSubmission.js";
import { uuidv7 } from "../uuid7.js";
import { FormFeedback } from "./FormFeedback.js";

type AcceptValues = {
  workId: string;
  targetWorkRevision: number;
  verificationId: string;
};

export function AcceptWorkOutcomeForm({
  actor,
  projectId,
  workId,
  targetWorkRevision,
  verificationId,
  token,
  onSubmitted,
  onAbandonRefetch,
}: {
  readonly actor: string;
  readonly projectId: string;
  readonly workId: string;
  readonly targetWorkRevision: number;
  readonly verificationId: string;
  readonly token?: string | undefined;
  readonly onSubmitted: (receipt: CommandReceiptView) => void;
  readonly onAbandonRefetch?: (() => void) | undefined;
}) {
  const { t } = useI18n();
  const schema = useMemo(() => makeAcceptWorkOutcomeSchema(t), [t]);
  const acceptanceIdRef = useRef<string | null>(null);
  const { state, isLocked, submit, retryPending, abandonAndUnlock } =
    useCommandSubmission({
      actor,
      token,
      onSubmitted: (receipt) => {
        acceptanceIdRef.current = null;
        onSubmitted(receipt);
      },
      onAbandonRefetch,
      onReleasePending: () => {
        acceptanceIdRef.current = null;
      },
    });
  const { handleSubmit, setValue } = useForm<AcceptValues>({
    resolver: zodResolver(schema) as Resolver<AcceptValues>,
    defaultValues: { workId, targetWorkRevision, verificationId },
  });
  useEffect(() => {
    if (isLocked) return;
    setValue("workId", workId);
    setValue("targetWorkRevision", targetWorkRevision);
    setValue("verificationId", verificationId);
  }, [isLocked, setValue, targetWorkRevision, verificationId, workId]);

  const doSubmit = (event?: FormEvent): void => {
    event?.preventDefault();
    void handleSubmit((values) => {
      const acceptanceId = acceptanceIdRef.current ?? `acc_${uuidv7()}`;
      acceptanceIdRef.current = acceptanceId;
      void submit("AcceptWorkOutcome", projectId, {
        acceptanceId,
        workId: values.workId,
        targetWorkRevision: values.targetWorkRevision,
        verificationId: values.verificationId,
      });
    })();
  };
  return (
    <Card title={t("governance.forms.acceptTitle")}>
      <form
        className={cn("arbor-command-form", "flex flex-col gap-ui-3")}
        onSubmit={doSubmit}
      >
        <p>{t("governance.forms.acceptConfirm")}</p>
        <FormFeedback
          state={state}
          onRetry={() => void retryPending()}
          onAbandon={() => abandonAndUnlock(onAbandonRefetch)}
        />
        <Button variant="primary" type="submit" disabled={isLocked}>
          {t("governance.forms.acceptSubmit")}
        </Button>
      </form>
    </Card>
  );
}
