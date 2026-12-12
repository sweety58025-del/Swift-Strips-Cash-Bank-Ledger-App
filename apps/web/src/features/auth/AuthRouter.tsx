import { useEffect, useRef, useState } from "react";
import type { FormEvent, ReactNode } from "react";
import {
  AlertCircle, ArrowLeft, ArrowRight, Check, CheckCircle2, Clipboard, Download,
  Eye, EyeOff, KeyRound, LockKeyhole, ShieldCheck,
} from "lucide-react";
import AuthLayout, { type ThemePreference } from "./AuthLayout";

type AuthView = "login" | "totp" | "recovery" | "setup" | "recovery-codes" | "forgot" | "locked";
type ChallengeResponse = { challenge: string; requiresTotp?: boolean; requiresSetup?: boolean };
type SetupResponse = { secret: string; uri: string; qrCode: string };
type ApiFailure = Error & { retryAfterSeconds?: number; attemptsRemaining?: number; status?: number };

async function authRequest<T>(path: string, body?: unknown): Promise<T> {
  let response: Response;
  try {
    response = await fetch(`/api${path}`, {
      method: body === undefined ? "GET" : "POST",
      credentials: "include",
      headers: body === undefined ? undefined : { "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch {
    throw new Error("Unable to reach the sign-in service. Check your connection and try again.");
  }
  const result = await response.json().catch(() => ({})) as Record<string, unknown>;
  if (!response.ok) {
    const error = new Error(typeof result.error === "string" ? result.error : "Request failed. Please try again.") as ApiFailure;
    error.status = response.status;
    if (typeof result.retryAfterSeconds === "number") error.retryAfterSeconds = result.retryAfterSeconds;
    if (typeof result.attemptsRemaining === "number") error.attemptsRemaining = result.attemptsRemaining;
    throw error;
  }
  return result as T;
}

function OtpInput({ id, value, onChange, invalid, shake, label }: { id: string; value: string; onChange: (value: string) => void; invalid: boolean; shake?: boolean; label: string }) {
  const inputRef = useRef<HTMLInputElement>(null);
  return (
    <div
      className={`auth-otp-field ${invalid ? "invalid" : ""} ${shake ? "shake" : ""}`}
      onClick={() => inputRef.current?.focus()}
      role="group"
      aria-labelledby={`${id}-label`}
    >
      <input
        ref={inputRef}
        id={id}
        className="auth-otp-source"
        aria-label={label}
        inputMode="numeric"
        autoComplete="one-time-code"
        autoFocus
        pattern="[0-9]*"
        maxLength={6}
        value={value}
        onChange={(event) => onChange(event.target.value.replace(/\D/g, "").slice(0, 6))}
      />
      {Array.from({ length: 6 }, (_, index) => <span className="auth-otp-cell" key={index}>{value[index] ?? ""}</span>)}
    </div>
  );
}

function Field({ id, label, children }: { id: string; label: string; children: ReactNode }) {
  return <div className="auth-field"><label id={`${id}-label`} htmlFor={id}>{label}</label>{children}</div>;
}

export default function AuthRouter({
  onAuthenticated,
  sessionExpired,
  initialNetworkError,
  onRetry,
}: {
  onAuthenticated: () => void;
  sessionExpired: boolean;
  initialNetworkError: boolean;
  onRetry: () => void;
}) {
  const [view, setView] = useState<AuthView>("login");
  const [theme, setTheme] = useState<ThemePreference>(() => {
    const saved = localStorage.getItem("swift-ledger-theme");
    if (saved === "light" || saved === "dark" || saved === "system") return saved;
    return "system";
  });
  const [email, setEmail] = useState(() => sessionStorage.getItem("swift-ledger-last-email") ?? "");
  const [password, setPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [capsLockOn, setCapsLockOn] = useState(false);
  const [loginShake, setLoginShake] = useState(false);
  const [challenge, setChallenge] = useState("");
  const [otp, setOtp] = useState("");
  const [recoveryCode, setRecoveryCode] = useState("");
  const [setupInfo, setSetupInfo] = useState<SetupResponse>();
  const [recoveryCodes, setRecoveryCodes] = useState<string[]>([]);
  const [codesSaved, setCodesSaved] = useState(false);
  const [codesCopied, setCodesCopied] = useState(false);
  const [error, setError] = useState("");
  const [retryable, setRetryable] = useState(false);
  const [busy, setBusy] = useState(false);
  const [resetSubmitted, setResetSubmitted] = useState(false);
  const [lockSeconds, setLockSeconds] = useState(0);
  const [attemptsRemaining, setAttemptsRemaining] = useState<number>();
  const [otpShake, setOtpShake] = useState(false);
  const otpBusy = useRef(false);
  const loginForm = useRef<HTMLFormElement>(null);

  useEffect(() => {
    const applyTheme = () => {
      const activeTheme = theme === "system"
        ? window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light"
        : theme;
      document.documentElement.dataset.theme = activeTheme;
    };
    applyTheme();
    localStorage.setItem("swift-ledger-theme", theme);
    if (theme !== "system") return;
    const media = window.matchMedia("(prefers-color-scheme: dark)");
    media.addEventListener("change", applyTheme);
    return () => media.removeEventListener("change", applyTheme);
  }, [theme]);

  useEffect(() => {
    if (lockSeconds <= 0) return;
    const timer = window.setTimeout(() => setLockSeconds((seconds) => Math.max(0, seconds - 1)), 1000);
    return () => window.clearTimeout(timer);
  }, [lockSeconds]);

  function showError(caught: unknown) {
    if (caught instanceof Error) {
      const apiError = caught as ApiFailure;
      if (typeof apiError.attemptsRemaining === "number") setAttemptsRemaining(apiError.attemptsRemaining);
      if (apiError.retryAfterSeconds) {
        setLockSeconds(apiError.retryAfterSeconds);
        setView("locked");
        setError("");
        return;
      }
      if (caught.message === "Invalid credentials") setError("Email or password is incorrect.");
      else if (caught.message === "Invalid TOTP code") setError("That code didn’t work. Try again.");
      else if (caught.message === "Invalid recovery code") setError("That recovery code didn’t work. Try again.");
      else setError(caught.message);
      setRetryable(caught.message !== "Invalid credentials" && caught.message !== "Invalid TOTP code" && caught.message !== "Invalid recovery code" && (!apiError.status || apiError.status >= 500));
      if (caught.message === "Invalid credentials") {
        setLoginShake(true);
        window.setTimeout(() => setLoginShake(false), 350);
      }
    } else {
      setError("Something went wrong. Please try again.");
    }
  }

  async function submitLogin(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setError("");
    setRetryable(false);
    setAttemptsRemaining(undefined);
    try {
      const result = await authRequest<ChallengeResponse & { authenticated?: boolean }>("/auth/login", { email, password });
      setPassword("");
      if (result.requiresTotp || result.requiresSetup) {
        setChallenge(result.challenge);
        setView(result.requiresSetup ? "setup" : "totp");
        if (result.requiresSetup) {
          const setup = await authRequest<SetupResponse>("/auth/totp/setup", { challenge: result.challenge });
          setSetupInfo(setup);
        }
      } else if (result.authenticated) {
        onAuthenticated();
      } else {
        setError("Sign-in could not be completed. Please try again.");
      }
    } catch (caught) {
      showError(caught);
    } finally {
      setBusy(false);
    }
  }

  async function verifyCode(code: string, recovery = false) {
    if (otpBusy.current || !challenge) return;
    otpBusy.current = true;
    setBusy(true);
    setError("");
    try {
      await authRequest(recovery ? "/auth/recovery" : "/auth/totp", recovery ? { challenge, code } : { challenge, code });
      onAuthenticated();
    } catch (caught) {
      setOtp("");
      setOtpShake(true);
      window.setTimeout(() => setOtpShake(false), 350);
      showError(caught);
    } finally {
      setBusy(false);
      otpBusy.current = false;
    }
  }

  function changeOtp(code: string) {
    setOtp(code);
    if (view === "totp" && code.length === 6) void verifyCode(code);
  }

  async function beginSetup() {
    if (!challenge || busy) return;
    setBusy(true);
    setError("");
    try {
      const setup = await authRequest<SetupResponse>("/auth/totp/setup", { challenge });
      setSetupInfo(setup);
    } catch (caught) {
      showError(caught);
    } finally {
      setBusy(false);
    }
  }

  async function enableTotp(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (otp.length !== 6 || busy) return;
    setBusy(true);
    setError("");
    try {
      const result = await authRequest<{ recoveryCodes: string[]; authenticated: boolean }>("/auth/totp/enable", { challenge, code: otp });
      setRecoveryCodes(result.recoveryCodes);
      setOtp("");
      setView("recovery-codes");
    } catch (caught) {
      setOtp("");
      setOtpShake(true);
      window.setTimeout(() => setOtpShake(false), 350);
      showError(caught);
    } finally {
      setBusy(false);
    }
  }

  async function submitRecovery(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!recoveryCode.trim() || busy) return;
    await verifyCode(recoveryCode.trim(), true);
  }

  async function submitReset(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      await authRequest("/auth/password-reset-request", { email });
      setResetSubmitted(true);
    } catch (caught) {
      showError(caught);
    } finally {
      setBusy(false);
    }
  }

  function backToLogin() {
    setView("login");
    setChallenge("");
    setSetupInfo(undefined);
    setRecoveryCodes([]);
    setOtp("");
    setError("");
    setRetryable(false);
    setResetSubmitted(false);
  }

  async function copyRecoveryCodes() {
    try {
      await navigator.clipboard.writeText(recoveryCodes.join("\n"));
      setCodesCopied(true);
    } catch {
      setError("Clipboard access is unavailable. Download or print your recovery codes instead.");
    }
  }

  const changeTheme = (nextTheme: ThemePreference) => setTheme(nextTheme);

  return (
    <AuthLayout theme={theme} onThemeChange={changeTheme} fitViewport={view === "login"}>
      {(sessionExpired || initialNetworkError) && (
        <div className="auth-alert" role="alert">
          <AlertCircle size={16} />
          <span>{sessionExpired ? "You were signed out after 15 minutes of inactivity. Sign in again to continue." : "We couldn't check your session."}</span>
          {initialNetworkError && <button className="auth-link" type="button" onClick={onRetry}>Retry</button>}
        </div>
      )}

      {view === "login" && (
        <section className="auth-card" aria-labelledby="auth-heading">
          <div className="auth-form-logo" aria-hidden="true"><img src="/swift_logo.png" alt="" /></div>
          <h1 id="auth-heading">Welcome back</h1>
          <p className="auth-card-subtitle">Sign in to the Swift Strips India Private Limited finance workspace.</p>
          {error && <div className="auth-alert" role="alert" aria-live="polite"><AlertCircle size={16} /><span>{error}</span>{retryable && <button className="auth-link" type="button" onClick={() => loginForm.current?.requestSubmit()}>Retry</button>}</div>}
          <form className={`auth-form ${loginShake ? "shake" : ""}`} ref={loginForm} onSubmit={submitLogin}>
            <Field id="login-email" label="Work email"><input id="login-email" type="email" name="email" inputMode="email" autoComplete="username" autoFocus required value={email} onChange={(event) => { setEmail(event.target.value);sessionStorage.setItem("swift-ledger-last-email", event.target.value); }} placeholder="you@swiftstrips.in" /></Field>
            <div className="auth-forgot-row"><button type="button" className="auth-link" onClick={() => { setView("forgot");setError("");setRetryable(false);setResetSubmitted(false); }}>Forgot password?</button></div>
            <Field id="login-password" label="Password">
              <div className="auth-password-wrap">
                <input id="login-password" type={showPassword ? "text" : "password"} name="password" autoComplete="current-password" required value={password} onChange={(event) => setPassword(event.target.value)} onKeyUp={(event) => setCapsLockOn(event.getModifierState("CapsLock"))} placeholder="Enter your password" />
                <button className="auth-password-toggle" type="button" aria-label={showPassword ? "Hide password" : "Show password"} onClick={() => setShowPassword((current) => !current)}>{showPassword ? <EyeOff size={17} /> : <Eye size={17} />}</button>
              </div>
              {capsLockOn && <p className="auth-error-text" role="status">Caps Lock is on.</p>}
            </Field>
            <button type="submit" className="auth-button full" disabled={busy}>{busy ? <><span className="auth-spinner" /> Signing in…</> : <>Sign in <ArrowRight size={15} /></>}</button>
          </form>
          <div className="auth-form-bottom"><p className="auth-invite-note"><ShieldCheck size={13} /> Access is limited to invited Owner, CEO and Accounts users.</p></div>
        </section>
      )}

      {view === "totp" && (
        <section className="auth-card" aria-labelledby="auth-heading">
          <div className="auth-step-heading"><span className="current"><b>1</b> Sign in</span><i /><span className="current"><b>2</b> Verify</span></div>
          <div className="auth-form-logo"><ShieldCheck size={19} /></div>
          <h1 id="auth-heading">Two-step verification</h1>
          <p className="auth-card-subtitle">Enter the 6-digit code from your authenticator app.</p>
          {error && <div className="auth-alert" role="alert"><AlertCircle size={16} /><span>{error}</span></div>}
          <form className="auth-form" onSubmit={(event) => { event.preventDefault(); if (otp.length === 6) void verifyCode(otp); }}>
            <Field id="totp-code" label="Authentication code"><OtpInput id="totp-code" value={otp} onChange={changeOtp} invalid={Boolean(error)} shake={otpShake} label="6-digit authenticator code" /></Field>
            <div className="auth-code-hint"><span>Codes refresh every 30 seconds</span><span>{busy ? "Verifying…" : "Paste supported"}</span></div>
            {attemptsRemaining !== undefined && attemptsRemaining <= 2 && <p className="auth-inline-note" role="status">{attemptsRemaining} attempt{attemptsRemaining === 1 ? "" : "s"} remaining before a temporary lockout.</p>}
            <button type="submit" className="auth-button full" disabled={busy || otp.length !== 6}>{busy ? <><span className="auth-spinner" /> Verifying code</> : "Verify and continue"}</button>
          </form>
          <p className="auth-inline-note">Signing in as {email.replace(/^(.).+(@.*)$/, "$1•••$2")} · <button className="auth-link" type="button" onClick={backToLogin}>Not you?</button></p>
          <div className="auth-card-links"><button className="auth-link" type="button" onClick={backToLogin}><ArrowLeft size={13} /> Back to sign in</button><button className="auth-link" type="button" onClick={() => { setView("recovery");setError("");setOtp(""); }}>Use a recovery code</button></div>
        </section>
      )}

      {view === "recovery" && (
        <section className="auth-card" aria-labelledby="auth-heading">
          <div className="auth-form-logo"><KeyRound size={18} /></div>
          <h1 id="auth-heading">Use a recovery code</h1>
          <p className="auth-card-subtitle">Enter one of the backup codes you saved during two-factor setup. Each code works once.</p>
          {error && <div className="auth-alert" role="alert"><AlertCircle size={16} /><span>{error}</span></div>}
          <form className="auth-form" onSubmit={submitRecovery}>
            <Field id="recovery-code" label="Recovery code"><input id="recovery-code" className="auth-recovery-input" name="recoveryCode" autoComplete="one-time-code" autoCapitalize="characters" maxLength={8} required value={recoveryCode} onChange={(event) => setRecoveryCode(event.target.value.toUpperCase())} placeholder="8-character code" /></Field>
            <button className="auth-button full" type="submit" disabled={busy}>{busy ? <><span className="auth-spinner" /> Verifying</> : "Verify recovery code"}</button>
          </form>
          <div className="auth-card-links"><button className="auth-link" type="button" onClick={() => { setView("totp");setError(""); }}><ArrowLeft size={13} /> Use authenticator app</button><button className="auth-link" type="button" onClick={backToLogin}>Back to sign in</button></div>
        </section>
      )}

      {view === "setup" && (
        <section className="auth-card" aria-labelledby="auth-heading">
          <div className="auth-step-heading"><span className="current"><b>1</b> Sign in</span><i /><span className="current"><b>2</b> Secure account</span></div>
          <div className="auth-form-logo"><LockKeyhole size={18} /></div>
          <h1 id="auth-heading">Set up two-factor</h1>
          <p className="auth-card-subtitle">Protect your finance workspace with a time-based code from an authenticator app.</p>
          {error && <div className="auth-alert" role="alert"><AlertCircle size={16} /><span>{error}</span></div>}
          {!setupInfo ? <button className="auth-button full" type="button" disabled={busy} onClick={() => void beginSetup()}>{busy ? "Preparing setup…" : "Start secure setup"}</button> : (
            <form className="auth-form" onSubmit={enableTotp}>
              <p className="auth-inline-note">Scan this code in your authenticator app. Keep the setup key private.</p>
              <div className="auth-qr-wrap"><img src={setupInfo.qrCode} alt="Authenticator setup QR code" /></div>
              <button className="auth-link auth-secret-toggle" type="button" onClick={(event) => { const target = event.currentTarget.nextElementSibling; if (target) target.toggleAttribute("hidden"); }}><Eye size={13} /> Show setup key</button>
              <p className="auth-secret-value" hidden>{setupInfo.secret}</p>
              <Field id="setup-code" label="Enter the 6-digit code to confirm"><OtpInput id="setup-code" value={otp} onChange={setOtp} invalid={Boolean(error)} shake={otpShake} label="6-digit setup confirmation code" /></Field>
              <button className="auth-button full" type="submit" disabled={busy || otp.length !== 6}>{busy ? <><span className="auth-spinner" /> Enabling</> : "Enable two-factor authentication"}</button>
            </form>
          )}
          <p className="auth-quiet-footer">Two-factor authentication is required for finance access.</p>
        </section>
      )}

      {view === "recovery-codes" && (
        <section className="auth-card auth-recovery-print" aria-labelledby="auth-heading">
          <div className="auth-form-logo"><CheckCircle2 size={19} /></div>
          <h1 id="auth-heading">Save your recovery codes</h1>
          <p className="auth-card-subtitle">Store these codes somewhere safe. Each code can only be used once; they won’t be shown again.</p>
          <div className="auth-recovery-codes" aria-label="Recovery codes">{recoveryCodes.map((code) => <code className="auth-recovery-code" key={code}>{code}</code>)}</div>
          <div className="auth-recovery-actions">
            <button className="auth-button secondary" type="button" onClick={() => { const link = document.createElement("a"); link.href = URL.createObjectURL(new Blob([recoveryCodes.join("\n")], { type: "text/plain" })); link.download = "swift-ledger-recovery-codes.txt"; link.click(); window.setTimeout(() => URL.revokeObjectURL(link.href), 1000); }}><Download size={14} /> Download</button>
            <button className="auth-button secondary" type="button" onClick={() => void window.print()}><CheckCircle2 size={14} /> Print</button>
            <button className="auth-button secondary" type="button" onClick={() => void copyRecoveryCodes()}><Clipboard size={14} /> {codesCopied ? "Copied" : "Copy codes"}</button>
          </div>
          {error && <p className="auth-error-text" role="alert">{error}</p>}
          <label className="auth-checkbox-row"><input type="checkbox" checked={codesSaved} onChange={(event) => setCodesSaved(event.target.checked)} /><span>I’ve saved these recovery codes in a secure place.</span></label>
          <button className="auth-button full" type="button" disabled={!codesSaved} onClick={onAuthenticated}>Continue to ledger <Check size={15} /></button>
        </section>
      )}

      {view === "forgot" && (
        <section className="auth-card" aria-labelledby="auth-heading">
          <div className="auth-form-logo"><KeyRound size={18} /></div>
          {resetSubmitted ? <>
            <h1 id="auth-heading">Request received</h1>
            <p className="auth-card-subtitle">If an active account matches that email, the request has been queued for your workspace Owner. They can contact you to help restore access.</p>
            <div className="auth-info-banner"><CheckCircle2 size={16} /><span>Your request was received.</span></div>
          </> : <>
            <h1 id="auth-heading">Reset your password</h1>
            <p className="auth-card-subtitle">Enter your work email. If an active account matches, a reset request will be sent to your workspace Owner.</p>
            {error && <div className="auth-alert" role="alert"><AlertCircle size={16} /><span>{error}</span></div>}
            <form className="auth-form" onSubmit={submitReset}>
              <Field id="reset-email" label="Work email"><input id="reset-email" type="email" name="email" autoComplete="username" required value={email} onChange={(event) => setEmail(event.target.value)} placeholder="you@swiftstrips.in" /></Field>
              <button className="auth-button full" type="submit" disabled={busy}>{busy ? "Sending request…" : "Send reset instructions"}</button>
            </form>
          </>}
          <div className="auth-card-links"><button className="auth-link" type="button" onClick={backToLogin}><ArrowLeft size={13} /> Back to sign in</button></div>
        </section>
      )}

      {view === "locked" && (
        <section className="auth-card auth-lock-state" aria-labelledby="auth-heading">
          <div className="auth-lock-icon"><LockKeyhole size={22} /></div>
          <h1 id="auth-heading">Sign-in temporarily locked</h1>
          <p>For your security, sign-in is paused after several unsuccessful attempts. Wait for the timer to finish before trying again.</p>
          <div className="auth-countdown"><span className="auth-inline-note">You can try again in</span><strong>{Math.floor(lockSeconds / 60).toString().padStart(2, "0")}:{(lockSeconds % 60).toString().padStart(2, "0")}</strong></div>
          <button className="auth-button full" type="button" disabled={lockSeconds > 0} onClick={() => { setView("login");setError(""); }}>{lockSeconds > 0 ? "Please wait" : "Try again"}</button>
          <a className="auth-link" href="mailto:help@swiftstrips.in">Contact your Owner</a>
        </section>
      )}
    </AuthLayout>
  );
}
