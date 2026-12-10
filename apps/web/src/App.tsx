import { lazy, Suspense, useCallback, useEffect, useState } from "react";
import AuthRouter from "./features/auth/AuthRouter";

const WorkspaceApp = lazy(() => import("./WorkspaceApp"));
const StyleGuide = lazy(() => import("./StyleGuide"));

type SessionState = "checking" | "signed-out" | "signed-in";

function LoadingShell() {
  return <main className="auth-loading" aria-label="Loading sign-in"><span className="auth-spinner" /></main>;
}

export default function App() {
  const [session, setSession] = useState<SessionState>("checking");
  const [sessionExpired, setSessionExpired] = useState(false);
  const [sessionError, setSessionError] = useState(false);

  const signOut = useCallback((expired = false) => {
    sessionStorage.removeItem("swift-ledger-had-session");
    setSessionExpired(expired);
    setSession("signed-out");
  }, []);

  const authenticated = useCallback(() => {
    sessionStorage.setItem("swift-ledger-had-session", "true");
    setSessionExpired(false);
    setSessionError(false);
    setSession("signed-in");
  }, []);

  useEffect(() => {
    let active = true;
    fetch("/api/auth/me", { credentials: "include", cache: "no-store" })
      .then((response) => {
        if (!active) return;
        if (response.ok) {
          sessionStorage.setItem("swift-ledger-had-session", "true");
          setSession("signed-in");
        } else if (response.status === 401) {
          setSessionExpired(sessionStorage.getItem("swift-ledger-had-session") === "true");
          sessionStorage.removeItem("swift-ledger-had-session");
          setSession("signed-out");
        } else {
          setSessionError(true);
          setSession("signed-out");
        }
      })
      .catch(() => {
        if (!active) return;
        setSessionError(true);
        setSession("signed-out");
      });
    return () => { active = false; };
  }, []);

  if (location.pathname === "/styleguide" || location.hash === "#styleguide") {
    return <Suspense fallback={<LoadingShell />}><StyleGuide /></Suspense>;
  }
  if (session === "checking") return <LoadingShell />;
  if (session === "signed-in") {
    return <Suspense fallback={<LoadingShell />}><WorkspaceApp onSignOut={signOut} /></Suspense>;
  }
  return (
    <AuthRouter
      onAuthenticated={authenticated}
      sessionExpired={sessionExpired}
      initialNetworkError={sessionError}
      onRetry={() => { setSessionError(false); setSession("checking"); }}
    />
  );
}
