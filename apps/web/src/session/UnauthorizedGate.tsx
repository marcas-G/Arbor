/**
 * P13-007 global unauthenticated gate (EC-4): a 401 `unauthenticated`
 * problem reported by any transport blocks the whole content area; only the
 * problem presentation plus a re-login affordance remain. Re-login returns
 * to the LoginCard (token input reappears; actor memory is kept).
 */
import type { Problem } from "@arbor/api-contracts";
import { Button } from "../components/Button.js";
import { useI18n } from "../i18n/I18nProvider.js";
import { cn } from "../lib/utils.js";
import { ProblemCard } from "../problems/ProblemCard.js";
import { GateShell } from "../shell/GateShell.js";

export function UnauthorizedGate({
  problem,
  onRelogin,
}: {
  readonly problem: Problem;
  readonly onRelogin: () => void;
}) {
  const { t } = useI18n();
  return (
    <GateShell maxWidthClass="max-w-[35rem]">
      <div
        className={cn(
          "arbor-unauthorized-gate",
          "flex w-full flex-col items-start gap-ui-3",
        )}
      >
        <ProblemCard problem={problem} />
        <Button variant="primary" onClick={onRelogin}>
          {t("shell.session.relogin")}
        </Button>
      </div>
    </GateShell>
  );
}
