/**
 * P13-007 login card: token + actor are explicit user inputs (frozen `01` §4
 * — memory-only session; there is no principal lookup endpoint). Connecting
 * performs NO server validation: authentication feedback arrives later as a
 * 401 `unauthenticated` problem from real requests (EC-4). The remembered
 * actor survives a disconnect (optional memory per contract) and pre-fills
 * this card.
 */
import type { FormEvent } from "react";
import { useState } from "react";
import { Button } from "../components/Button.js";
import { Card } from "../components/Card.js";
import { Field } from "../components/Field.js";
import { useI18n } from "../i18n/I18nProvider.js";
import { cn } from "../lib/utils.js";
import { GateShell } from "../shell/GateShell.js";
import { useSession } from "./SessionContext.js";

export function LoginCard() {
  const { t } = useI18n();
  const { actor: rememberedActor, setSession } = useSession();
  const [token, setToken] = useState("");
  const [actor, setActor] = useState(rememberedActor ?? "");
  const connect = (event: FormEvent): void => {
    event.preventDefault();
    const trimmedToken = token.trim();
    const trimmedActor = actor.trim();
    if (trimmedToken === "" || trimmedActor === "") {
      return;
    }
    setSession(trimmedToken, trimmedActor);
  };
  return (
    <GateShell maxWidthClass="max-w-[28rem]">
      <div className={cn("arbor-session-login", "w-full")}>
        <Card title={t("shell.session.loginTitle")}>
          <form
            className={cn("arbor-command-form", "flex flex-col gap-ui-3")}
            onSubmit={connect}
          >
            <p className="m-0 text-small text-muted-foreground">
              {t("shell.session.loginIntro")}
            </p>
            <Field
              control="input"
              type="password"
              label={t("shell.session.tokenLabel")}
              placeholder={t("shell.session.tokenPlaceholder")}
              value={token}
              onChange={setToken}
            />
            <Field
              control="input"
              label={t("shell.session.actorLabel")}
              placeholder={t("shell.session.actorPlaceholder")}
              value={actor}
              onChange={setActor}
            />
            <details className="text-small text-muted-foreground [&_summary]:cursor-pointer">
              <summary>{t("shell.session.loginDetailsSummary")}</summary>
              <p className="mt-ui-1 mb-0">
                {t("shell.session.loginDetailsHelp")}
              </p>
            </details>
            <Button
              variant="primary"
              type="submit"
              disabled={token.trim() === "" || actor.trim() === ""}
            >
              {t("shell.session.connect")}
            </Button>
          </form>
        </Card>
      </div>
    </GateShell>
  );
}
