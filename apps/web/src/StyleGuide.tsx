import { useEffect, useState } from "react";
import { ArrowDown, Bell, Search, ShieldCheck, Wallet } from "lucide-react";

type PreviewSummary = {
  vendorsOweUsPaise: string;
  officePaise: string;
  asOf: string;
  vendorPositions: Array<{ id: string; name: string; netPaise: string; label: string }>;
};

function TokenPanel({ theme, summary }: { theme: "light" | "dark"; summary: PreviewSummary | null }) {
  return (
    <section className={`sg-theme sg-${theme}`}>
      <header className="sg-theme-heading">
        <div><p className="sg-eyebrow">{theme} theme</p><h2>{theme === "light" ? "Clear and focused" : "Comfortable after hours"}</h2></div>
        <span className="sg-theme-indicator">{theme === "light" ? "Aa" : "Aa"}</span>
      </header>

      <div className="sg-swatches">
        <div><span className="sg-swatch sg-brand" /><small>Brand · #0055FF</small></div>
        <div><span className="sg-swatch sg-neutral" /><small>Canvas · neutral</small></div>
        <div><span className="sg-swatch sg-settled" /><small>Settled / owes us</small></div>
        <div><span className="sg-swatch sg-pending" /><small>Pending / ageing</small></div>
        <div><span className="sg-swatch sg-we-owe" /><small>We owe / disputed</small></div>
      </div>

      <div className="sg-token-row">
        <div>        <small>Type scale</small><strong className="sg-sample-title">{summary ? formatPaise(summary.vendorsOweUsPaise) : "—"}</strong><span>40 / 32 / 24 / 20 / 16 / 14 / 13 / 12</span></div>
        <div><small>Spacing</small><div className="sg-spacing"><i /><i /><i /><i /><i /></div><span>4 · 8 · 12 · 16 · 24 · 32 · 48 · 64</span></div>
      </div>

      <div className="sg-component-grid">
        <div className="sg-component">
          <small>Buttons</small>
          <div className="sg-button-row"><button className="sg-primary">New exchange</button><button className="sg-secondary">Export</button><button className="sg-icon-button" aria-label="Notifications"><Bell size={16} /></button></div>
        </div>
        <div className="sg-component">
          <small>Search field</small>
          <div className="sg-search"><Search size={16} /><span>Find vendor, UTR or amount</span><kbd>⌘ K</kbd></div>
        </div>
        <div className="sg-component">
          <small>Status chips</small>
          <div className="sg-chips"><span className="sg-chip settled">● Settled</span><span className="sg-chip pending">● Pending</span><span className="sg-chip we-owe">● We owe</span><span className="sg-chip reversed">↶ Reversed</span></div>
        </div>
        <div className="sg-component">
          <small>Input</small>
          <label className="sg-input-label">Transfer amount<input readOnly value="" placeholder="Enter amount in rupees" /></label>
        </div>
      </div>

      <div className="sg-card-grid">
        <article className="sg-metric">
          <span className="sg-metric-icon settled"><Wallet size={17} /></span>
          <small>Vendors owe us</small>
          <strong>{summary ? formatPaise(summary.vendorsOweUsPaise) : "—"}</strong>
          <span className="sg-trend settled"><ArrowDown size={14} /> Current ledger total</span>
        </article>
        <article className="sg-metric">
          <span className="sg-metric-icon info"><ShieldCheck size={17} /></span>
          <small>Office cash</small>
          <strong>{summary ? formatPaise(summary.officePaise) : "—"}</strong>
          <span className="sg-trend info">{summary ? `As of ${new Date(summary.asOf).toLocaleTimeString("en-IN", { hour: "2-digit", minute: "2-digit" })}` : "Current ledger"}</span>
        </article>
      </div>

      <div className="sg-table">
        <div className="sg-table-head"><span>Vendor</span><span>Position</span><span>Balance</span></div>
        {!summary?.vendorPositions.length ? <div className="sg-table-row"><span>No vendor records yet</span><span>—</span><strong>—</strong></div> : summary.vendorPositions.slice(0, 3).map((vendor) => {
          const net = BigInt(vendor.netPaise);
          const statusTone = net === 0n || net < 0n ? "settled" : "we-owe";
          const initials = vendor.name.split(/\s+/).slice(0, 2).map((part) => part[0]).join("").toUpperCase();
          return <div className="sg-table-row" key={vendor.id}><span><i className="sg-avatar">{initials}</i>{vendor.name}</span><span><b className={`sg-dot ${statusTone}`} />{vendor.label}</span><strong>{formatPaise(vendor.netPaise.replace("-", ""))}</strong></div>;
        })}
      </div>
    </section>
  );
}

export default function StyleGuide() {
  const [theme, setTheme] = useState<"light" | "dark">("light");
  const [summary, setSummary] = useState<PreviewSummary | null>(null);
  const [loading, setLoading] = useState(true);
  useEffect(() => {
    fetch("/api/dashboard/summary", { credentials: "include" })
      .then((response) => response.ok ? response.json() : null)
      .then((data) => setSummary(data))
      .catch(() => setSummary(null))
      .finally(() => setLoading(false));
  }, []);
  return (
    <main className="styleguide-page">
      <header className="sg-page-header">
        <div>
          <p className="sg-eyebrow">Swift Strips India Private Limited · Design system</p>
          <h1>Style guide</h1>
          <p>Product-first foundations for a calm, precise finance workspace.</p>
        </div>
        <div className="sg-theme-toggle" aria-label="Theme preview">
          <button className={theme === "light" ? "selected" : ""} onClick={() => setTheme("light")}>Light</button>
          <button className={theme === "dark" ? "selected" : ""} onClick={() => setTheme("dark")}>Dark</button>
        </div>
      </header>
      <div className="sg-theme-list">
        {loading && <p className="sg-data-note">Loading live ledger values…</p>}
        {!loading && !summary && <p className="sg-data-note">Sign in to preview components with current seeded ledger data.</p>}
        <TokenPanel theme={theme} summary={summary} />
      </div>
      <footer className="sg-footer">Tokens: 4 px base spacing · 8 px controls · 12 px cards · 16 px overlays · 150–200 ms motion · tabular INR figures</footer>
    </main>
  );
}

function formatPaise(paise: string) {
  const amount = BigInt(paise);
  const rupees = amount < 0n ? amount * -1n : amount;
  return `${amount < 0n ? "−" : ""}${new Intl.NumberFormat("en-IN", { style: "currency", currency: "INR", maximumFractionDigits: 0 }).format(Number(rupees) / 100)}`;
}
