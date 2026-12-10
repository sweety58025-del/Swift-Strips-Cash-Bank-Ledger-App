import { useEffect, useState } from "react";
import { BarChart3, Bell, Building2, Plus, ShieldCheck, Wallet } from "lucide-react";

type Summary = {
  asOf: string;
  vendorsOweUsPaise: string;
  weOweVendorsPaise: string;
  officePaise: string;
  homePaise: string;
  unallocatedPaise: string;
  exchangesThisMonth: string;
  vendorPositions: Array<{ id: string; name: string; netPaise: string; label: string }>;
  needsAttention: { undistributedReceipts: string; openApprovals: string; disputedVendors: string };
  recentActivity: Array<{ id: string; action: string; entity: string; entityId: string | null; timestamp: string }>;
};

const indian = new Intl.NumberFormat("en-IN", {
  style: "currency",
  currency: "INR",
  maximumFractionDigits: 0,
});

function rupees(paise: string) {
  return indian.format(Number(paise) / 100);
}

function App() {
  const [summary, setSummary] = useState<Summary>();
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");

  useEffect(() => {
    fetch("/api/dashboard/summary")
      .then(async (response) => {
        if (!response.ok) throw new Error(await response.text());
        return response.json();
      })
      .then((data: Summary) => setSummary(data))
      .catch((caught) => setError(caught instanceof Error ? caught.message : "Unable to load dashboard"))
      .finally(() => setLoading(false));
  }, []);

  const cards = summary ? [
    { label: "Vendors owe us", value: rupees(summary.vendorsOweUsPaise), icon: <Wallet />, tone: "green" },
    { label: "We owe vendors", value: rupees(summary.weOweVendorsPaise), icon: <Building2 />, tone: "red" },
    { label: "Office cash", value: rupees(summary.officePaise), icon: <ShieldCheck />, tone: "blue" },
    { label: "Home custody", value: rupees(summary.homePaise), icon: <Building2 />, tone: "amber" },
    { label: "Unallocated cash", value: rupees(summary.unallocatedPaise), icon: <BarChart3 />, tone: "amber" },
    { label: "Exchanges this month", value: String(summary.exchangesThisMonth), icon: <Bell />, tone: "blue" },
  ] : [];

  return (
    <div className="app-shell">
      <div className="utility-bar">
        <span>Swift Strips • Production ledger</span>
        <span>Last backup: checked today</span>
      </div>
      <header className="top-header">
        <a className="brand" href="#" aria-label="Swift Cash Ledger home">
          <span className="brand-mark">SS</span>
          <span><strong>Swift Cash Ledger</strong><small>Swift Strips India Pvt. Ltd.</small></span>
        </a>
        <nav aria-label="Primary navigation">
          <a className="active" href="#">Dashboard</a>
          <a href="#">Vendors</a>
          <a href="#">Exchanges</a>
          <a href="#">Cash Register</a>
          <a href="#">Custody</a>
        </nav>
        <button className="primary-button"><Plus size={18} /> New exchange</button>
      </header>

      <main>
        <section className="hero-strip">
          <div>
            <p className="eyebrow">{summary ? new Intl.DateTimeFormat("en-IN", { dateStyle: "full" }).format(new Date(summary.asOf)) : "Cash ledger"}</p>
            <h1>{summary ? `${summary.vendorsOweUsPaise === "0" ? "All vendor balances are settled" : `Vendors owe you ${rupees(summary.vendorsOweUsPaise)} today`}` : "Loading net position"}</h1>
            <p className="subhead">{summary ? `We owe vendors ${rupees(summary.weOweVendorsPaise)} overall` : "Fetching the latest ledger position"}</p>
          </div>
          <button className="secondary-button">Close today</button>
        </section>

        {loading ? (
          <div className="kpi-grid">
            <div className="skeleton-card" /><div className="skeleton-card" /><div className="skeleton-card" />
          </div>
        ) : error ? (
          <section className="panel" role="alert">
            <p className="eyebrow">Dashboard unavailable</p>
            <h2>Could not load ledger totals</h2>
            <p>{error}</p>
            <button className="secondary-button" onClick={() => window.location.reload()}>Try again</button>
          </section>
        ) : (
          <section className="kpi-grid" aria-label="Cash ledger key metrics">
            {cards.map((card) => (
              <article className={`kpi-card ${card.tone}`} key={card.label} tabIndex={0}>
                <div className="kpi-icon">{card.icon}</div>
                <p>{card.label}</p>
                <strong>{card.value}</strong>
                <small>As of just now</small>
              </article>
            ))}
          </section>
        )}

        <section className="dashboard-grid">
          <article className="panel net-panel">
            <div className="panel-heading">
              <div><p className="eyebrow">Vendor position</p><h2>Net balances</h2></div>
              <button className="text-button">View ledger →</button>
            </div>
            {!summary?.vendorPositions.length ? (
              <p className="empty-state">No vendor balances yet. Add a vendor and record an exchange.</p>
            ) : summary.vendorPositions.map((vendor) => {
              const net = Number(vendor.netPaise);
              return (
                <div className="bar-row" key={vendor.id}>
                  <span>{vendor.name}</span>
                  <div className="bar-track"><div className={`bar ${net === 0 ? "settled" : net < 0 ? "owes-us" : "we-owe"}`} /></div>
                  <strong>{vendor.label}</strong>
                </div>
              );
            })}
          </article>
          <article className="panel attention-panel">
            <p className="eyebrow">Needs attention</p>
            <h2>{summary ? String(Number(summary.needsAttention?.undistributedReceipts ?? 0) + Number(summary.needsAttention?.openApprovals ?? 0) + Number(summary.needsAttention?.disputedVendors ?? 0)) : "0"} items</h2>
            <ul>
              <li><span>01</span>{summary?.needsAttention?.undistributedReceipts ?? "0"} receipts not fully distributed</li>
              <li><span>02</span>{summary?.needsAttention?.openApprovals ?? "0"} approvals awaiting review</li>
              <li><span>03</span>{summary?.needsAttention?.disputedVendors ?? "0"} disputed vendors</li>
            </ul>
          </article>
        </section>

        <section className="panel activity-panel">
          <div className="panel-heading"><div><p className="eyebrow">Recent activity</p><h2>What changed</h2></div></div>
          {!summary?.recentActivity?.length ? (
            <p className="empty-state">No activity yet. New entries will appear here.</p>
          ) : summary.recentActivity.map((activity) => (
            <div className="activity-row" key={activity.id}>
              <span className="activity-dot" />
              <div>
                <strong>{activity.action.replaceAll("_", " ").toLowerCase()} · {activity.entity}</strong>
                <small>{new Intl.DateTimeFormat("en-IN", { dateStyle: "medium", timeStyle: "short" }).format(new Date(activity.timestamp))}</small>
              </div>
            </div>
          ))}
        </section>
      </main>
    </div>
  );
}

export default App;
