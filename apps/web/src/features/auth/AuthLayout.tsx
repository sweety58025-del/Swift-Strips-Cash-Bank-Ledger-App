import { useRef, type PointerEvent, type ReactNode } from "react";
import {
  Check, ChevronDown, ClipboardCheck, KeyRound, Monitor, Moon, ShieldCheck, Sun,
} from "lucide-react";
import "./auth.css";

export type ThemePreference = "light" | "dark" | "system";
const copyrightYear = new Date().getFullYear();

function BrandMark({ small = false }: { small?: boolean }) {
  return <img className={`auth-brand-mark ${small ? "small" : ""}`} src="/swift_logo.png" alt="" />;
}

function PreviewCard() {
  const cardRef = useRef<HTMLDivElement>(null);

  function tilt(event: PointerEvent<HTMLDivElement>) {
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches || !cardRef.current) return;
    const bounds = event.currentTarget.getBoundingClientRect();
    const x = (event.clientX - bounds.left) / bounds.width - 0.5;
    const y = (event.clientY - bounds.top) / bounds.height - 0.5;
    cardRef.current.style.setProperty("--tilt-x", `${-y * 4}deg`);
    cardRef.current.style.setProperty("--tilt-y", `${x * 5}deg`);
  }

  function resetTilt() {
    cardRef.current?.style.setProperty("--tilt-x", "0deg");
    cardRef.current?.style.setProperty("--tilt-y", "0deg");
  }

  return (
    <div
      className="auth-preview-card"
      ref={cardRef}
      onPointerMove={tilt}
      onPointerLeave={resetTilt}
      aria-label="Sample product preview with fictional figures"
    >
      <div className="auth-preview-top">
        <span className="auth-preview-overline">TODAY'S POSITION</span>
        <span className="auth-sample-label"><i /> Sample data</span>
      </div>
      <div className="auth-preview-position">
        <span>Net position</span>
        <strong>₹42,800</strong>
        <span className="auth-preview-positive"><Check size={12} /> Balanced and reconciled</span>
      </div>
      <div className="auth-preview-metrics">
        <div className="auth-preview-metric">
          <span>Cash received</span>
          <strong>₹18,250</strong>
          <svg viewBox="0 0 110 30" role="img" aria-label="Sample upward cash trend">
            <path d="M1 24 16 21 29 23 43 14 56 18 70 11 84 14 99 5 109 7" />
          </svg>
        </div>
        <div className="auth-preview-metric">
          <span>Transfers sent</span>
          <strong>₹12,640</strong>
          <svg className="violet" viewBox="0 0 110 30" role="img" aria-label="Sample transfer trend">
            <path d="M1 22 15 18 28 20 42 13 56 15 70 8 85 12 99 4 109 8" />
          </svg>
        </div>
      </div>
      <div className="auth-preview-footer"><span>Fictional figures for illustration only</span><span className="auth-preview-dot" /></div>
    </div>
  );
}

function BrandPanel() {
  return (
    <aside className="auth-brand-panel" aria-label="Swift Strips India Private Limited Ledger">
      <div className="auth-brand-glow" />
      <div className="auth-brand-grid" />
      <div className="auth-brand-content">
        <a className="auth-brand-lockup" href="/" aria-label="Swift Strips India Private Limited home">
          <BrandMark />
          <span><strong>Swift Strips India</strong><small>Private Limited · Cash Ledger</small></span>
        </a>
        <div className="auth-brand-message">
          <p className="auth-brand-kicker">FINANCE WORKSPACE</p>
          <h1>Every rupee,<br />accounted for.</h1>
          <p className="auth-brand-subtitle">A clear view of cash, bank and vendor balances — built for the people who keep business moving.</p>
        </div>
        <ul className="auth-trust-list">
          <li><span><ShieldCheck size={17} /></span><div><strong>Role-based access</strong><small>Only your assigned finance role</small></div></li>
          <li><span><KeyRound size={17} /></span><div><strong>Authenticator two-factor</strong><small>Another layer between you and your data</small></div></li>
          <li><span><ClipboardCheck size={17} /></span><div><strong>Full audit trail</strong><small>Every ledger action stays accountable</small></div></li>
        </ul>
        <PreviewCard />
        <footer className="auth-brand-foot"><span>Swift Strips India Private Limited</span><span>© {copyrightYear} Swift Strips India</span></footer>
      </div>
    </aside>
  );
}

function ThemeSelector({ theme, onThemeChange }: { theme: ThemePreference; onThemeChange: (theme: ThemePreference) => void }) {
  const options: Array<{ value: ThemePreference; label: string; icon: ReactNode }> = [
    { value: "light", label: "Light theme", icon: <Sun size={15} /> },
    { value: "dark", label: "Dark theme", icon: <Moon size={15} /> },
    { value: "system", label: "Use system theme", icon: <Monitor size={15} /> },
  ];
  return (
    <div className="auth-theme-selector" role="group" aria-label="Theme">
      {options.map((option) => (
        <button
          type="button"
          key={option.value}
          className={theme === option.value ? "selected" : ""}
          aria-label={option.label}
          aria-pressed={theme === option.value}
          onClick={() => onThemeChange(option.value)}
        >
          {option.icon}
        </button>
      ))}
      <span className="auth-theme-caret"><ChevronDown size={12} /></span>
    </div>
  );
}

export default function AuthLayout({
  children,
  theme,
  onThemeChange,
  fitViewport = false,
}: {
  children: ReactNode;
  theme: ThemePreference;
  onThemeChange: (theme: ThemePreference) => void;
  fitViewport?: boolean;
}) {
  return (
    <main className={`auth-shell${fitViewport ? " auth-fit-viewport" : ""}`}>
      <BrandPanel />
      <section className="auth-form-panel">
        <header className="auth-mobile-brand">
          <a className="auth-brand-lockup" href="/" aria-label="Swift Strips India Private Limited home">
            <BrandMark small />
            <span><strong>Swift Strips India</strong><small>Private Limited · Cash Ledger</small></span>
          </a>
        </header>
        <div className="auth-form-topbar">
          <a className="auth-brand-lockup auth-desktop-brand" href="/" aria-label="Swift Strips India Private Limited home">
            <BrandMark small />
            <span><strong>Swift Strips India</strong><small>Private Limited · Cash Ledger</small></span>
          </a>
          <ThemeSelector theme={theme} onThemeChange={onThemeChange} />
        </div>
        <div className="auth-form-content">{children}</div>
        <footer className="auth-form-footer">
          <nav aria-label="Support links">
            <a href="mailto:privacy@swiftstrips.in">Privacy</a>
            <a href="mailto:security@swiftstrips.in">Security</a>
            <a href="mailto:help@swiftstrips.in">Help</a>
          </nav>
          <div className="auth-footer-meta"><span>v1.0</span><span className="auth-environment">{import.meta.env.PROD ? "Production" : "Staging"}</span></div>
        </footer>
      </section>
    </main>
  );
}
