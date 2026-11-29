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
    <div
      className={cn(
        "arbor-session-login",
        "w-full max-w-[440px] max-[56rem]:m-[0_auto]",
      )}
    >
      <Card title={t("shell.session.loginTitle")}>
        <form
          className={cn("arbor-command-form", "flex flex-col gap-ui-3")}
          onSubmit={connect}
        >
          <p>{t("shell.session.loginIntro")}</p>
          <Field
            control="input"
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
          <details>
            <summary>{t("shell.session.loginDetailsSummary")}</summary>
            <p>{t("shell.session.loginDetailsHelp")}</p>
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
  );
}
