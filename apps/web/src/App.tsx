import { useEffect, useState } from "react";
import type { FormEvent } from "react";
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
  oldestPendingBalanceDays: number;
};

type Vendor = { id: string; name: string; phone: string; status: string; accountNoLast4: string; netPaise: string; statusText: string };

const indian = new Intl.NumberFormat("en-IN", { style: "currency", currency: "INR", maximumFractionDigits: 0 });
const rupees = (paise: string) => indian.format(Number(paise) / 100);

async function api(path: string, options?: RequestInit) {
  const response = await fetch(path, { ...options, headers: { "Content-Type": "application/json", ...options?.headers }, credentials: "include" });
  if (!response.ok) {
    let message = "Request failed";
    try { message = (await response.json()).error ?? message; } catch { message = await response.text(); }
    throw new Error(message);
  }
  return response.json();
}

function Login({ onAuthenticated }: { onAuthenticated: () => void }) {
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [challenge, setChallenge] = useState("");
  const [code, setCode] = useState("");
  const [error, setError] = useState("");

  async function submitLogin(event: FormEvent) {
    event.preventDefault();
    setError("");
    try {
      const result = await api("/api/auth/login", { method: "POST", body: JSON.stringify({ email, password }) });
      if (result.requiresTotp) setChallenge(result.challenge);
      else onAuthenticated();
    } catch (caught) { setError(caught instanceof Error ? caught.message : "Login failed"); }
  }

  async function submitTotp(event: FormEvent) {
    event.preventDefault();
    setError("");
    try {
      await api("/api/auth/totp", { method: "POST", body: JSON.stringify({ challenge, code }) });
      onAuthenticated();
    } catch (caught) { setError(caught instanceof Error ? caught.message : "TOTP failed"); }
  }

  return (
    <main className="login-layout">
      <section className="login-card">
        <span className="brand-mark">SS</span>
        <p className="eyebrow">Swift Cash Ledger</p>
        <h1>{challenge ? "Two-factor check" : "Welcome back"}</h1>
        {error && <div className="error-box" role="alert">{error}</div>}
        {challenge ? (
          <form onSubmit={submitTotp}>
            <label>6-digit authenticator code<input inputMode="numeric" pattern="[0-9]{6}" value={code} onChange={(event) => setCode(event.target.value)} required /></label>
            <button className="primary-button" type="submit">Verify and continue</button>
          </form>
        ) : (
          <form onSubmit={submitLogin}>
            <label>Email<input type="email" value={email} onChange={(event) => setEmail(event.target.value)} required /></label>
            <label>Password<input type="password" value={password} onChange={(event) => setPassword(event.target.value)} required /></label>
            <button className="primary-button" type="submit">Continue</button>
          </form>
        )}
      </section>
    </main>
  );
}

function Dashboard() {
  const [summary, setSummary] = useState<Summary>();
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");

  useEffect(() => {
    api("/api/dashboard/summary")
      .then(setSummary)
      .catch((caught) => setError(caught instanceof Error ? caught.message : "Unable to load dashboard"))
      .finally(() => setLoading(false));
  }, []);

  if (loading) return <main><div className="kpi-grid"><div className="skeleton-card" /><div className="skeleton-card" /><div className="skeleton-card" /></div></main>;
  if (error) return <main><section className="panel error-state" role="alert"><p className="eyebrow">Dashboard unavailable</p><h2>Could not load ledger totals</h2><p>{error}</p><button className="secondary-button" onClick={() => window.location.reload()}>Try again</button></section></main>;
  if (!summary) return null;

  const cards = [
    { label: "Vendors owe us", value: rupees(summary.vendorsOweUsPaise), icon: <Wallet />, tone: "green" },
    { label: "We owe vendors", value: rupees(summary.weOweVendorsPaise), icon: <Building2 />, tone: "red" },
    { label: "Office cash", value: rupees(summary.officePaise), icon: <ShieldCheck />, tone: "blue" },
    { label: "Home custody", value: rupees(summary.homePaise), icon: <Building2 />, tone: "amber" },
    { label: "Unallocated cash", value: rupees(summary.unallocatedPaise), icon: <BarChart3 />, tone: "amber" },
    { label: "Exchanges this month", value: String(summary.exchangesThisMonth), icon: <Bell />, tone: "blue" },
  ];

  return (
    <main>
      <section className="hero-strip">
        <div>
          <p className="eyebrow">{new Intl.DateTimeFormat("en-IN", { dateStyle: "full" }).format(new Date(summary.asOf))}</p>
          <h1>{summary.vendorsOweUsPaise === "0" ? "All vendor balances are settled" : `Vendors owe you ${rupees(summary.vendorsOweUsPaise)} today`}</h1>
          <p className="subhead">{summary.oldestPendingBalanceDays > 0 ? `Oldest pending balance: ${summary.oldestPendingBalanceDays} days · ` : ""}We owe vendors {rupees(summary.weOweVendorsPaise)} overall</p>
        </div>
        <button className="secondary-button" onClick={() => location.hash = "custody"}>Close today</button>
      </section>

      <section className="kpi-grid" aria-label="Cash ledger key metrics">
        {cards.map((card) => (
          <article className={`kpi-card ${card.tone}`} key={card.label} tabIndex={0}>
            <div className="kpi-icon">{card.icon}</div><p>{card.label}</p><strong>{card.value}</strong><small>As of {new Date(summary.asOf).toLocaleTimeString("en-IN", { hour: "2-digit", minute: "2-digit" })}</small>
          </article>
        ))}
      </section>

      <section className="dashboard-grid">
        <article className="panel net-panel">
          <div className="panel-heading"><div><p className="eyebrow">Vendor position</p><h2>Net balances</h2></div><a className="text-button" href="#vendors">View ledger →</a></div>
          {!summary.vendorPositions.length ? <p className="empty-state">No vendor balances yet. Add a vendor and record an exchange.</p> : summary.vendorPositions.map((vendor) => {
            const net = Number(vendor.netPaise);
            const largest = Math.max(...summary.vendorPositions.map((item) => Math.abs(Number(item.netPaise))), 1);
            const width = net === 0 ? 2 : Math.max(8, Math.round(Math.abs(net) / largest * 100));
            return <div className="bar-row" key={vendor.id}><span>{vendor.name}</span><div className="bar-track"><div className={`bar ${net === 0 ? "settled" : net < 0 ? "owes-us" : "we-owe"}`} style={{ width: `${width}%` }} /></div><strong>{vendor.label}</strong></div>;
          })}
        </article>
        <article className="panel attention-panel">
          <p className="eyebrow">Needs attention</p>
          <h2>{Number(summary.needsAttention.undistributedReceipts) + Number(summary.needsAttention.openApprovals) + Number(summary.needsAttention.disputedVendors)} items</h2>
          <ul>
            <li><span>01</span>{summary.needsAttention.undistributedReceipts} receipts not fully distributed</li>
            <li><span>02</span>{summary.needsAttention.openApprovals} approvals awaiting review</li>
            <li><span>03</span>{summary.needsAttention.disputedVendors} disputed vendors</li>
          </ul>
        </article>
      </section>

      <section className="panel activity-panel">
        <div className="panel-heading"><div><p className="eyebrow">Recent activity</p><h2>What changed</h2></div></div>
        {!summary.recentActivity.length ? <p className="empty-state">No activity yet. New entries will appear here.</p> : summary.recentActivity.map((activity) => (
          <div className="activity-row" key={activity.id}><span className="activity-dot" /><div><strong>{activity.action.replaceAll("_", " ").toLowerCase()} · {activity.entity}</strong><small>{new Intl.DateTimeFormat("en-IN", { dateStyle: "medium", timeStyle: "short" }).format(new Date(activity.timestamp))}</small></div></div>
        ))}
      </section>
    </main>
  );
}

function Vendors() {
  const [vendors, setVendors] = useState<Vendor[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  useEffect(() => { api("/api/vendors").then((data) => setVendors(data.items)).catch((caught) => setError(caught instanceof Error ? caught.message : "Unable to load vendors")).finally(() => setLoading(false)); }, []);
  if (loading) return <main><div className="panel skeleton-card" /></main>;
  if (error) return <main><section className="panel error-state" role="alert"><h2>Could not load vendors</h2><p>{error}</p></section></main>;
  return (
    <main>
      <div className="page-heading"><div><p className="eyebrow">Counterparties</p><h1>Vendors</h1></div><a className="primary-button" href="#exchange"><Plus size={18} /> New exchange</a></div>
      {!vendors.length ? <section className="panel empty-state">No vendors yet. Create the first exchange to begin.</section> : <section className="vendor-grid">{vendors.map((vendor) => <a className="vendor-card" href={`#vendor/${vendor.id}`} key={vendor.id}><div className="vendor-card-head"><span className={`status-chip ${vendor.status.toLowerCase()}`}>{vendor.status}</span><small>•••• {vendor.accountNoLast4}</small></div><h2>{vendor.name}</h2><p>{vendor.statusText}</p><span className="text-button">Open ledger →</span></a>)}</section>}
    </main>
  );
}

function VendorLedger({ id }: { id: string }) {
  const [ledger, setLedger] = useState<any>();
  const [error, setError] = useState("");
  useEffect(() => { api(`/api/vendors/${id}/ledger`).then(setLedger).catch((caught) => setError(caught instanceof Error ? caught.message : "Unable to load ledger")); }, [id]);
  if (error) return <main><section className="panel error-state"><h2>Could not load vendor ledger</h2><p>{error}</p></section></main>;
  if (!ledger) return <main><div className="panel skeleton-card" /></main>;
  return (
    <main>
      <div className="page-heading"><div><p className="eyebrow">Vendor ledger</p><h1>{ledger.vendor.name}</h1></div><a className="primary-button" href="#exchange">New exchange</a></div>
      <section className="panel">
        <div className="ledger-balance"><span>Running balance</span><strong>{ledger.vendor.statusText}</strong></div>
        {!ledger.lines.length ? <p className="empty-state">No ledger entries yet.</p> : <div className="ledger-table">{ledger.lines.map((line: any) => <div className="ledger-row" key={line.id}><div><strong>{line.type === "TRANSFER" ? "Bank transfer" : "Cash receipt"}</strong><small>{new Date(line.date).toLocaleDateString("en-IN")}</small></div><span>{line.isReversal ? "Reversal" : line.state}</span><strong>{rupees(line.amountPaise)}</strong><strong>{describeRunning(line.runningPaise)}</strong></div>)}</div>}
      </section>
    </main>
  );
}

function describeRunning(paise: string) {
  const net = BigInt(paise);
  if (net < 0n) return `Vendor owes us ${rupees(paise.replace("-", "") )}`;
  if (net > 0n) return `We owe vendor ${rupees(paise)}`;
  return "Settled";
}

function ExchangeForm() {
  const [vendors, setVendors] = useState<Vendor[]>([]);
  const [custodies, setCustodies] = useState<{ id: string; name: string }[]>([]);
  const [vendorId, setVendorId] = useState("");
  const [bankAccountId, setBankAccountId] = useState("");
  const [date, setDate] = useState(new Date().toISOString().slice(0, 10));
  const [amount, setAmount] = useState("");
  const [utr, setUtr] = useState("");
  const [purpose, setPurpose] = useState("Site expenses");
  const [received, setReceived] = useState("");
  const [office, setOffice] = useState("");
  const [home, setHome] = useState("");
  const [receivedBy, setReceivedBy] = useState("Accounts");
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  useEffect(() => { api("/api/vendors").then((data) => setVendors(data.items)).catch(() => setVendors([])); api("/api/custody").then((data) => setCustodies(data.items)).catch(() => setCustodies([])); }, []);

  const receiptPaise = Number(received || 0) * 100;
  const splitPaise = (Number(office || 0) + Number(home || 0)) * 100;
  const splitMatches = receiptPaise > 0 && splitPaise === receiptPaise;
  const cashWarning = receiptPaise >= 2000000;

  async function submit(event: FormEvent) {
    event.preventDefault();
    setError("");
    setMessage("");
    if (!vendorId || !bankAccountId || !amount || !utr) {
      setError("Vendor, bank account, amount and UTR are required.");
      return;
    }
    if (receiptPaise > 0 && !splitMatches) {
      setError("The Office and Home distribution split must equal the cash received.");
      return;
    }
    try {
      await api("/api/transfers", {
        method: "POST",
        body: JSON.stringify({
          vendorId,
          date,
          amountPaise: Number(amount) * 100,
          utr,
          bankAccountId,
          purpose,
          idempotencyKey: crypto.randomUUID(),
        }),
      });
      if (receiptPaise > 0) {
        const officeAccount = custodies.find((custody) => custody.name === "Office Cash Box");
        const homeAccount = custodies.find((custody) => custody.name === "Home Custody");
        const distributions = [
          ...(officeAccount && Number(office) > 0 ? [{ custodyId: officeAccount.id, amountPaise: Number(office) * 100, handedTo: "Office Custodian" }] : []),
          ...(homeAccount && Number(home) > 0 ? [{ custodyId: homeAccount.id, amountPaise: Number(home) * 100, handedTo: "Owner" }] : []),
        ];
        await api("/api/receipts", {
          method: "POST",
          body: JSON.stringify({
            vendorId,
            date,
            amountPaise: receiptPaise,
            receivedBy,
            purpose,
            idempotencyKey: crypto.randomUUID(),
            distributions,
          }),
        });
      }
      setMessage("Exchange saved successfully.");
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Unable to save exchange");
    }
  }

  return (
    <main>
      <div className="page-heading"><div><p className="eyebrow">Fast entry</p><h1>New exchange</h1></div></div>
      <section className="panel exchange-form">
        {error && <div className="error-box" role="alert">{error}</div>}
        {message && <div className="success-box" role="status">{message}</div>}
        {cashWarning && <div className="warning-box">Cash receipt of ₹20,000 or more is on the high-cash-compliance list. Confirm current Section 269ST limits with your CA.</div>}
        <form onSubmit={submit}>
          <div className="form-grid">
            <label>Vendor<select value={vendorId} onChange={(event) => setVendorId(event.target.value)} required><option value="">Select vendor</option>{vendors.map((vendor) => <option value={vendor.id} key={vendor.id}>{vendor.name}</option>)}</select></label>
            <label>Bank account ID<input value={bankAccountId} onChange={(event) => setBankAccountId(event.target.value)} placeholder="Use a configured account ID" required /></label>
            <label>Date<input type="date" value={date} onChange={(event) => setDate(event.target.value)} required /></label>
            <label>Transfer amount (₹)<input type="number" min="1" step="1" value={amount} onChange={(event) => setAmount(event.target.value)} required /></label>
            <label>UTR / reference<input value={utr} onChange={(event) => setUtr(event.target.value)} required /></label>
            <label>Purpose<select value={purpose} onChange={(event) => setPurpose(event.target.value)}><option>Site expenses</option><option>Wages</option><option>Petty purchases</option></select></label>
          </div>
          <hr />
          <p className="eyebrow">Cash received, if received now</p>
          <div className="form-grid">
            <label>Cash received (₹)<input type="number" min="0" step="1" value={received} onChange={(event) => setReceived(event.target.value)} /></label>
            <label>Received by<input value={receivedBy} onChange={(event) => setReceivedBy(event.target.value)} /></label>
            <label>Office distribution (₹)<input type="number" min="0" step="1" value={office} onChange={(event) => setOffice(event.target.value)} /></label>
            <label>Home distribution (₹)<input type="number" min="0" step="1" value={home} onChange={(event) => setHome(event.target.value)} /></label>
          </div>
          {receiptPaise > 0 && <div className={`split-check ${splitMatches ? "match" : "mismatch"}`}>{splitMatches ? "Distribution matches exactly" : `Remainder / mismatch: ${rupees(String(receiptPaise - splitPaise))}`}</div>}
          <button className="primary-button" type="submit" disabled={receiptPaise > 0 && !splitMatches}>Save exchange</button>
        </form>
      </section>
    </main>
  );
}

function App() {
  const [route, setRoute] = useState(location.hash.slice(1) || "dashboard");
  const [authenticated, setAuthenticated] = useState<boolean | null>(null);

  useEffect(() => {
    const onHash = () => setRoute(location.hash.slice(1) || "dashboard");
    window.addEventListener("hashchange", onHash);
    api("/api/dashboard/summary")
      .then(() => setAuthenticated(true))
      .catch(() => setAuthenticated(false));
    return () => window.removeEventListener("hashchange", onHash);
  }, []);

  if (authenticated === null) return <main><div className="panel skeleton-card" /></main>;
  if (!authenticated) return <Login onAuthenticated={() => setAuthenticated(true)} />;

  const vendorMatch = route.match(/^vendor\/(.+)$/);
  let content;
  if (route === "vendors") content = <Vendors />;
  else if (route === "exchange") content = <ExchangeForm />;
  else if (vendorMatch) content = <VendorLedger id={vendorMatch[1]} />;
  else content = <Dashboard />;

  return (
    <div className="app-shell">
      <div className="utility-bar"><span>Swift Strips • Production ledger</span><button className="logout-button" onClick={async () => { await api("/api/auth/logout", { method: "POST" }); setAuthenticated(false); }}>Logout</button></div>
      <header className="top-header">
        <a className="brand" href="#dashboard"><span className="brand-mark">SS</span><span><strong>Swift Cash Ledger</strong><small>Swift Strips India Pvt. Ltd.</small></span></a>
        <nav aria-label="Primary navigation"><a className={route === "dashboard" ? "active" : ""} href="#dashboard">Dashboard</a><a className={route === "vendors" || route.startsWith("vendor/") ? "active" : ""} href="#vendors">Vendors</a><a className={route === "exchange" ? "active" : ""} href="#exchange">Exchanges</a><a href="#custody">Cash Register</a><a href="#custody">Custody</a></nav>
        <a className="primary-button" href="#exchange"><Plus size={18} /> New exchange</a>
      </header>
      {content}
    </div>
  );
}

export default App;
