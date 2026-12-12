import { type ReactNode } from "react";
import { ChevronDown, Monitor, Moon, Sun } from "lucide-react";
import "./auth.css";

export type ThemePreference = "light" | "dark" | "system";

function BrandMark() {
  return <img className="auth-brand-mark" src="/swift_logo.png" alt="" />;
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
}: {
  children: ReactNode;
  theme: ThemePreference;
  onThemeChange: (theme: ThemePreference) => void;
}) {
  return (
    <main className="auth-shell">
      <section className="auth-form-panel">
        <div className="auth-form-topbar">
          <a className="auth-brand-lockup" href="/" aria-label="Swift Strips India Private Limited home">
            <BrandMark />
            <strong>Swift Strips India Private Limited</strong>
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
