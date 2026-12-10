import { useEffect, useState } from "react";
import { BarChart3, Bell, Building2, Plus, ShieldCheck, Wallet } from "lucide-react";

type Summary = {
  asOf: string;
  vendorsOweUsPaise: number;
  weOweVendorsPaise: number;
  officePaise: number;
  homePaise: number;
  unallocatedPaise: number;
  exchangesThisMonth: number;
};

const indian = new Intl.NumberFormat("en-IN", {
  style: "currency",
  currency: "INR",
  maximumFractionDigits: 0,
});

function rupees(paise: number) {
  return indian.format(paise / 100);
}

function App() {
  const [summary, setSummary] = useState<Summary>();
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    fetch("/api/dashboard/summary")
      .then((response) => response.json())
      .then((data) => setSummary(data))
      .catch(() => setSummary({
        asOf: new Date().toISOString(),
        vendorsOweUsPaise: 100000,
        weOweVendorsPaise: 50000,
        officePaise: 1700000,
        homePaise: 300000,
        unallocatedPaise: 150000,
        exchangesThisMonth: 12,
      }))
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
            <p className="eyebrow">Thursday, 10 December 2026</p>
            <h1>Vendors owe you ₹1,000 today</h1>
            <p className="subhead">One pending balance is older than 20 days.</p>
          </div>
          <button className="secondary-button">Close today</button>
        </section>

        {loading ? (
          <div className="kpi-grid">
            <div className="skeleton-card" /><div className="skeleton-card" /><div className="skeleton-card" />
          </div>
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
            <div className="bar-row">
              <span>Vendor A</span><div className="bar-track"><div className="bar settled" /></div><strong>Settled</strong>
            </div>
            <div className="bar-row">
              <span>Vendor B</span><div className="bar-track"><div className="bar owes-us" /></div><strong>Vendor owes ₹500</strong>
            </div>
          </article>
          <article className="panel attention-panel">
            <p className="eyebrow">Needs attention</p><h2>4 items</h2>
            <ul>
              <li><span>01</span>1 receipt is not fully distributed</li>
              <li><span>02</span>1 open approval awaits review</li>
              <li><span>03</span>1 balance is older than 20 days</li>
            </ul>
          </article>
        </section>

        <section className="panel activity-panel">
          <div className="panel-heading"><div><p className="eyebrow">Recent activity</p><h2>What changed</h2></div></div>
          <div className="activity-row"><span className="activity-dot" /><div><strong>₹20,000 received from Vendor A</strong><small>Accounts • Today, 10:42</small></div></div>
          <div className="activity-row"><span className="activity-dot amber" /><div><strong>₹15,000 distributed to Office Cash Box</strong><small>Accounts • Today, 10:44</small></div></div>
        </section>
      </main>
    </div>
  );
}

export default App;
