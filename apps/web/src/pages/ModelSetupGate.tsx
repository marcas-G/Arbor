import {
  type FormEvent,
  type ReactNode,
  useEffect,
  useId,
  useState,
} from "react";
import { Button } from "../components/ui/button.js";
import { Input } from "../components/ui/input.js";
import { useI18n } from "../i18n/I18nProvider.js";
import type { MessageKey } from "../i18n/types.js";

const messageKeys: Readonly<Record<string, MessageKey>> = {
  "model-setup/authentication-failed":
    "shell.modelSetup.errors.authenticationFailed",
  "model-setup/provider-rejected": "shell.modelSetup.errors.providerRejected",
  "model-setup/connection-failed": "shell.modelSetup.errors.connectionFailed",
  "model-setup/invalid-provider-response":
    "shell.modelSetup.errors.invalidProviderResponse",
  "model-setup/invalid-endpoint": "shell.modelSetup.errors.invalidEndpoint",
  "model-setup/invalid-input": "shell.modelSetup.errors.invalidInput",
};

/** Host-owned first-run configuration precedes all project/work interactions. */
export function ModelSetupGate({ children }: { readonly children: ReactNode }) {
  const { t } = useI18n();
  const [state, setState] = useState<
    "loading" | "setup" | "ready" | "unavailable"
  >("loading");
  const [endpoint, setEndpoint] = useState("https://api.openai.com/v1");
  const [model, setModel] = useState("");
  const [apiKey, setApiKey] = useState("");
  const [busy, setBusy] = useState(false);
  const [restarting, setRestarting] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const formId = useId();

  useEffect(() => {
    if (state !== "loading") return;
    const controller = new AbortController();
    void fetch("/model-setup", { signal: controller.signal, cache: "no-store" })
      .then(async (response) => {
        // Embedded/test compositions predating the host configuration service
        // retain their explicit startup configuration.
        if (response.status === 404) return "ready" as const;
        if (!response.ok) throw new Error("configuration unavailable");
        const body: unknown = await response.json();
        if (
          typeof body !== "object" ||
          body === null ||
          !("configured" in body) ||
          typeof body.configured !== "boolean"
        )
          throw new Error("invalid configuration status");
        return body.configured ? ("ready" as const) : ("setup" as const);
      })
      .then((next) => {
        if (!controller.signal.aborted) setState(next);
      })
      .catch(() => {
        if (!controller.signal.aborted) setState("unavailable");
      });
    return () => controller.abort();
  }, [state]);

  useEffect(() => {
    if (!restarting) return;
    const controller = new AbortController();
    const startedAt = Date.now();
    const timer = setInterval(() => {
      if (Date.now() - startedAt > 45000) {
        clearInterval(timer);
        setProblem(t("shell.modelSetup.restartTimeout"));
        setRestarting(false);
        return;
      }
      void fetch("/model-setup", {
        signal: controller.signal,
        cache: "no-store",
      })
        .then(async (response) => {
          if (!response.ok) return;
          const body = (await response.json()) as { configured?: boolean };
          if (!controller.signal.aborted && body.configured === true)
            window.location.reload();
        })
        .catch(() => {});
    }, 1000);
    return () => {
      clearInterval(timer);
      controller.abort();
    };
  }, [restarting, t]);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setProblem(null);
    try {
      const response = await fetch("/model-setup", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ endpoint, model, apiKey }),
        signal: AbortSignal.timeout(65000),
      });
      const body = (await response.json()) as { ok?: boolean; code?: string };
      if (!response.ok || body.ok !== true) {
        const key = messageKeys[body.code ?? ""];
        setProblem(
          key !== undefined ? t(key) : t("shell.modelSetup.saveFailed"),
        );
        return;
      }
      setApiKey("");
      setRestarting(true);
    } catch {
      setProblem(t("shell.modelSetup.saveUnconfirmed"));
    } finally {
      setBusy(false);
    }
  };

  if (state === "ready") return children;
  return (
    <main className="mx-auto max-w-xl px-6 py-12">
      <h1 className="mb-3 text-heading font-semibold">
        {t("shell.modelSetup.title")}
      </h1>
      {state === "loading" ? (
        <p role="status">{t("shell.modelSetup.loading")}</p>
      ) : state === "unavailable" ? (
        <>
          <p role="alert">{t("shell.modelSetup.unavailable")}</p>
          <Button onClick={() => setState("loading")}>
            {t("shell.modelSetup.reconnect")}
          </Button>
        </>
      ) : (
        <>
          <p className="mb-6 text-muted-foreground">
            {t("shell.modelSetup.intro")}
          </p>
          <form
            onSubmit={(event) => {
              void submit(event);
            }}
            className="flex flex-col gap-4"
          >
            <label
              htmlFor={`${formId}-endpoint`}
              className="flex flex-col gap-1"
            >
              {t("shell.modelSetup.endpointLabel")}
              <Input
                id={`${formId}-endpoint`}
                type="url"
                value={endpoint}
                onChange={(event) => setEndpoint(event.target.value)}
                placeholder={t("shell.modelSetup.endpointPlaceholder")}
                required
                disabled={busy || restarting}
              />
            </label>
            <label htmlFor={`${formId}-model`} className="flex flex-col gap-1">
              {t("shell.modelSetup.modelLabel")}
              <Input
                id={`${formId}-model`}
                value={model}
                onChange={(event) => setModel(event.target.value)}
                placeholder={t("shell.modelSetup.modelPlaceholder")}
                required
                disabled={busy || restarting}
              />
            </label>
            <label htmlFor={`${formId}-key`} className="flex flex-col gap-1">
              {t("shell.modelSetup.apiKeyLabel")}
              <Input
                id={`${formId}-key`}
                type="password"
                autoComplete="off"
                value={apiKey}
                onChange={(event) => setApiKey(event.target.value)}
                required
                disabled={busy || restarting}
              />
            </label>
            <p className="text-small text-muted-foreground">
              {t("shell.modelSetup.hint")}
            </p>
            {problem !== null && <p role="alert">{problem}</p>}
            {restarting ? (
              <p role="status">{t("shell.modelSetup.restarting")}</p>
            ) : (
              <Button type="submit" variant="primary" loading={busy}>
                {t("shell.modelSetup.submit")}
              </Button>
            )}
          </form>
        </>
      )}
    </main>
  );
}
