/**
 * W-08 — StopExecution 2-step centered confirmation Dialog.
 * Frozen payload {executionId, reason}; external Human/Parent stop REQUEST —
 * the server Authority Resolver remains the sole enforcement (P13 `02` U-3).
 */
import { type FormEvent, useEffect, useMemo, useState } from "react";
import { type Resolver, useForm } from "react-hook-form";
import { Button } from "../../components/Button.js";
import { Icon } from "../../components/Icon.js";
import {
  Dialog,
  DialogContent,
  DialogOverlay,
  DialogPortal,
  DialogTitle,
} from "../../components/ui/dialog.js";
import { useI18n } from "../../i18n/I18nProvider.js";
import { cn } from "../../lib/utils.js";
import { makeStopExecutionSchema, zodResolver } from "../schemas.js";
import type { CommandReceiptView } from "../submitCommand.js";
import { useCommandSubmission } from "../useCommandSubmission.js";
import { FormFeedback } from "./FormFeedback.js";

type StopValues = { executionId: string; confirmed: true };

export function StopExecutionForm({
  actor,
  projectId,
  executionId,
  workspaceName,
  token,
  triggerVariant = "danger",
  triggerLabel,
  disabled = false,
  onSubmitted,
  onAbandonRefetch,
}: {
  readonly actor: string;
  readonly projectId: string;
  readonly executionId: string;
  readonly workspaceName?: string | undefined;
  readonly token?: string | undefined;
  readonly triggerVariant?: "danger" | "quiet" | undefined;
  readonly triggerLabel?: string | undefined;
  readonly disabled?: boolean | undefined;
  readonly onSubmitted: (receipt: CommandReceiptView) => void;
  readonly onAbandonRefetch?: (() => void) | undefined;
}) {
  const { t } = useI18n();
  const schema = useMemo(() => makeStopExecutionSchema(t), [t]);
  const [open, setOpen] = useState(false);
  const { state, isLocked, submit, retryPending, abandonAndUnlock, reset } =
    useCommandSubmission({
      actor,
      token,
      onSubmitted: (receipt) => {
        setOpen(false);
        onSubmitted(receipt);
      },
      onAbandonRefetch,
    });
  const { handleSubmit, setValue } = useForm<StopValues>({
    resolver: zodResolver(schema) as Resolver<StopValues>,
    defaultValues: {
      executionId,
      confirmed: true,
    },
  });

  useEffect(() => {
    if (isLocked) return;
    setValue("executionId", executionId);
  }, [executionId, isLocked, setValue]);

  const closeDialog = (): void => {
    if (isLocked) return;
    setOpen(false);
    reset();
  };

  const doSubmit = (event?: FormEvent): void => {
    event?.preventDefault();
    void handleSubmit((values) =>
      submit("StopExecution", projectId, {
        executionId: values.executionId,
        reason: "human-emergency-stop",
      }),
    )();
  };

  return (
    <>
      <Button
        variant={triggerVariant}
        disabled={disabled}
        onClick={() => setOpen(true)}
      >
        <Icon name="attention" size={15} />
        {triggerLabel ?? t("governance.forms.stopTitle")}
      </Button>
      <Dialog
        open={open}
        onOpenChange={(nextOpen) => {
          if (!nextOpen) {
            closeDialog();
          }
        }}
      >
        <DialogPortal>
          <DialogOverlay className="fixed inset-0 z-[1000] bg-foreground/30" />
          <DialogContent
            aria-describedby={undefined}
            className="fixed top-1/2 left-1/2 z-[1001] flex w-[min(28rem,calc(100vw-2rem))] -translate-1/2 flex-col gap-ui-3 rounded-lg border border-solid border-border bg-popover p-5 text-popover-foreground shadow-float"
          >
            <DialogTitle className="m-0 font-sans text-title font-semibold text-foreground">
              {t("governance.forms.stopDialogTitle")}
            </DialogTitle>
            <form
              className={cn("arbor-command-form", "flex flex-col gap-ui-3")}
              onSubmit={doSubmit}
            >
              <p className="m-0 text-small text-muted-foreground">
                {workspaceName === undefined
                  ? t("governance.forms.stopDescDefault")
                  : t("governance.forms.stopDescWorkspace", { workspaceName })}
              </p>
              <FormFeedback
                state={state}
                onRetry={() => void retryPending()}
                onAbandon={() => abandonAndUnlock(onAbandonRefetch)}
              />
              <div className="flex flex-wrap items-center justify-end gap-ui-2">
                <Button
                  variant="quiet"
                  type="button"
                  disabled={isLocked}
                  onClick={closeDialog}
                >
                  {t("governance.common.cancel")}
                </Button>
                <Button variant="danger" type="submit" disabled={isLocked}>
                  {t("governance.forms.stopConfirmButton")}
                </Button>
              </div>
            </form>
          </DialogContent>
        </DialogPortal>
      </Dialog>
    </>
  );
}
