/**
 * W-02 — the Arbor Web v1 root: top-level I18nProvider + ThemeProvider +
 * ErrorBoundary + ModelSetupGate + project-scoped router shell.
 */

import { ErrorBoundary } from "./ErrorBoundary.js";
import { I18nProvider, useI18n } from "./i18n/I18nProvider.js";
import { useSyncAgentUiLocale } from "./i18n/useSyncAgentUiLocale.js";
import { AppRouter } from "./pages/AppRouter.js";
import { ModelSetupGate } from "./pages/ModelSetupGate.js";
import { AppProviders } from "./providers/AppProviders.js";
import { LoginCard } from "./session/LoginCard.js";
import { SessionProvider, useSession } from "./session/SessionContext.js";
import { UnauthorizedGate } from "./session/UnauthorizedGate.js";
import { ThemeProvider } from "./theme/ThemeProvider.js";

function AuthenticatedShell({ token }: { readonly token: string }) {
  const { locale } = useI18n();
  useSyncAgentUiLocale(locale, token);
  return <AppRouter />;
}

function SessionGate() {
  const session = useSession();
  if (session.token === null) {
    return <LoginCard />;
  }
  if (session.unauthenticatedProblem !== null) {
    return (
      <UnauthorizedGate
        problem={session.unauthenticatedProblem}
        onRelogin={session.clearSession}
      />
    );
  }
  return <AuthenticatedShell token={session.token} />;
}

export function App() {
  return (
    <I18nProvider>
      <ThemeProvider>
        <ErrorBoundary>
          <SessionProvider>
            <ModelSetupGate>
              <AppProviders>
                <SessionGate />
              </AppProviders>
            </ModelSetupGate>
          </SessionProvider>
        </ErrorBoundary>
      </ThemeProvider>
    </I18nProvider>
  );
}
