/**
 * W-02 — the Arbor Web v1 root: top-level ErrorBoundary + ThemeProvider +
 * ModelSetupGate + project-scoped router shell.
 */

import { ErrorBoundary } from "./ErrorBoundary.js";
import { AppRouter } from "./pages/AppRouter.js";
import { ModelSetupGate } from "./pages/ModelSetupGate.js";
import { AppProviders } from "./providers/AppProviders.js";
import { LoginCard } from "./session/LoginCard.js";
import { useSession } from "./session/SessionContext.js";
import { UnauthorizedGate } from "./session/UnauthorizedGate.js";
import { ThemeProvider } from "./theme/ThemeProvider.js";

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
  return <AppRouter />;
}

export function App() {
  return (
    <ThemeProvider>
      <ErrorBoundary>
        <ModelSetupGate>
          <AppProviders>
            <SessionGate />
          </AppProviders>
        </ModelSetupGate>
      </ErrorBoundary>
    </ThemeProvider>
  );
}
