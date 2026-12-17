import { useCallback, useEffect, useState } from "react";
import type { FormEvent } from "react";
import {
  ArrowDownLeft, ArrowLeftRight, ArrowUpRight, Bell, Building2, CalendarDays,
  ChevronDown, CircleDollarSign, ClipboardCheck, Command, Copy, FileClock, FileText, Home,
  KeyRound, LayoutDashboard, LogOut, Menu, Moon, MoreHorizontal, Plus, Search, Settings,
  ShieldCheck, Sun, Users, Wallet, X,
} from "lucide-react";
import {
  Area, AreaChart, CartesianGrid, Cell, Legend, Pie, PieChart, ResponsiveContainer,
  Tooltip, XAxis, YAxis,
} from "recharts";

type Summary = {
  asOf: string;
  vendorsOweUsPaise: string;
  weOweVendorsPaise: string;
  officePaise: string;
  homePaise: string;
  unallocatedPaise: string;
  exchangesThisMonth: string;
  vendorPositions: Array<{ id: string; name: string; netPaise: string; label: string; pendingDays: number }>;
  needsAttention: { undistributedReceipts: string; openApprovals: string; disputedVendors: string; missingProofs: string; backdatedEntries: string; dayNotClosed: string };
  recentActivity: Array<{ id: string; action: string; entity: string; entityId: string | null; timestamp: string; actorName?: string | null; actorEmail?: string | null }>;
  oldestPendingBalanceDays: number;
  trends: Array<{ month: string; transfersPaise: string; receiptsPaise: string }>;
  cashDestinations: Array<{ name: string; balancePaise: string }>;
  recentExchanges: Array<{ id: string; date: string; vendorId: string; vendorName: string; type: string; amountPaise: string; state: string; reference: string }>;
};

type Vendor = { id: string; name: string; phone: string | null; status: string; accountNoLast4: string | null; netPaise: string; openingPaise?: string; statusText: string; pendingDays?: number };
type ManagedUser = { id: string; email: string; name: string; role: "OWNER" | "CEO" | "ACCOUNTS"; active: boolean; totpEnabled: boolean; createdAt: string };
type UserRole = ManagedUser["role"];
type DateFilter = { from: string; to: string; label: string };
type AuditEntry = {
  id: string;
  action: string;
  entity: string;
  entityId: string | null;
  beforeJson: string | null;
  afterJson: string | null;
  ip: string | null;
  timestamp: string;
  userId: string | null;
  actorName: string | null;
  actorEmail: string | null;
  actorRole: string | null;
};
type AuditResponse = {
  items: AuditEntry[];
  page: number;
  pageSize: number;
  total: number;
  totalPages: number;
  filters: { actions: string[]; entities: string[] };
};

const indian = new Intl.NumberFormat("en-IN", { style: "currency", currency: "INR", maximumFractionDigits: 0 });
const rupees = (paise: string) => indian.format(Number(paise) / 100);

function amountToPaise(value: string): number {
  if (!/^\d+(?:\.\d{1,2})?$/.test(value)) throw new Error("Enter an amount with up to two decimal places.");
  const [whole, fraction = ""] = value.split(".");
  const paise = BigInt(whole) * 100n + BigInt(fraction.padEnd(2, "0"));
  if (paise > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error("Amount is too large.");
  return Number(paise);
}

function balanceLabel(paise: string): string {
  const balance = BigInt(paise);
  if (balance < 0n) return `Vendor owes you ${rupees((-balance).toString())}`;
  if (balance > 0n) return `You owe vendor ${rupees(balance.toString())}`;
  return "Settled";
}

function dateInputValue(date: Date) {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

function indiaDateInputValue(date: Date) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Kolkata",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(date);
  const part = (type: Intl.DateTimeFormatPartTypes) => parts.find((value) => value.type === type)?.value ?? "";
  return `${part("year")}-${part("month")}-${part("day")}`;
}

function getDateFilter(label: "This month" | "Last month" | "Last 90 days", today = new Date()): DateFilter {
  const end = new Date(today.getFullYear(), today.getMonth(), today.getDate());
  if (label === "This month") return { from: dateInputValue(new Date(end.getFullYear(), end.getMonth(), 1)), to: dateInputValue(end), label };
  if (label === "Last month") return {
    from: dateInputValue(new Date(end.getFullYear(), end.getMonth() - 1, 1)),
    to: dateInputValue(new Date(end.getFullYear(), end.getMonth(), 0)),
    label,
  };
  const from = new Date(end);
  from.setDate(from.getDate() - 89);
  return { from: dateInputValue(from), to: dateInputValue(end), label };
}

async function api(path: string, options?: RequestInit) {
  const isFormData = options?.body instanceof FormData;
  const response = await fetch(path, { ...options, cache: "no-store", headers: isFormData ? options?.headers : { "Content-Type": "application/json", ...options?.headers }, credentials: "include" });
  if (!response.ok) {
    let message = "Request failed";
    let details: string[] | undefined;
    try {
      const body = await response.json();
      message = body.error ?? message;
      if (Array.isArray(body.dependents) && body.dependents.length) {
        const dependentIds = body.dependents.map(String);
        details = dependentIds;
        message = `${message}. Blocking entries: ${dependentIds.join(", ")}`;
      }
    } catch { message = await response.text(); }
    const error = new Error(message) as Error & { status: number; details?: string[] };
    error.status = response.status;
    error.details = details;
    throw error;
  }
  return response.json();
}

function DateRangeControl({ value, onChange }: { value: DateFilter; onChange: (value: DateFilter) => void }) {
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState({ from: value.from, to: value.to });
  const presets = ["This month", "Last month", "Last 90 days"] as const;
  const canApply = Boolean(draft.from && draft.to && draft.from <= draft.to);

  function toggle() {
    setDraft({ from: value.from, to: value.to });
    setOpen((current) => !current);
  }

  return (
    <div className="date-range-control">
      <button className="secondary-button date-range-button" type="button" aria-expanded={open} onClick={toggle}>
        <CalendarDays size={16} /><span>{value.label}</span><ChevronDown size={14} />
      </button>
      {open && <section className="date-range-popover" role="dialog" aria-label="Filter dashboard activity by date">
        <strong>Activity period</strong>
        <div className="date-range-presets">{presets.map((preset) => <button type="button" key={preset} onClick={() => { onChange(getDateFilter(preset)); setOpen(false); }}>{preset}</button>)}</div>
        <div className="date-range-fields">
          <label>From<input type="date" value={draft.from} max={draft.to || undefined} onChange={(event) => setDraft((current) => ({ ...current, from: event.target.value }))} /></label>
          <label>To<input type="date" value={draft.to} min={draft.from || undefined} onChange={(event) => setDraft((current) => ({ ...current, to: event.target.value }))} /></label>
        </div>
        <button className="primary-button" type="button" disabled={!canApply} onClick={() => { onChange({ ...draft, label: "Custom range" }); setOpen(false); }}>Apply dates</button>
      </section>}
    </div>
  );
}

function PanelTitle({ eyebrow, title, action, href }: { eyebrow: string; title: string; action?: string; href?: string }) {
  return <div className="panel-heading"><div><p className="eyebrow">{eyebrow}</p><h2>{title}</h2></div>{action && (href ? <a className="text-button" href={href}>{action} <ArrowUpRight size={14} /></a> : <button className="text-button">{action}<ChevronDown size={14} /></button>)}</div>;
}

function EmptyState({ title, detail, action, href, onAction }: { title: string; detail: string; action?: string; href?: string; onAction?: () => void }) {
  return <div className="empty-state-block"><span><FileText size={18} /></span><strong>{title}</strong><p>{detail}</p>{action && href && <a className="text-button" href={href}>{action} <ArrowUpRight size={14} /></a>}{action && !href && onAction && <button className="text-button" type="button" onClick={onAction}>{action} <ArrowUpRight size={14} /></button>}</div>;
}

function relativeTime(timestamp: string) {
  const minutes = Math.max(0, Math.floor((Date.now() - new Date(timestamp).getTime()) / 60000));
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  return `${Math.floor(hours / 24)}d ago`;
}

function formatAuditAction(action: string) {
  return action.toLowerCase().split("_").map((word) => word.charAt(0).toUpperCase() + word.slice(1)).join(" ");
}

function actorInitials(name?: string | null, email?: string | null) {
  const label = name?.trim() || email?.trim() || "System";
  const words = label.split(/[\s@._-]+/).filter(Boolean);
  return (words.length > 1 ? `${words[0][0]}${words[1][0]}` : label.slice(0, 2)).toUpperCase();
}

function prettyAuditJson(value: string | null) {
  if (!value) return "No details recorded";
  try {
    return JSON.stringify(JSON.parse(value), null, 2);
  } catch {
    return value;
  }
}

function createInitialPassword() {
  const bytes = crypto.getRandomValues(new Uint8Array(24));
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function Dashboard({ dateFilter, onDateFilterChange }: { dateFilter: DateFilter; onDateFilterChange: (value: DateFilter) => void }) {
  const [summary, setSummary] = useState<Summary>();
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [vendorSearch, setVendorSearch] = useState("");
  const [showAllVendors, setShowAllVendors] = useState(false);

  useEffect(() => {
    let active = true;
    const query = new URLSearchParams({ from: dateFilter.from, to: dateFilter.to });
    api(`/api/dashboard/summary?${query}`)
      .then((data) => { if (active) { setSummary(data); setError(""); } })
      .catch((caught) => { if (active) setError(caught instanceof Error ? caught.message : "Unable to load dashboard"); })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [dateFilter.from, dateFilter.to]);

  if (loading) return <main><div className="kpi-grid"><div className="skeleton-card" /><div className="skeleton-card" /><div className="skeleton-card" /></div></main>;
  if (error) return <main><section className="panel error-state" role="alert"><p className="eyebrow">Dashboard unavailable</p><h2>Could not load ledger totals</h2><p>{error}</p><button className="secondary-button" onClick={() => window.location.reload()}>Try again</button></section></main>;
  if (!summary) return null;

  const cards = [
    { label: "Office cash", value: rupees(summary.officePaise), icon: <ShieldCheck />, tone: "blue", href: "#cash" },
    { label: "Home custody", value: rupees(summary.homePaise), icon: <Home />, tone: "amber", href: "#custody" },
    { label: "Unallocated cash", value: rupees(summary.unallocatedPaise), icon: <CircleDollarSign />, tone: "amber", href: "#cash" },
    { label: "Exchanges this period", value: summary.exchangesThisMonth, icon: <ArrowLeftRight />, tone: "blue", href: "#exchanges" },
  ];
  const vendorPositions = summary.vendorPositions.filter((vendor) => vendor.name.toLowerCase().includes(vendorSearch.toLowerCase()));
  const vendorsToShow = showAllVendors ? vendorPositions : vendorPositions.slice(0, 10);
  const oweUs = BigInt(summary.vendorsOweUsPaise);
  const weOwe = BigInt(summary.weOweVendorsPaise);
  const exposureTotal = oweUs + weOwe;
  const oweUsShare = exposureTotal === 0n ? 50 : Number(oweUs * 100n / exposureTotal);
  const cashTotal = summary.cashDestinations.reduce((total, item) => total + BigInt(item.balancePaise), 0n);
  const chartData = summary.trends.map((item) => ({
    month: new Intl.DateTimeFormat("en-IN", { month: "short" }).format(new Date(`${item.month}-01T12:00:00`)),
    transfers: Number(item.transfersPaise) / 100,
    receipts: Number(item.receiptsPaise) / 100,
  }));
  const topAlerts = [
    { label: "Undistributed receipts", count: summary.needsAttention.undistributedReceipts, href: "#cash", tone: "amber" },
    { label: "Approvals waiting", count: summary.needsAttention.openApprovals, href: "#approvals", tone: "blue" },
    { label: "Oldest pending balance", count: `${summary.oldestPendingBalanceDays} days`, href: "#vendors", tone: "red", active: summary.oldestPendingBalanceDays > 0 },
    { label: "Missing proofs", count: summary.needsAttention.missingProofs, href: "#exchanges", tone: "amber" },
    { label: "Back-dated entries", count: summary.needsAttention.backdatedEntries, href: "#audit", tone: "blue" },
    { label: "Day not closed", count: summary.needsAttention.dayNotClosed, href: "#day-close", tone: "red" },
  ];

  return (
    <main className="workspace-main dashboard-page">
      <header className="page-heading dashboard-heading">
        <div className="dashboard-heading-copy"><div className="dashboard-brand-lockup"><img className="dashboard-company-logo" src="/swift_logo.png" alt="" /><p className="dashboard-company-name">Swift Strips India Private Limited</p></div><h1>Ledger overview</h1><p>{new Intl.DateTimeFormat("en-IN", { dateStyle: "full" }).format(new Date(summary.asOf))} · Live balances · Activity: {dateFilter.label}</p></div>
        <div className="page-actions"><DateRangeControl value={dateFilter} onChange={onDateFilterChange} /><button className="secondary-button" type="button" onClick={() => window.print()}><FileText size={16} /> Export</button></div>
      </header>

      <section className="position-bar">
        <a href="#vendors" className="position-stat owes-us-stat"><span>Vendors owe us</span><strong>{rupees(summary.vendorsOweUsPaise)}</strong></a>
        <a href="#vendors" className="position-stat we-owe-stat"><span>We owe vendors</span><strong>{rupees(summary.weOweVendorsPaise)}</strong></a>
        <div className="position-net"><span>Net position</span><strong>{oweUs === weOwe ? "Settled overall" : oweUs > weOwe ? `Net vendor dues ${rupees((oweUs - weOwe).toString())}` : `Net payable ${rupees((weOwe - oweUs).toString())}`}</strong></div>
        <div className="position-split" aria-label={`Vendors owe us share ${oweUsShare} percent`}><span style={{ width: `${oweUsShare}%` }} /></div>
      </section>
      <section className="kpi-grid dashboard-kpis" aria-label="Cash ledger key metrics">
        {cards.map((card) => (
          <a className={`kpi-card ${card.tone}`} href={card.href} key={card.label}>
            <div className="kpi-card-top"><div className="kpi-icon">{card.icon}</div><MoreHorizontal size={18} /></div>
            <p>{card.label}</p><strong>{card.value}</strong><small>As of {new Date(summary.asOf).toLocaleTimeString("en-IN", { hour: "2-digit", minute: "2-digit" })}</small>
          </a>
        ))}
      </section>

      <section className="dashboard-grid">
        <article className="panel vendor-balance-panel">
          <div className="panel-heading">
            <div><p className="eyebrow">Ledgers</p><h2>Vendor balances</h2></div>
            <div className="panel-actions"><label className="inline-search"><Search size={15} /><input value={vendorSearch} onChange={(event) => setVendorSearch(event.target.value)} placeholder="Search vendors" /></label><button className="text-button" onClick={() => setShowAllVendors((current) => !current)}>{showAllVendors ? "Top 10" : "All"}</button></div>
          </div>
          {!vendorsToShow.length ? <EmptyState title="No vendor records in this ledger" detail="Add a vendor or ask your administrator to import the vendor master to see balances here." action="Add a vendor" href="#vendors" /> : (
            <div className="diverging-list">
              {vendorsToShow.map((vendor) => {
                const net = BigInt(vendor.netPaise);
                const max = vendorsToShow.reduce((largest, item) => {
                  const amount = BigInt(item.netPaise);
                  return amount < 0n ? (amount * -1n > largest ? amount * -1n : largest) : amount > largest ? amount : largest;
                }, 1n);
                const width = net === 0n ? 0 : Math.max(4, Number((net < 0n ? net * -1n : net) * 100n / max));
                return <a className="diverging-row" href={`#vendor/${vendor.id}`} key={vendor.id}>
                  <span className="diverging-name">{vendor.name}</span>
                  <span className="diverging-track"><span className={`diverging-fill ${net > 0n ? "negative" : "positive"}`} style={{ width: `${width / 2}%` }} /></span>
                  <strong className="diverging-value">{vendor.label}</strong>
                  <small>{vendor.pendingDays ? `${vendor.pendingDays}d` : "—"}</small>
                </a>;
              })}
            </div>
          )}
          <a className="panel-footer-link" href="#vendors">View all vendors <ArrowUpRight size={14} /></a>
        </article>

        <article className="panel attention-panel">
          <div className="panel-heading"><div><p className="eyebrow">Control center</p><h2>Needs attention</h2></div><span className="count-badge">{topAlerts.filter((item) => item.active ?? Number(item.count) > 0).length}</span></div>
          <div className="attention-list">
            {topAlerts.map((item) => {
              const active = item.active ?? Number(item.count) > 0;
              return <a href={item.href} className={`attention-row ${active ? "is-active" : ""}`} key={item.label}><span className={`attention-dot ${item.tone}`} /><span>{item.label}</span><strong>{item.count}</strong><ArrowUpRight size={14} /></a>;
            })}
          </div>
        </article>
      </section>

      <section className="dashboard-grid chart-row">
        <article className="panel chart-panel transfer-chart-panel">
          <PanelTitle eyebrow="Cash movement" title="Transfers vs receipts" action="Last 6 months" />
          {!chartData.some((item) => item.transfers || item.receipts) ? <EmptyState title="No transfer or receipt activity" detail="New ledger entries will populate this chart." /> : (
            <div className="chart-area" role="img" aria-label="Area chart of transfers sent and cash receipts by month">
              <ResponsiveContainer width="100%" height="100%">
                <AreaChart data={chartData} margin={{ top: 10, right: 10, bottom: 0, left: 0 }}>
                  <defs><linearGradient id="transferFill" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stopColor="#0055ff" stopOpacity={0.22} /><stop offset="95%" stopColor="#0055ff" stopOpacity={0} /></linearGradient><linearGradient id="receiptFill" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stopColor="#14834b" stopOpacity={0.2} /><stop offset="95%" stopColor="#14834b" stopOpacity={0} /></linearGradient></defs>
                  <CartesianGrid strokeDasharray="3 3" vertical={false} stroke="var(--chart-grid)" />
                  <XAxis dataKey="month" tickLine={false} axisLine={false} tick={{ fill: "var(--chart-label)", fontSize: 12 }} />
                  <YAxis tickLine={false} axisLine={false} tick={{ fill: "var(--chart-label)", fontSize: 11 }} tickFormatter={(value: number) => value === 0 ? "0" : `₹${new Intl.NumberFormat("en-IN", { notation: "compact", maximumFractionDigits: 1 }).format(value)}`} />
                  <Tooltip formatter={(value) => [indian.format(Number(value)), ""]} contentStyle={{ borderRadius: 10, border: "1px solid var(--border)" }} />
                  <Legend />
                  <Area type="monotone" dataKey="transfers" name="Transfers sent" stroke="#0055ff" strokeWidth={2} fill="url(#transferFill)" />
                  <Area type="monotone" dataKey="receipts" name="Cash received" stroke="#14834b" strokeWidth={2} fill="url(#receiptFill)" />
                </AreaChart>
              </ResponsiveContainer>
            </div>
          )}
        </article>
        <article className="panel chart-panel destination-chart-panel">
          <PanelTitle eyebrow="Cash register" title="Custody balances" action="Open custody" href="#custody" />
          {!summary.cashDestinations.length || cashTotal === 0n ? <EmptyState title="No cash assigned to custody" detail="Acknowledged distributions appear here." action="Open cash register" href="#cash" /> : (
            <>
              <div className="donut-wrap" role="img" aria-label="Donut chart showing cash balances by custody account">
                <ResponsiveContainer width="100%" height="100%"><PieChart><Pie data={summary.cashDestinations.map((item) => ({ name: item.name, value: Number(item.balancePaise) / 100 }))} dataKey="value" nameKey="name" innerRadius="62%" outerRadius="84%" paddingAngle={3} stroke="none">{summary.cashDestinations.map((item, index) => <Cell key={item.name} fill={["#0055ff", "#14834b", "#d18a15", "#7357d5"][index % 4]} />)}</Pie><Tooltip formatter={(value) => indian.format(Number(value))} /></PieChart></ResponsiveContainer>
                <div className="donut-center"><small>Total in custody</small><strong>{rupees(cashTotal.toString())}</strong></div>
              </div>
              <div className="donut-legend">{summary.cashDestinations.map((item, index) => <div key={item.name}><i style={{ background: ["#0055ff", "#14834b", "#d18a15", "#7357d5"][index % 4] }} /><span>{item.name}</span><strong>{rupees(item.balancePaise)}</strong></div>)}</div>
            </>
          )}
        </article>
      </section>

      <section className="dashboard-grid lower-row">
        <article className="panel table-panel">
          <PanelTitle eyebrow="Latest ledger entries" title="Recent exchanges" action="View all" href="#exchanges" />
          {!summary.recentExchanges.length ? <EmptyState title="No exchanges yet" detail="The first transfer or receipt will show up here." action="New exchange" href="#exchange" /> : (
            <div className="recent-table">
              <div className="recent-table-head"><span>Date</span><span>Vendor</span><span>Type</span><span>Amount</span><span>Status</span></div>
              {summary.recentExchanges.map((entry) => <a className="recent-table-row" href={`#vendor/${entry.vendorId}`} key={entry.id}><span>{new Date(entry.date).toLocaleDateString("en-IN", { day: "2-digit", month: "short" })}</span><strong>{entry.vendorName}</strong><span className={`entry-type ${entry.type.toLowerCase()}`}>{entry.type === "Transfer" ? <ArrowUpRight size={13} /> : <ArrowDownLeft size={13} />}{entry.type}</span><strong className="amount-cell">{rupees(entry.amountPaise)}</strong><span className="status-pill">{entry.state.replaceAll("_", " ").toLowerCase()}</span></a>)}
            </div>
          )}
        </article>
        <article className="panel feed-panel">
          <PanelTitle eyebrow="Latest recorded actions" title="Audit trail" action="View all" href="#audit" />
          {!summary.recentActivity.length ? <EmptyState title="No recent activity" detail="Recorded financial and account actions will appear here." /> : <div className="feed-list">{summary.recentActivity.slice(0, 6).map((activity) => {
            const actor = activity.actorName || activity.actorEmail || "System";
            return <div className="feed-item" key={activity.id}>
              <span className="feed-avatar" aria-hidden="true">{actorInitials(activity.actorName, activity.actorEmail)}</span>
              <div className="feed-copy"><strong>{formatAuditAction(activity.action)}</strong><small>{actor} · {activity.entity}{activity.entityId ? ` #${activity.entityId}` : ""}</small></div>
              <time dateTime={activity.timestamp} title={new Date(activity.timestamp).toLocaleString()}>{relativeTime(activity.timestamp)}</time>
            </div>;
          })}</div>}
        </article>
      </section>
    </main>
  );
}

function Vendors({ userRole }: { userRole?: UserRole }) {
  const [vendors, setVendors] = useState<Vendor[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState("All vendors");
  const [addOpen, setAddOpen] = useState(false);
  const [vendorForm, setVendorForm] = useState({ name: "", phone: "", bankHolder: "", bankName: "", accountNo: "", ifsc: "", gstinPan: "" });
  const [openingOpen, setOpeningOpen] = useState(false);
  const [openingForm, setOpeningForm] = useState({ direction: "TO_TAKE", amount: "", asOfDate: dateInputValue(new Date()), note: "" });
  const [recordOpen, setRecordOpen] = useState(false);
  const [newVendorFromOpening, setNewVendorFromOpening] = useState(false);
  const [newlyCreatedVendorId, setNewlyCreatedVendorId] = useState("");
  const [saving, setSaving] = useState(false);
  const [success, setSuccess] = useState("");
  const [view, setView] = useState<"table" | "grid">("table");

  async function loadVendors() {
    try { setLoading(true); setError(""); setVendors((await api("/api/vendors")).items); }
    catch (caught) { setError(caught instanceof Error ? caught.message : "Unable to load vendors"); }
    finally { setLoading(false); }
  }
  useEffect(() => { void loadVendors(); }, []);

  const visible = vendors.filter((vendor) => {
    const net = BigInt(vendor.netPaise);
    const matchesText = `${vendor.name} ${vendor.phone ?? ""}`.toLowerCase().includes(query.toLowerCase());
    const matchesFilter = filter === "All vendors"
      || (filter === "Owes us" && net < 0n)
      || (filter === "We owe" && net > 0n)
      || (filter === "Settled" && net === 0n)
      || (filter === "Disputed" && vendor.status === "DISPUTED");
    return matchesText && matchesFilter;
  }).sort((a, b) => {
    if (filter === "Owes us") return BigInt(a.netPaise) < BigInt(b.netPaise) ? -1 : 1;
    if (filter === "We owe") return BigInt(a.netPaise) > BigInt(b.netPaise) ? -1 : 1;
    return a.name.localeCompare(b.name);
  });

  async function createVendor(event: FormEvent) {
    event.preventDefault();
    setSaving(true);
    setError("");
    setSuccess("");
    try {
      const opening = openingForm.amount.trim() ? {
        direction: openingForm.direction,
        amountPaise: amountToPaise(openingForm.amount),
        asOfDate: openingForm.asOfDate,
        note: openingForm.note || undefined,
      } : undefined;
      const created = await api("/api/vendors", { method: "POST", body: JSON.stringify({ ...vendorForm, opening, idempotencyKey: crypto.randomUUID() }) });
      setVendorForm({ name: "", phone: "", bankHolder: "", bankName: "", accountNo: "", ifsc: "", gstinPan: "" });
      setOpeningForm({ direction: "TO_TAKE", amount: "", asOfDate: dateInputValue(new Date()), note: "" });
      setOpeningOpen(false);
      setAddOpen(false);
      setSuccess("Vendor added.");
      if (newVendorFromOpening) {
        setNewlyCreatedVendorId(created.id);
        setNewVendorFromOpening(false);
        setRecordOpen(true);
      }
      await loadVendors();
    } catch (caught) { setError(caught instanceof Error ? caught.message : "Unable to add vendor"); }
    finally { setSaving(false); }
  }

  return (
    <main className="workspace-main">
      <header className="page-heading"><div><p className="eyebrow">Vendor master</p><h1>Vendors</h1><p>{loading ? "Loading connected ledger…" : `${vendors.length} vendor records · balances from posted entries`}</p></div><div className="page-actions">{userRole !== "CEO" && <button className="secondary-button" type="button" onClick={() => setRecordOpen(true)}>Record Vendor Transaction</button>}<button className="primary-button" type="button" onClick={() => { setNewVendorFromOpening(false); setAddOpen((open) => !open); }}><Plus size={17} /> Add vendor</button></div></header>
      {error && <div className="inline-error" role="alert">{error}<button onClick={() => void loadVendors()}>Retry</button></div>}
      {success && <div className="inline-success" role="status">{success}</div>}
      {addOpen && <section className="panel add-vendor-panel"><div className="panel-heading"><h2>Add vendor</h2><button className="icon-button" type="button" aria-label="Close form" onClick={() => { setAddOpen(false); setNewVendorFromOpening(false); }}><X size={18} /></button></div><form className="vendor-create-form" onSubmit={createVendor}>{([
        ["name", "Vendor name"], ["phone", "Phone"], ["bankHolder", "Account holder"], ["bankName", "Bank name"], ["accountNo", "Account number"], ["ifsc", "IFSC"], ["gstinPan", "GSTIN / PAN"],
      ] as const).map(([field, label]) => <label key={field}>{label}{field !== "name" && <span className="field-optional" aria-hidden="true">Optional</span>}<input required={field === "name"} value={vendorForm[field]} onChange={(event) => setVendorForm({ ...vendorForm, [field]: event.target.value })} /></label>)}
        {userRole !== "CEO" && <section className="opening-form-section"><button type="button" className="text-button" onClick={() => setOpeningOpen((open) => !open)}><span className="eyebrow">Opening balance</span>{openingOpen ? "Collapse" : "Add optional opening"}</button>{openingOpen && <div className="opening-grid"><div className="opening-direction"><button type="button" className={openingForm.direction === "TO_TAKE" ? "selected" : ""} onClick={() => setOpeningForm({ ...openingForm, direction: "TO_TAKE" })}><strong>To Take (+)</strong><small>Vendor owes you before entries</small></button><button type="button" className={openingForm.direction === "TO_PAY" ? "selected" : ""} onClick={() => setOpeningForm({ ...openingForm, direction: "TO_PAY" })}><strong>To Pay (−)</strong><small>You owe vendor before entries</small></button></div><label>Amount (₹)<input type="number" min="0" step="0.01" placeholder="e.g. 5000" value={openingForm.amount} onChange={(event) => setOpeningForm({ ...openingForm, amount: event.target.value })} /></label><label>As-of date<input type="date" max={dateInputValue(new Date())} value={openingForm.asOfDate} onChange={(event) => setOpeningForm({ ...openingForm, asOfDate: event.target.value })} /></label><label>Note<input value={openingForm.note} onChange={(event) => setOpeningForm({ ...openingForm, note: event.target.value })} placeholder="Previous balance brought forward" /></label></div>}</section>}
        <p className="vendor-form-note">Only the vendor name is required. To save bank details, enter bank name, account number and IFSC together.</p><button className="primary-button" type="submit" disabled={saving}>{saving ? "Saving…" : "Save vendor"}</button></form></section>}
      {recordOpen && <OpeningBalanceModal
        vendors={vendors}
        initialVendorId={newlyCreatedVendorId}
        onClose={() => setRecordOpen(false)}
        onNewVendor={() => { setNewVendorFromOpening(true); setRecordOpen(false); setAddOpen(true); }}
        onSaved={async () => { setRecordOpen(false); setSuccess("Vendor transaction recorded."); await loadVendors(); }}
      />}
      <section className="panel vendor-list-panel">
        <div className="list-toolbar"><label className="inline-search"><Search size={16} /><input value={query} onChange={(event) => setQuery(event.target.value)} placeholder="Search name or phone" /></label><div className="filter-chips">{["All vendors", "Owes us", "We owe", "Disputed", "Settled"].map((item) => <button className={filter === item ? "selected" : ""} onClick={() => setFilter(item)} key={item}>{item}</button>)}</div><div className="view-toggle"><button className={view === "table" ? "selected" : ""} onClick={() => setView("table")} aria-label="Table view"><FileText size={16} /></button><button className={view === "grid" ? "selected" : ""} onClick={() => setView("grid")} aria-label="Grid view"><LayoutDashboard size={16} /></button></div></div>
        {loading ? <div className="list-skeleton"><div /><div /><div /></div> : !visible.length ? <EmptyState title={query || filter !== "All vendors" ? "No vendors match these filters" : "No vendor records in this ledger"} detail={query || filter !== "All vendors" ? "Clear the search or choose another balance filter." : "The connected ledger currently contains no vendor rows. Add a vendor or ask your administrator to import the vendor master."} action={query || filter !== "All vendors" ? undefined : "Add first vendor"} onAction={() => setAddOpen(true)} /> : view === "grid" ? (
          <div className="vendor-grid">{visible.map((vendor) => <VendorCard vendor={vendor} key={vendor.id} />)}</div>
        ) : (
          <div className="vendor-table-wrap"><table className="data-table"><thead><tr><th>Vendor</th><th>Balance</th><th>Oldest pending</th><th>Bank account</th><th>Status</th><th /></tr></thead><tbody>{visible.map((vendor) => <tr key={vendor.id} onClick={() => location.hash = `vendor/${vendor.id}`}><td><span className="vendor-avatar">{vendor.name.slice(0, 2).toUpperCase()}</span><strong>{vendor.name}</strong><small>{vendor.phone ?? "Phone not provided"}</small></td><td><StatusText label={vendor.statusText} net={vendor.netPaise} /></td><td>{vendor.pendingDays ? `${vendor.pendingDays} days` : "—"}</td><td>{vendor.accountNoLast4 ? `•••• ${vendor.accountNoLast4}` : "Not provided"}</td><td><span className={`status-chip ${vendor.status.toLowerCase()}`}>{vendor.status.toLowerCase()}</span></td><td><MoreHorizontal size={17} /></td></tr>)}</tbody><tfoot><tr><td>{visible.length} vendors</td><td colSpan={5}>Balances are computed from posted ledger entries.</td></tr></tfoot></table></div>
        )}
      </section>
    </main>
  );
}

type OpeningBalancePreview = {
  active: null | { id: string; direction: "TO_TAKE" | "TO_PAY"; amountPaise: string; asOfDate: string; note: string | null };
  transfersSentPaise?: string;
  cashReceivedPaise?: string;
  currentBalancePaise: string;
  priorEntryCount?: number;
};

function OpeningBalanceModal({
  vendors,
  initialVendorId,
  initialAmount = "",
  initialTab = "opening",
  initialSingleKind = "BANK_PAYMENT",
  onClose,
  onNewVendor,
  onSaved,
}: {
  vendors: Vendor[];
  initialVendorId: string;
  initialAmount?: string;
  initialTab?: "single" | "swap" | "opening";
  initialSingleKind?: "BANK_PAYMENT" | "CASH_RECEIPT" | "CASH_PAYMENT" | "VENDOR_BILL";
  onClose: () => void;
  onNewVendor?: () => void;
  onSaved: () => Promise<void>;
}) {
  const [tab, setTab] = useState<"single" | "swap" | "opening">(initialTab);
  const [target, setTarget] = useState<"vendor" | "custody">("vendor");
  const [vendorId, setVendorId] = useState(initialVendorId);
  const [custodyId, setCustodyId] = useState("");
  const [accounts, setAccounts] = useState<Array<{ id: string; name: string; balancePaise: string; active?: boolean }>>([]);
  const [bankAccounts, setBankAccounts] = useState<Array<{ id: string; name: string; bankName: string; accountNoLast4: string }>>([]);
  const [singleKind, setSingleKind] = useState(initialSingleKind);
  const [singleDate, setSingleDate] = useState(dateInputValue(new Date()));
  const [singleAmount, setSingleAmount] = useState("");
  const [singleReference, setSingleReference] = useState("");
  const [singleNote, setSingleNote] = useState("");
  const [singleBankAccountId, setSingleBankAccountId] = useState("");
  const [singleCustodyId, setSingleCustodyId] = useState("");
  const [singleReceiptCustodyId, setSingleReceiptCustodyId] = useState("");
  const [singleReceivedBy, setSingleReceivedBy] = useState("Accounts");
  const [swapDate, setSwapDate] = useState(dateInputValue(new Date()));
  const [swapReceiptDate, setSwapReceiptDate] = useState(dateInputValue(new Date()));
  const [swapAmount, setSwapAmount] = useState("");
  const [swapReceipt, setSwapReceipt] = useState("");
  const [swapUtr, setSwapUtr] = useState("");
  const [swapBankAccountId, setSwapBankAccountId] = useState("");
  const [swapAllocations, setSwapAllocations] = useState<Record<string, string>>({});
  const [swapSplitEnabled, setSwapSplitEnabled] = useState(true);
  const [swapNote, setSwapNote] = useState("Barter exchange");
  const [direction, setDirection] = useState<"TO_TAKE" | "TO_PAY">("TO_TAKE");
  const [amount, setAmount] = useState(initialAmount);
  const [asOfDate, setAsOfDate] = useState(dateInputValue(new Date()));
  const [note, setNote] = useState("");
  const [preview, setPreview] = useState<OpeningBalancePreview>();
  const [loadingPreview, setLoadingPreview] = useState(false);
  const [loadingAccounts, setLoadingAccounts] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [bankAccountsWarning, setBankAccountsWarning] = useState("");

  useEffect(() => {
    void Promise.allSettled([api("/api/custody"), api("/api/bank-accounts")]).then(([custodyResult, bankResult]) => {
      if (custodyResult.status === "fulfilled") setAccounts(custodyResult.value.items.filter((account: { active?: boolean }) => account.active !== false));
      else setError(custodyResult.reason instanceof Error ? custodyResult.reason.message : "Unable to load cash ledgers");
      if (bankResult.status === "fulfilled") setBankAccounts(bankResult.value.items);
      else setBankAccountsWarning("Company bank accounts could not be loaded. You can still record the entry without linking one.");
    }).finally(() => setLoadingAccounts(false));
  }, []);

  useEffect(() => {
    if ((target === "vendor" && !vendorId) || (target === "custody" && !custodyId)) {
      setPreview(undefined);
      setLoadingPreview(false);
      return;
    }
    let active = true;
    setLoadingPreview(true);
    setError("");
    const url = target === "vendor"
      ? `/api/vendors/${vendorId}/opening-balance?asOfDate=${encodeURIComponent(asOfDate)}`
      : `/api/custody/${custodyId}/opening-balance`;
    api(url)
      .then((data) => { if (active) setPreview(data); })
      .catch((caught) => { if (active) setError(caught instanceof Error ? caught.message : "Unable to load balance preview"); })
      .finally(() => { if (active) setLoadingPreview(false); });
    return () => { active = false; };
  }, [target, vendorId, custodyId, asOfDate]);

  useEffect(() => {
    if (!amount) setDirection(preview?.active?.direction ?? "TO_TAKE");
  }, [preview, amount]);

  const matchingAccount = accounts.find((account) => account.id === custodyId);
  const proposedAmount = amount === "" ? null : (() => {
    try { return amountToPaise(amount); } catch { return null; }
  })();
  const proposedSigned = proposedAmount === null ? null : direction === "TO_TAKE" ? -BigInt(proposedAmount) : BigInt(proposedAmount);
  const activeSigned = preview?.active
    ? (preview.active.direction === "TO_TAKE" ? -1n : 1n) * BigInt(preview.active.amountPaise)
    : 0n;
  const vendorCurrent = preview
    ? BigInt(preview.currentBalancePaise) - activeSigned + (proposedSigned ?? activeSigned)
    : proposedSigned ?? 0n;
  const custodyCurrent = matchingAccount
    ? BigInt(matchingAccount.balancePaise) - activeSigned + (proposedSigned ?? activeSigned)
    : proposedSigned ?? 0n;
  const signedCurrent = target === "vendor" ? vendorCurrent : custodyCurrent;
  const modalTitle = tab === "opening" ? "Opening Balance" : tab === "swap" ? "Barter Swap & Cash Split" : "Single Ledger Entry";
  const singleAmountPaise = (() => {
    try { return singleAmount ? amountToPaise(singleAmount) : 0; } catch { return 0; }
  })();
  const swapAmountPaise = (() => {
    try { return swapAmount ? amountToPaise(swapAmount) : 0; } catch { return 0; }
  })();
  const swapReceiptPaise = (() => {
    try { return swapReceipt ? amountToPaise(swapReceipt) : 0; } catch { return 0; }
  })();
  const cashAccounts = accounts.filter((account) => account.active !== false && !/cash pool/i.test(account.name));
  const swapAllocationPaise = (custodyId: string) => {
    try { return swapAllocations[custodyId] ? amountToPaise(swapAllocations[custodyId]) : 0; } catch { return 0; }
  };
  const swapSplitTotal = cashAccounts.reduce((total, account) => total + swapAllocationPaise(account.id), 0);

  async function submitSingle(event: FormEvent) {
    event.preventDefault();
    setError("");
    if (!vendorId) { setError("Select a vendor."); return; }
    if (singleAmountPaise <= 0) { setError("Enter a valid amount greater than zero."); return; }
    setSaving(true);
    try {
      const idempotencyKey = crypto.randomUUID();
      if (singleKind === "BANK_PAYMENT") {
        if (singleReference.trim().length < 6) {
          setError("Enter a UTR or reference with at least six characters.");
          return;
        }
        await api("/api/exchanges", {
          method: "POST",
          body: JSON.stringify({
            vendorId, date: singleDate, amountPaise: singleAmountPaise, utr: singleReference.trim(),
            ...(singleBankAccountId ? { bankAccountId: singleBankAccountId } : {}),
            purpose: singleNote.trim() || "Vendor payment", idempotencyKey,
          }),
        });
      } else if (singleKind === "CASH_RECEIPT") {
        await api("/api/receipts", {
          method: "POST",
          body: JSON.stringify({
            vendorId, date: singleDate, amountPaise: singleAmountPaise,
            receivedBy: singleReceivedBy.trim() || "Accounts",
            purpose: singleNote.trim() || "Cash received from vendor", idempotencyKey,
            ...(singleReceiptCustodyId ? {
              distributions: [{
                custodyId: singleReceiptCustodyId,
                amountPaise: singleAmountPaise,
                handedTo: singleReceivedBy.trim() || "Accounts",
              }],
            } : {}),
          }),
        });
      } else {
        await api("/api/vendor-entries", {
          method: "POST",
          body: JSON.stringify({
            vendorId, kind: singleKind, date: singleDate, amountPaise: singleAmountPaise,
            ...(singleKind === "CASH_PAYMENT" ? { custodyId: singleCustodyId } : {}),
            reference: singleReference.trim() || undefined,
            note: singleNote.trim() || undefined,
            idempotencyKey,
          }),
        });
      }
      await onSaved();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Unable to record vendor entry");
    } finally {
      setSaving(false);
    }
  }

  async function submitSwap(event: FormEvent) {
    event.preventDefault();
    setError("");
    if (!vendorId || swapAmountPaise <= 0 || swapUtr.trim().length < 6) {
      setError("Select a vendor, enter a transfer amount, and provide a UTR with at least six characters.");
      return;
    }
    if (swapReceipt && swapReceiptPaise <= 0) {
      setError("Enter a valid cash received amount.");
      return;
    }
    if (swapSplitEnabled && swapSplitTotal > swapReceiptPaise) {
      setError("Cash distribution cannot exceed the cash received.");
      return;
    }
    setSaving(true);
    try {
      await api("/api/exchanges", {
        method: "POST",
        body: JSON.stringify({
          vendorId, date: swapDate, amountPaise: swapAmountPaise, utr: swapUtr.trim(),
          ...(swapBankAccountId ? { bankAccountId: swapBankAccountId } : {}),
          purpose: swapNote.trim() || "Barter exchange",
          idempotencyKey: crypto.randomUUID(),
          ...(swapReceiptPaise > 0 ? {
            receipt: {
              amountPaise: swapReceiptPaise,
              date: swapReceiptDate,
              receivedBy: "Accounts",
              idempotencyKey: crypto.randomUUID(),
              distributions: swapSplitEnabled ? cashAccounts
                .map((account) => ({ custodyId: account.id, amountPaise: swapAllocationPaise(account.id), handedTo: "Accounts" }))
                .filter((distribution) => distribution.amountPaise > 0) : [],
            },
          } : {}),
        }),
      });
      await onSaved();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Unable to record barter exchange");
    } finally {
      setSaving(false);
    }
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    setError("");
    if (amount === "") { setError("Enter an amount. Enter 0 to clear an existing opening balance."); return; }
    if (proposedAmount === null) { setError("Enter a valid amount with up to two decimal places."); return; }
    if (target === "vendor" && !vendorId) { setError("Select a vendor."); return; }
    if (target === "custody" && !custodyId) { setError("Select a cash ledger."); return; }
    setSaving(true);
    try {
      const body = {
        direction,
        amountPaise: proposedAmount,
        asOfDate,
        note: note || undefined,
        idempotencyKey: crypto.randomUUID(),
      };
      if (target === "vendor") {
        await api(`/api/vendors/${vendorId}/opening-balance`, { method: "POST", body: JSON.stringify(body) });
      } else {
        await api(`/api/custody/${custodyId}/opening-balance`, { method: "POST", body: JSON.stringify(body) });
      }
      await onSaved();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Unable to save opening balance");
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="modal-backdrop" role="presentation">
      <section className="modal-panel opening-balance-modal" role="dialog" aria-modal="true" aria-labelledby="record-opening-title">
        <div className="panel-heading">
          <div><p className="eyebrow">Record Vendor Transaction</p><h2 id="record-opening-title">{modalTitle}</h2></div>
          <button className="icon-button" type="button" aria-label="Close" onClick={onClose}><X size={18} /></button>
        </div>
        <div className="ledger-tabs">
          <button type="button" className={tab === "single" ? "active" : ""} onClick={() => setTab("single")}>Single Ledger Entry</button>
          <button type="button" className={tab === "swap" ? "active" : ""} onClick={() => setTab("swap")}>Barter Swap & Cash Split</button>
          <button type="button" className={tab === "opening" ? "active" : ""} onClick={() => setTab("opening")}>Opening Balance</button>
        </div>
        {tab === "single" ? (
          <form className="opening-modal-form transaction-modal-form" onSubmit={submitSingle}>
            <label>Vendor<select aria-label="Vendor" value={vendorId} onChange={(event) => setVendorId(event.target.value)} required><option value="">Select vendor</option>{vendors.map((vendor) => <option value={vendor.id} key={vendor.id}>{vendor.name}</option>)}</select></label>
            <label>Entry type<select aria-label="Entry type" value={singleKind} onChange={(event) => setSingleKind(event.target.value as typeof singleKind)}><option value="BANK_PAYMENT">Bank payment to vendor</option><option value="CASH_RECEIPT">Cash received from vendor</option><option value="CASH_PAYMENT">Cash payment to vendor</option><option value="VENDOR_BILL">Vendor bill / value owed</option></select></label>
            <label>Date<input type="date" value={singleDate} onChange={(event) => setSingleDate(event.target.value)} required /></label>
            <label>Amount (₹)<input aria-label="Amount (₹)" inputMode="decimal" value={singleAmount} onChange={(event) => setSingleAmount(event.target.value)} placeholder="e.g. 5000.00" required /></label>
            {singleKind === "BANK_PAYMENT" && <label>Company bank account (optional)<select value={singleBankAccountId} onChange={(event) => setSingleBankAccountId(event.target.value)}><option value="">{loadingAccounts ? "Loading bank accounts…" : "No bank account selected"}</option>{bankAccounts.map((account) => <option value={account.id} key={account.id}>{account.name} · {account.bankName} •••• {account.accountNoLast4}</option>)}</select>{bankAccountsWarning && <small className="exchange-option-help">{bankAccountsWarning}</small>}</label>}
            {singleKind === "CASH_PAYMENT" && <label>Cash paid from<select value={singleCustodyId} onChange={(event) => setSingleCustodyId(event.target.value)} required><option value="">Select cash ledger</option>{accounts.map((account) => <option value={account.id} key={account.id}>{account.name}</option>)}</select></label>}
            {singleKind === "CASH_RECEIPT" && <>
              <label>Received by (person)<input value={singleReceivedBy} onChange={(event) => setSingleReceivedBy(event.target.value)} required /></label>
              <label>Received by (cash ledger)<select value={singleReceiptCustodyId} onChange={(event) => setSingleReceiptCustodyId(event.target.value)}><option value="">Unallocated — assign later</option>{cashAccounts.map((account) => <option value={account.id} key={account.id}>{account.name} · current balance {rupees(account.balancePaise)}</option>)}</select></label>
              {singleReceiptCustodyId && <p className="opening-intro">The receipt will be credited immediately to {accounts.find((account) => account.id === singleReceiptCustodyId)?.name}.</p>}
            </>}
            {(singleKind === "BANK_PAYMENT" || singleKind === "VENDOR_BILL") && <label>{singleKind === "BANK_PAYMENT" ? "UTR / reference" : "Bill reference"}<input aria-label={singleKind === "BANK_PAYMENT" ? "UTR / reference" : "Bill reference"} value={singleReference} onChange={(event) => setSingleReference(event.target.value)} required={singleKind === "BANK_PAYMENT"} /></label>}
            {singleKind === "CASH_PAYMENT" && <label>Receipt / reference<input value={singleReference} onChange={(event) => setSingleReference(event.target.value)} /></label>}
            <label className="opening-note">Note / purpose<input value={singleNote} onChange={(event) => setSingleNote(event.target.value)} placeholder="Optional details" /></label>
            {error && <p className="opening-error" role="alert">{error}</p>}
            <div className="modal-actions"><button type="button" className="secondary-button" onClick={onClose}>Cancel</button><button className="primary-button" type="submit" disabled={saving}>{saving ? "Saving…" : "Record ledger entry"}</button></div>
          </form>
        ) : tab === "swap" ? (
          <form className="opening-modal-form transaction-modal-form" onSubmit={submitSwap}>
            <p className="opening-intro">Link the bank payment and cash received as one barter exchange. Cash allocated to a custody ledger is credited immediately; leave it unallocated to assign it later.</p>
            <label>Vendor<select value={vendorId} onChange={(event) => setVendorId(event.target.value)} required><option value="">Select vendor</option>{vendors.map((vendor) => <option value={vendor.id} key={vendor.id}>{vendor.name}</option>)}</select></label>
            <label>Company bank account (optional)<select value={swapBankAccountId} onChange={(event) => setSwapBankAccountId(event.target.value)}><option value="">{loadingAccounts ? "Loading bank accounts…" : "No bank account selected"}</option>{bankAccounts.map((account) => <option value={account.id} key={account.id}>{account.name} · {account.bankName} •••• {account.accountNoLast4}</option>)}</select>{bankAccountsWarning && <small className="exchange-option-help">{bankAccountsWarning}</small>}</label>
            <label>Date paid to vendor<input type="date" value={swapDate} onChange={(event) => setSwapDate(event.target.value)} required /></label>
            <label>Paid to vendor (₹)<input inputMode="decimal" value={swapAmount} onChange={(event) => setSwapAmount(event.target.value)} placeholder="e.g. 5000.00" required /></label>
            <label>UTR / bank reference<input value={swapUtr} onChange={(event) => setSwapUtr(event.target.value)} required /></label>
            <label>Date cash received<input type="date" value={swapReceiptDate} onChange={(event) => setSwapReceiptDate(event.target.value)} required /></label>
            <label>Cash received (₹)<input inputMode="decimal" value={swapReceipt} onChange={(event) => setSwapReceipt(event.target.value)} placeholder="Optional" /></label>
            <label>Purpose / note<input value={swapNote} onChange={(event) => setSwapNote(event.target.value)} /></label>
            {swapReceiptPaise > 0 && <>
              <label className="opening-checkbox"><input type="checkbox" checked={swapSplitEnabled} onChange={(event) => setSwapSplitEnabled(event.target.checked)} /> Allocate cash to custody ledgers now</label>
              {swapSplitEnabled && <>
                {cashAccounts.map((account) => <label key={account.id}>Allocate to {account.name} (₹)<input inputMode="decimal" value={swapAllocations[account.id] ?? ""} onChange={(event) => setSwapAllocations((current) => ({ ...current, [account.id]: event.target.value }))} /></label>)}
                <p className="opening-intro">Allocated {rupees(String(swapSplitTotal))} of {rupees(String(swapReceiptPaise))} · {rupees(String(swapReceiptPaise - swapSplitTotal))} remains unallocated.</p>
              </>}
            </>}
            {error && <p className="opening-error" role="alert">{error}</p>}
            <div className="modal-actions"><button type="button" className="secondary-button" onClick={onClose}>Cancel</button><button className="primary-button" type="submit" disabled={saving}>{saving ? "Saving…" : "Save barter exchange"}</button></div>
          </form>
        ) : (
          <form className="opening-modal-form" onSubmit={submit}>
            <p className="opening-intro">Set an opening balance with date for a vendor or cash ledger. It automatically adjusts against all payments made and payments received.</p>
            <div className="opening-target-toggle">
              <button type="button" className={target === "vendor" ? "selected" : ""} onClick={() => setTarget("vendor")}>Vendor Opening Balance</button>
              <button type="button" className={target === "custody" ? "selected" : ""} onClick={() => setTarget("custody")}>Office / Home / Cash Pool</button>
            </div>
            {target === "vendor" ? (
              <>
                <label>Vendor
                  <select value={vendorId} onChange={(event) => setVendorId(event.target.value)}>
                    <option value="">Select vendor</option>
                    {vendors.map((vendor) => <option value={vendor.id} key={vendor.id}>{vendor.name}</option>)}
                  </select>
                </label>
                {onNewVendor && <button className="text-button opening-new-vendor" type="button" onClick={onNewVendor}>+ New vendor</button>}
              </>
            ) : (
              <label>Cash ledger
                <select value={custodyId} onChange={(event) => setCustodyId(event.target.value)} disabled={loadingAccounts}>
                  <option value="">{loadingAccounts ? "Loading cash ledgers…" : "Select cash ledger"}</option>
                  {accounts.map((account) => <option value={account.id} key={account.id}>{account.name}</option>)}
                </select>
              </label>
            )}
            <label className="opening-type-label">Opening Balance Type</label>
            <div className="opening-direction">
              <button type="button" className={direction === "TO_TAKE" ? "selected take" : ""} onClick={() => setDirection("TO_TAKE")}><strong>To Take (+)</strong><small>{target === "vendor" ? "Vendor owes you before entries" : "Cash in hand"}</small></button>
              <button type="button" className={direction === "TO_PAY" ? "selected pay" : ""} onClick={() => setDirection("TO_PAY")}><strong>To Pay (−)</strong><small>{target === "vendor" ? "You owe vendor before entries" : "Cash owed out"}</small></button>
            </div>
            <label>Opening Amount (₹)<input inputMode="decimal" value={amount} onChange={(event) => setAmount(event.target.value)} placeholder="e.g. 5000 (0 to clear)" /></label>
            <label>Opening Date<input type="date" max={dateInputValue(new Date())} value={asOfDate} onChange={(event) => setAsOfDate(event.target.value)} /></label>
            <label className="opening-note">Note (Optional)<input value={note} onChange={(event) => setNote(event.target.value)} placeholder="e.g. Previous balance brought forward" /></label>
            <aside className="opening-preview">
              <p className="eyebrow">Balance Adjustment Preview</p>
              {target === "vendor" && loadingPreview ? <p>Loading current vendor totals…</p> : (
                <>
                  <dl>
                    <dt>Opening Balance</dt><dd>{proposedAmount === null ? "₹0" : rupees(String(proposedAmount))}</dd>
                    {target === "vendor" && <>
                      <dt>− Transfers Sent</dt><dd>{rupees(preview?.transfersSentPaise ? `-${preview.transfersSentPaise}` : "0")}</dd>
                      <dt>+ Cash Received</dt><dd>{rupees(preview?.cashReceivedPaise ?? "0")}</dd>
                    </>}
                    <dt>= Current Balance</dt><dd>{rupees((signedCurrent < 0n ? -signedCurrent : signedCurrent).toString())}</dd>
                  </dl>
                  <strong className={signedCurrent < 0n ? "owed-to-you" : signedCurrent > 0n ? "payable" : ""}>
                    {target === "vendor" ? balanceLabel(signedCurrent.toString()) : signedCurrent < 0n ? `Cash deficit ${rupees((-signedCurrent).toString())}` : `Cash available ${rupees(signedCurrent.toString())}`}
                  </strong>
                </>
              )}
            </aside>
            {target === "vendor" && Boolean(preview?.priorEntryCount) && <p className="opening-warning" role="status">There are {preview?.priorEntryCount} transactions dated before this opening date. They will still be included in the running balance.</p>}
            {error && <p className="opening-error" role="alert">{error}</p>}
            <div className="modal-actions"><button type="button" className="secondary-button" onClick={onClose}>Cancel</button><button className="primary-button" type="submit" disabled={saving}>{saving ? "Saving…" : amount === "0" ? "Clear Opening Balance" : "Record Opening Balance"}</button></div>
          </form>
        )}
      </section>
    </div>
  );
}

function VendorCard({ vendor }: { vendor: Vendor }) {
  return <a className="vendor-card" href={`#vendor/${vendor.id}`}><div className="vendor-card-head"><span className={`status-chip ${vendor.status.toLowerCase()}`}>{vendor.status.toLowerCase()}</span><small>{vendor.accountNoLast4 ? `•••• ${vendor.accountNoLast4}` : "No bank account"}</small></div><h2>{vendor.name}</h2><p>{vendor.statusText}</p><span className="text-button">Open ledger <ArrowUpRight size={14} /></span></a>;
}

function StatusText({ label, net }: { label: string; net: string }) {
  const amount = BigInt(net);
  return <span className={`status-text ${amount < 0n ? "settled" : amount > 0n ? "payable" : "neutral"}`}><i />{label}</span>;
}

function VendorLedger({ id, userRole }: { id: string; userRole?: UserRole }) {
  const [ledger, setLedger] = useState<any>();
  const [error, setError] = useState("");
  const [tab, setTab] = useState("Ledger");
  const [openingDialog, setOpeningDialog] = useState<"set" | "clear" | null>(null);
  const [recordDialog, setRecordDialog] = useState<"payment" | "cash" | "entry" | null>(null);
  const [bankDetailsOpen, setBankDetailsOpen] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const [proofs, setProofs] = useState<any[]>([]);
  const [proofRefresh, setProofRefresh] = useState(0);
  const [proofEntryId, setProofEntryId] = useState("");
  const [proofFile, setProofFile] = useState<File | null>(null);
  const [proofError, setProofError] = useState("");
  const [proofSaving, setProofSaving] = useState(false);
  useEffect(() => { setLedger(undefined); setError(""); api(`/api/vendors/${id}/ledger`).then(setLedger).catch((caught) => setError(caught instanceof Error ? caught.message : "Unable to load ledger")); }, [id, refresh]);
  useEffect(() => {
    if (tab !== "Proofs") return;
    setProofError("");
    api(`/api/proofs?vendorId=${encodeURIComponent(id)}`)
      .then((response) => setProofs(response.items))
      .catch((caught) => setProofError(caught instanceof Error ? caught.message : "Unable to load proofs"));
  }, [tab, id, proofRefresh]);
  if (error) return <main className="workspace-main"><section className="panel error-state" role="alert"><h2>Could not load vendor ledger</h2><p>{error}</p><button className="secondary-button" onClick={() => location.reload()}>Retry</button></section></main>;
  if (!ledger) return <main className="workspace-main"><div className="panel skeleton-card" /></main>;
  const rows = ledger.lines.filter((line: any) => tab === "Ledger" || (tab === "Transfers" && line.type === "TRANSFER") || (tab === "Receipts" && line.type === "RECEIPT") || (tab === "Manual entries" && ["CASH_PAYMENT", "VENDOR_BILL"].includes(line.type)));
  const openingLine = ledger.lines.find((line: any) => line.type === "OPENING");
  const vendorForOpeningModal: Vendor = {
    id,
    name: ledger.vendor.name,
    phone: ledger.vendor.phone,
    status: ledger.vendor.status,
    accountNoLast4: ledger.vendor.accountNoLast4,
    netPaise: ledger.runningPaise,
    statusText: ledger.vendor.statusText,
  };
  async function requestReversal(line: any) {
    if (!window.confirm("Requesting a reversal does not change balances. An Owner or CEO must approve it. Continue?")) return;
    const reason = window.prompt("Reason for requesting this reversal (at least 20 characters):", "");
    if (reason === null) return;
    if (reason.trim().length < 20) {
      setError("Enter a reversal reason of at least 20 characters.");
      return;
    }
    const entity = line.type === "TRANSFER" ? "BankTransfer"
      : line.type === "BANK_ENTRY" ? "BankEntry"
      : line.type === "RECEIPT" ? "CashReceipt" : "VendorLedgerEntry";
    try {
      await api(`/api/entries/${encodeURIComponent(line.id)}/reverse`, {
        method: "POST",
        body: JSON.stringify({ entity, reason: reason.trim(), idempotencyKey: crypto.randomUUID() }),
      });
      setRefresh((value) => value + 1);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Unable to request reversal");
    }
  }
  async function recordIncomingBankEntry() {
    const amount = window.prompt("Amount received in rupees:", "");
    if (amount === null) return;
    const utr = window.prompt("Bank UTR:", "");
    if (utr === null) return;
    const purpose = window.prompt("Purpose:", "");
    if (purpose === null) return;
    try {
      const amountPaise = amountToPaise(amount);
      if (!window.confirm(`Record incoming bank credit of ${rupees(String(amountPaise))} for this vendor?`)) return;
      const bankAccounts = (await api("/api/bank-accounts")).items as CompanyBankAccount[];
      let bankAccountId = bankAccounts.length === 1 ? bankAccounts[0].id : undefined;
      if (bankAccounts.length > 1) {
        const choice = window.prompt(
          `Select company bank account number:\n${bankAccounts.map((account, index) => `${index + 1}. ${account.name} · ${account.bankName} · •••• ${account.accountNoLast4}`).join("\n")}`,
          "1",
        );
        if (choice === null) return;
        const selected = Number(choice);
        if (!Number.isInteger(selected) || selected < 1 || selected > bankAccounts.length) {
          setError("Select a valid company bank account number.");
          return;
        }
        bankAccountId = bankAccounts[selected - 1].id;
      }
      await api("/api/bank-entries", {
        method: "POST",
        body: JSON.stringify({
          vendorId: id,
          ...(bankAccountId ? { bankAccountId } : {}),
          date: indiaDateInputValue(new Date()),
          amountPaise,
          utr,
          purpose,
          idempotencyKey: crypto.randomUUID(),
        }),
      });
      setRefresh((value) => value + 1);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Unable to record bank receipt");
    }
  }
  async function uploadVendorProof(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const targetLine = ledger.lines.find((line: any) => line.id === proofEntryId);
    if (!targetLine || !proofFile) {
      setProofError("Select a ledger entry and a proof file.");
      return;
    }
    const entityType = targetLine.type === "TRANSFER" ? "BANK_TRANSFER"
      : targetLine.type === "RECEIPT" ? "CASH_RECEIPT"
      : targetLine.type === "BANK_ENTRY" ? "BANK_ENTRY" : "VENDOR_LEDGER_ENTRY";
    const formData = new FormData();
    formData.set("file", proofFile);
    formData.set("entityType", entityType);
    formData.set("entityId", targetLine.id);
    formData.set("idempotencyKey", crypto.randomUUID());
    setProofSaving(true);
    setProofError("");
    try {
      await api("/api/proofs", { method: "POST", body: formData });
      setProofFile(null);
      setProofRefresh((value) => value + 1);
    } catch (caught) {
      setProofError(caught instanceof Error ? caught.message : "Unable to upload proof");
    } finally {
      setProofSaving(false);
    }
  }
  const proofLines = ledger.lines.filter((line: any) => ["TRANSFER", "RECEIPT", "BANK_ENTRY", "CASH_PAYMENT", "VENDOR_BILL"].includes(line.type));
  return (
    <main className="workspace-main vendor-detail-page">
      <header className="page-heading"><div><p className="eyebrow"><a href="#vendors">Vendors</a> / Ledger</p><h1>{ledger.vendor.name}</h1><p>{ledger.vendor.phone ?? "Contact not provided"} · {ledger.vendor.bankName ?? "Bank details not provided"}</p></div><div className="page-actions">{userRole !== "CEO" && <><button className="secondary-button" type="button" onClick={() => setRecordDialog("payment")}><ArrowUpRight size={15} /> Record payment</button><button className="secondary-button" type="button" onClick={() => setRecordDialog("cash")}><ArrowDownLeft size={15} /> Record cash</button><button className="secondary-button" type="button" onClick={() => void recordIncomingBankEntry()}>Record bank receipt</button></>}<a className="primary-button" href="#exchange"><Plus size={16} /> New exchange</a></div></header>
      <div className="vendor-detail-grid">
        <div className="vendor-ledger-column">
          <section className="vendor-accounting-summary" aria-label="Vendor ledger summary">
            <article><span>Vendor balance</span><strong>{rupees(ledger.summary.balancePaise)}</strong><small>{ledger.vendor.statusText}</small></article>
            <article><span>Bank paid</span><strong>{rupees(ledger.summary.bankPaidPaise)}</strong><small>Transfers to vendor</small></article>
            <article><span>Bank received</span><strong>{rupees(ledger.summary.bankReceivedPaise ?? "0")}</strong><small>Incoming bank entries</small></article>
            <article><span>Cash paid</span><strong>{rupees(ledger.summary.cashPaidPaise)}</strong><small>Cash payments</small></article>
            <article><span>Vendor bills</span><strong>{rupees(ledger.summary.vendorBillsPaise)}</strong><small>Value owed to vendor</small></article>
            <article><span>Cash received</span><strong>{rupees(ledger.summary.cashReceivedPaise)}</strong><small>Receipts from vendor</small></article>
          </section>
          <section className="panel opening-balance-card"><div><p className="eyebrow">Opening balance</p>{openingLine ? <><strong>{openingLine.direction === "TO_TAKE" ? "Vendor owes you" : "You owe vendor"} {rupees(openingLine.amountPaise)}</strong><small>{new Date(openingLine.date).toLocaleDateString("en-IN")} {openingLine.note ? `· ${openingLine.note}` : ""}</small></> : <strong>No opening balance set</strong>}</div>{userRole !== "CEO" && <div className="opening-card-actions"><button className="secondary-button" type="button" onClick={() => setOpeningDialog("set")}>{openingLine ? "Change" : "Set"}</button>{openingLine && <button className="text-button" type="button" onClick={() => setOpeningDialog("clear")}>Clear</button>}</div>}</section>
          <section className="vendor-summary-panel panel"><div><span className="eyebrow">Current vendor position</span><strong className="vendor-balance-text">{ledger.vendor.statusText}</strong></div><div className="vendor-summary-actions"><span className={`status-chip ${ledger.vendor.status.toLowerCase()}`}>{ledger.vendor.status.toLowerCase()}</span><button className="icon-button" aria-label="More vendor actions"><MoreHorizontal size={18} /></button></div></section>
          <section className="panel ledger-data-panel">
            <div className="ledger-tabs">{["Ledger", "Transfers", "Receipts", "Manual entries", "Proofs", "Notes & disputes"].map((item) => <button className={tab === item ? "active" : ""} key={item} onClick={() => setTab(item)}>{item}</button>)}</div>
            {tab === "Proofs" ? <div className="vendor-proofs-panel">
              {userRole !== "CEO" && <form className="proof-upload-form" onSubmit={(event) => void uploadVendorProof(event)}>
                <label>Ledger entry<select value={proofEntryId} onChange={(event) => setProofEntryId(event.target.value)} required>
                  <option value="">Select an entry</option>
                  {proofLines.map((line: any) => <option value={line.id} key={`${line.type}-${line.id}`}>{line.type.replaceAll("_", " ")} · {new Date(line.date).toLocaleDateString("en-IN")} · {rupees(line.amountPaise)} · {line.utr || line.receivedBy || line.reference || line.note || line.id}</option>)}
                </select></label>
                <label>Proof file (PDF, PNG, JPEG; max 10 MiB)<input type="file" accept=".pdf,.png,.jpg,.jpeg,application/pdf,image/png,image/jpeg" onChange={(event) => setProofFile(event.target.files?.[0] ?? null)} required /></label>
                <button className="primary-button" type="submit" disabled={proofSaving || !proofFile}>{proofSaving ? "Uploading…" : "Upload proof"}</button>
              </form>}
              {proofError && <p className="proof-error" role="alert">{proofError}</p>}
              {!proofs.length ? <EmptyState title="No proofs attached" detail="Upload a PDF, PNG, or JPEG proof for a posted vendor ledger entry." /> : <div className="proof-list">{proofs.map((proof: any) => <article key={proof.id}>
                <span className="proof-file-icon"><FileText size={17} /></span>
                <div><strong>{proof.originalName}</strong><small>{proof.entityLabel} · {proof.entryDate ? new Date(proof.entryDate).toLocaleDateString("en-IN") : "Ledger entry"} · {rupees(proof.amountPaise ?? "0")} · {(proof.sizeBytes / 1024).toFixed(0)} KB</small></div>
                <a className="secondary-button" href={proof.downloadUrl} target="_blank" rel="noreferrer">View</a>
              </article>)}</div>}
            </div> : tab === "Notes & disputes" ? <EmptyState title="No dispute notes" detail="Supporting notes will appear here when entries are recorded." /> : !rows.length ? <EmptyState title="No ledger entries yet" detail="Transfers and receipts for this vendor will appear here." action="New exchange" href="#exchange" /> : <div className="vendor-ledger-table"><div className="vendor-ledger-head"><span>Date / reference</span><span>Entry</span><span>Debit</span><span>Credit</span><span>Running balance</span></div>{rows.map((line: any) => {
              const isReversal = line.isReversal || line.state === "REVERSED";
              const isTransfer = line.type === "TRANSFER";
              const isBankEntry = line.type === "BANK_ENTRY";
              const isCashPayment = line.type === "CASH_PAYMENT";
              const isOpening = line.type === "OPENING";
              const baseDebit = isBankEntry ? line.direction === "OUT" : isTransfer || isCashPayment || (isOpening && BigInt(line.signedPaise) > 0n);
              const baseCredit = isBankEntry ? line.direction === "IN" : line.type === "RECEIPT" || line.type === "VENDOR_BILL" || (isOpening && BigInt(line.signedPaise) < 0n);
              const isDebit = isBankEntry ? baseDebit : isReversal ? baseCredit : baseDebit;
              const isCredit = isBankEntry ? baseCredit : isReversal ? baseDebit : baseCredit;
              const label = isOpening ? "Opening balance b/f" : isBankEntry ? line.utr || (line.direction === "IN" ? "Bank received" : "Bank receipt reversal") : line.type === "TRANSFER" ? line.utr || "Bank transfer" : line.type === "RECEIPT" ? line.receivedBy || "Cash received" : line.reference || (isCashPayment ? "Cash paid to vendor" : "Vendor bill");
              const entryType = isOpening ? "Opening" : isReversal ? "Reversal" : isBankEntry ? "Bank receipt" : isTransfer ? "Transfer" : isCashPayment ? "Cash payment" : line.type === "VENDOR_BILL" ? "Vendor bill" : "Receipt";
              const canRequestReversal = userRole !== "CEO" && !isReversal && !isOpening;
              const reversalState = line.reversalState?.toLowerCase() ?? "not requested";
              return <div className={`vendor-ledger-row ${isReversal ? "reversed-row" : ""}`} key={line.id}><div><strong>{label}</strong><small>{new Date(line.date).toLocaleDateString("en-IN")} {line.note && `· ${line.note}`} {line.reversesId && `· reverses ${line.reversesId}`} · reversal {reversalState}{canRequestReversal && !["requested", "approved"].includes(reversalState) && <> · <button className="text-button" type="button" onClick={() => void requestReversal(line)}>Request reversal</button></>}</small></div><span className={`entry-type ${isDebit ? "transfer" : "receipt"}`}>{entryType}</span><strong>{isDebit ? rupees(line.amountPaise) : "—"}</strong><strong>{isCredit ? rupees(line.amountPaise) : "—"}</strong><strong>{describeRunning(line.runningPaise)}</strong></div>;
            })}</div>}
          </section>
        </div>
        <aside className="vendor-detail-rail">
          <section className="panel rail-card"><PanelTitle eyebrow="Bank details" title="Settlement account" /><dl><dt>Account holder</dt><dd>{ledger.vendor.bankHolder ?? "Not provided"}</dd><dt>Account number</dt><dd>{ledger.vendor.accountNoLast4 ? `•••• ${ledger.vendor.accountNoLast4}` : "Not provided"}</dd><dt>Bank</dt><dd>{ledger.vendor.bankName ?? "Not provided"}</dd><dt>IFSC</dt><dd>{ledger.vendor.ifsc ?? "Not provided"}</dd><dt>Contact</dt><dd>{ledger.vendor.phone ?? "Not provided"}</dd></dl>{userRole !== "CEO" && <button className="secondary-button full-width" type="button" onClick={() => setBankDetailsOpen(true)}>{ledger.vendor.accountNoLast4 ? "Edit bank details" : "Add bank details"}</button>}</section>
          <section className="panel rail-card"><PanelTitle eyebrow="Ageing" title="Pending items" /><div className="ageing-row"><span>0–7 days</span><strong>—</strong></div><div className="ageing-row"><span>8–30 days</span><strong>—</strong></div><div className="ageing-row"><span>31+ days</span><strong>—</strong></div><p className="rail-footnote">Pending age is calculated from the earliest open entry.</p></section>
          <section className="panel rail-card"><PanelTitle eyebrow="Statement" title="Vendor activity" /><p className="rail-footnote">{ledger.lines.length} recorded ledger entries</p><button className="secondary-button full-width" onClick={() => window.print()}><FileText size={15} /> Print statement</button></section>
        </aside>
      </div>
      {openingDialog && <OpeningBalanceModal
        vendors={[vendorForOpeningModal]}
        initialVendorId={id}
        initialAmount={openingDialog === "clear" ? "0" : ""}
        onClose={() => setOpeningDialog(null)}
        onSaved={async () => { setOpeningDialog(null); setRefresh((value) => value + 1); }}
      />}
      {recordDialog && <OpeningBalanceModal
        vendors={[vendorForOpeningModal]}
        initialVendorId={id}
        initialTab="single"
        initialSingleKind={recordDialog === "payment" ? "BANK_PAYMENT" : "CASH_RECEIPT"}
        onClose={() => setRecordDialog(null)}
        onSaved={async () => { setRecordDialog(null); setRefresh((value) => value + 1); }}
      />}
      {bankDetailsOpen && <VendorBankDetailsModal
        vendorId={id}
        bankHolder={ledger.vendor.bankHolder ?? ""}
        bankName={ledger.vendor.bankName ?? ""}
        ifsc={ledger.vendor.ifsc ?? ""}
        accountNoLast4={ledger.vendor.accountNoLast4}
        onClose={() => setBankDetailsOpen(false)}
        onSaved={async () => { setBankDetailsOpen(false); setRefresh((value) => value + 1); }}
      />}
    </main>
  );
}

function VendorBankDetailsModal({
  vendorId,
  bankHolder,
  bankName,
  ifsc,
  accountNoLast4,
  onClose,
  onSaved,
}: {
  vendorId: string;
  bankHolder: string;
  bankName: string;
  ifsc: string;
  accountNoLast4: string | null;
  onClose: () => void;
  onSaved: () => Promise<void>;
}) {
  const [form, setForm] = useState({ bankHolder, bankName, accountNo: "", ifsc });
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  async function submit(event: FormEvent) {
    event.preventDefault();
    setSaving(true);
    setError("");
    try {
      await api(`/api/vendors/${vendorId}/bank-details`, {
        method: "POST",
        body: JSON.stringify(form),
      });
      await onSaved();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Unable to save vendor bank details");
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="modal-backdrop" role="presentation">
      <section className="modal-panel vendor-bank-modal" role="dialog" aria-modal="true" aria-labelledby="vendor-bank-title">
        <div className="panel-heading"><div><p className="eyebrow">Vendor settlement</p><h2 id="vendor-bank-title">{accountNoLast4 ? "Edit bank details" : "Add bank details"}</h2></div><button className="icon-button" type="button" aria-label="Close" onClick={onClose}><X size={18} /></button></div>
        <form className="opening-modal-form transaction-modal-form" onSubmit={submit}>
          <label>Account holder<input value={form.bankHolder} onChange={(event) => setForm({ ...form, bankHolder: event.target.value })} /></label>
          <label>Bank name<input value={form.bankName} onChange={(event) => setForm({ ...form, bankName: event.target.value })} required /></label>
          <label>Account number<input inputMode="numeric" autoComplete="off" value={form.accountNo} onChange={(event) => setForm({ ...form, accountNo: event.target.value })} placeholder={accountNoLast4 ? `Leave blank to keep •••• ${accountNoLast4}` : "Enter 9–18 digits"} required={!accountNoLast4} /></label>
          <label>IFSC<input autoCapitalize="characters" value={form.ifsc} onChange={(event) => setForm({ ...form, ifsc: event.target.value.toUpperCase() })} required /></label>
          <p className="opening-intro">{accountNoLast4 ? "Account number is masked. Leave it blank to keep the current number, or enter a new account number to replace it." : "Bank details are stored securely and the full account number is never shown after saving."}</p>
          {error && <p className="opening-error" role="alert">{error}</p>}
          <div className="modal-actions"><button className="secondary-button" type="button" onClick={onClose}>Cancel</button><button className="primary-button" type="submit" disabled={saving}>{saving ? "Saving…" : "Save bank details"}</button></div>
        </form>
      </section>
    </div>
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
  const [bankAccounts, setBankAccounts] = useState<Array<{ id: string; name: string; bankName: string; accountNoLast4: string }>>([]);
  const [custodies, setCustodies] = useState<Array<{ id: string; name: string; balancePaise: string }>>([]);
  const [vendorId, setVendorId] = useState("");
  const [bankAccountId, setBankAccountId] = useState("");
  const [date, setDate] = useState(dateInputValue(new Date()));
  const [amount, setAmount] = useState("");
  const [utr, setUtr] = useState("");
  const [purpose, setPurpose] = useState("Site expenses");
  const [received, setReceived] = useState("");
  const [receiptCustodyId, setReceiptCustodyId] = useState("");
  const [receivedBy, setReceivedBy] = useState("Accounts");
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const [optionsLoading, setOptionsLoading] = useState(true);
  const [optionsError, setOptionsError] = useState("");
  const [bankAccountsWarning, setBankAccountsWarning] = useState("");
  useEffect(() => {
    let cancelled = false;
    void Promise.allSettled([
      api("/api/vendors"),
      api("/api/bank-accounts"),
      api("/api/custody"),
    ]).then(([vendorResult, bankAccountResult, custodyResult]) => {
      if (cancelled) return;
      const failures: string[] = [];
      if (vendorResult.status === "fulfilled") setVendors(vendorResult.value.items);
      else failures.push("Could not load vendors.");
      if (bankAccountResult.status === "fulfilled") setBankAccounts(bankAccountResult.value.items);
      else setBankAccountsWarning("Company bank accounts could not be loaded. You can still record the transfer without linking one.");
      if (custodyResult.status === "fulfilled") setCustodies(custodyResult.value.items
        .filter((custody: { name: string; active?: boolean }) => custody.active !== false && !/cash pool/i.test(custody.name))
        .map((custody: { id: string; name: string; balancePaise?: string }) => ({ ...custody, balancePaise: String(custody.balancePaise ?? "0") })));
      else failures.push("Could not load custody accounts.");
      setOptionsError(failures.join(" "));
    }).finally(() => {
      if (!cancelled) setOptionsLoading(false);
    });
    return () => { cancelled = true; };
  }, []);

  const receiptPaise = (() => {
    try { return received ? amountToPaise(received) : 0; } catch { return 0; }
  })();
  const splitPaise = receiptCustodyId && receiptPaise > 0 ? receiptPaise : 0;
  const splitMatches = receiptPaise > 0 && Boolean(receiptCustodyId);
  const cashWarning = receiptPaise >= 2000000;

  async function submit(event: FormEvent) {
    event.preventDefault();
    setError("");
    setMessage("");
    if (!vendorId || !amount || !utr) {
      setError("Vendor, transfer amount and UTR are required.");
      return;
    }
    if (received.trim() && receiptPaise <= 0) {
      setError("Enter a valid cash received amount.");
      return;
    }
    if (receiptPaise > 0 && (!splitMatches || !custodies.some((custody) => custody.id === receiptCustodyId))) {
      setError("Select the Home or Office cash ledger that physically received the money.");
      return;
    }
    const distributions = receiptPaise > 0
      ? [{ custodyId: receiptCustodyId, amountPaise: receiptPaise, handedTo: receivedBy.trim() || "Accounts" }]
      : [];
    const selectedCustody = custodies.find((custody) => custody.id === receiptCustodyId);
    try {
      await api("/api/exchanges", {
        method: "POST",
        body: JSON.stringify({
          vendorId,
          date,
          amountPaise: amountToPaise(amount),
          utr,
          ...(bankAccountId ? { bankAccountId } : {}),
          purpose,
          idempotencyKey: crypto.randomUUID(),
          ...(receiptPaise > 0 ? {
            receipt: {
              amountPaise: receiptPaise,
              receivedBy,
              idempotencyKey: crypto.randomUUID(),
              distributions,
            },
          } : {}),
        }),
      });
      setMessage(receiptPaise > 0 && selectedCustody
        ? `Exchange saved. ${rupees(String(receiptPaise))} cash credited to ${selectedCustody.name}.`
        : "Exchange saved successfully.");
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Unable to save exchange");
    }
  }

  return (
    <main className="workspace-main exchange-page">
      <header className="page-heading"><div><p className="eyebrow">Entry workflow</p><h1>New exchange</h1><p>Record the bank transfer and cash handover as separate linked legs.</p></div><a className="secondary-button" href="#exchanges">Cancel</a></header>
      <section className="panel exchange-form">
        <div className="stepper"><span className="current"><b>01</b> Transfer</span><i /><span className={received ? "current" : ""}><b>02</b> Cash received</span><i /><span className={splitMatches ? "current" : ""}><b>03</b> Custody</span></div>
        {error && <div className="inline-error" role="alert">{error}</div>}
        {optionsError && <div className="inline-error" role="alert">{optionsError}</div>}
        {message && <div className="inline-success" role="status">{message}</div>}
        {cashWarning && <div className="warning-box"><strong>High-cash compliance check</strong><span>Cash receipt at or above ₹20,000. Confirm current Section 269ST rules and thresholds with your CA.</span></div>}
        <form onSubmit={submit}>
          <div className="form-grid">
            <div className="exchange-option-field"><label htmlFor="exchange-vendor">Vendor</label><select id="exchange-vendor" value={vendorId} onChange={(event) => setVendorId(event.target.value)} required><option value="">{optionsLoading ? "Loading vendors…" : vendors.length ? "Select vendor" : "No vendors configured"}</option>{vendors.map((vendor) => <option value={vendor.id} key={vendor.id}>{vendor.name}</option>)}</select>{!optionsLoading && !optionsError && !vendors.length && <small className="exchange-option-help" role="status">Add a vendor or import the approved vendor workbook from <a href="#vendors">Vendor Master</a>.</small>}</div>
            <div className="exchange-option-field"><label htmlFor="exchange-bank-account">Company bank account (optional)</label><select id="exchange-bank-account" value={bankAccountId} onChange={(event) => setBankAccountId(event.target.value)}><option value="">{optionsLoading ? "Loading bank accounts…" : bankAccounts.length ? "No bank account selected" : "No company accounts configured"}</option>{bankAccounts.map((account) => <option value={account.id} key={account.id}>{account.name} · {account.bankName} •••• {account.accountNoLast4}</option>)}</select>{bankAccountsWarning ? <small className="exchange-option-help" role="status">{bankAccountsWarning}</small> : !optionsLoading && !optionsError && !bankAccounts.length && <small className="exchange-option-help" role="status">Optional. Transfers can be recorded without linking a company bank account.</small>}</div>
            <label>Date<input type="date" value={date} onChange={(event) => setDate(event.target.value)} required /></label>
            <label>Transfer amount (₹)<input type="number" min="1" step="1" value={amount} onChange={(event) => setAmount(event.target.value)} required /></label>
            <label>UTR / reference<input value={utr} onChange={(event) => setUtr(event.target.value)} required /></label>
            <label>Purpose<select value={purpose} onChange={(event) => setPurpose(event.target.value)}><option>Site expenses</option><option>Wages</option><option>Petty purchases</option></select></label>
          </div>
          <hr />
          <p className="eyebrow">Cash received, if received now</p>
          <div className="form-grid">
            <label>Cash received (₹)<input inputMode="decimal" value={received} onChange={(event) => setReceived(event.target.value)} placeholder="0.00" /></label>
            <label>Received by (person)<input required={receiptPaise > 0} value={receivedBy} onChange={(event) => setReceivedBy(event.target.value)} placeholder="Name of the person receiving cash" /></label>
            {receiptPaise > 0 && <label>Received by (cash ledger)<select aria-label="Received by cash ledger" value={receiptCustodyId} onChange={(event) => setReceiptCustodyId(event.target.value)} required><option value="">Select Home or Office ledger</option>{custodies.map((custody) => <option value={custody.id} key={custody.id}>{custody.name} · current balance {rupees(custody.balancePaise)}</option>)}</select></label>}
          </div>
          {receiptPaise > 0 && <div className={`split-check ${splitMatches ? "match" : "mismatch"}`}>{splitMatches ? `The full receipt will be credited immediately to ${custodies.find((custody) => custody.id === receiptCustodyId)?.name}.` : "Choose the Home or Office ledger that physically received the cash."}</div>}
          <div className="distribution-progress"><div><span>Distribution progress</span><strong>{receiptPaise ? `${Math.min(100, Math.round(splitPaise / receiptPaise * 100))}%` : "Not started"}</strong></div><span className="progress-track"><i style={{ width: `${receiptPaise ? Math.min(100, splitPaise / receiptPaise * 100) : 0}%` }} /></span></div>
          <div className="exchange-submit"><span>{receiptPaise > 0 ? "Cash is credited to the selected ledger immediately. Use Cash register → Move / spend to record later movements." : "Add cash received now, or save the bank transfer by itself."}</span><button className="primary-button" type="submit" disabled={optionsLoading || (receiptPaise > 0 && (!splitMatches || !custodies.length))}>Review and save</button></div>
        </form>
      </section>
    </main>
  );
}

function CustodyPage({ cashRegister = false, userRole, focusLedger }: { cashRegister?: boolean; userRole?: UserRole; focusLedger?: "home" | "office" }) {
  const [accounts, setAccounts] = useState<Array<{ id: string; name: string; balancePaise: string; active?: boolean }>>([]);
  const [entries, setEntries] = useState<Array<{
    id: string;
    date: string;
    custodyId: string;
    custodyName: string;
    direction: "in" | "out";
    amountPaise: string;
    runningPaise: string;
    reason: string;
    reference: string | null;
    counterparty: string | null;
    purpose: string | null;
    note: string | null;
    handedTo: string | null;
    acknowledgement: string | null;
    state: string;
    userName?: string | null;
    sourceLots?: Array<{ lotId: string; amountPaise: string; sourceLabel: string; vendorName: string | null; utr: string }>;
  }>>([]);
  const [inTransit, setInTransit] = useState<Array<{
    id: string;
    movementId: string;
    sourceType: string;
    date: string;
    amountPaise: string;
    purpose: string | null;
    counterpartySnapshot: string | null;
    fromAccount: string | null;
    sourceLots: Array<{ vendorName: string | null; sourceLabel: string }>;
  }>>([]);
  const [ledgerOpeningPaise, setLedgerOpeningPaise] = useState("0");
  const [ledgerClosingPaise, setLedgerClosingPaise] = useState("0");
  const [ledgerFrom, setLedgerFrom] = useState("");
  const [ledgerTo, setLedgerTo] = useState("");
  const [ledgerPage, setLedgerPage] = useState(1);
  const [ledgerTotal, setLedgerTotal] = useState(0);
  const [summary, setSummary] = useState<Summary>();
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [selectedAccount, setSelectedAccount] = useState("");
  const [acknowledging, setAcknowledging] = useState("");
  const [message, setMessage] = useState("");
  const [transferOpen, setTransferOpen] = useState(false);
  const [transferSourceId, setTransferSourceId] = useState("");
  const [returnPayment, setReturnPayment] = useState<{ id: string; amountPaise: string }>();
  const loadCustody = useCallback(async () => {
    try {
      setLoading(true);
      setError("");
      if (focusLedger) {
        const [cashLedger, dashboard] = await Promise.all([
          api("/api/cash-ledger/accounts"),
          api("/api/dashboard/summary"),
        ]);
        const activeAccounts = cashLedger.items.filter((account: { active?: boolean }) => account.active !== false);
        const focusedAccount = activeAccounts.find((account: { name: string }) =>
          focusLedger === "home" ? /home/i.test(account.name) : /office/i.test(account.name),
        );
        if (!focusedAccount) throw new Error(`${focusLedger === "home" ? "Home Custody" : "Office Cash Box"} ledger is unavailable.`);
        setAccounts(activeAccounts);
        setSelectedAccount(focusedAccount.id);
        setSummary(dashboard);
        const params = new URLSearchParams({ page: String(ledgerPage), pageSize: "50" });
        if (ledgerFrom) params.set("from", ledgerFrom);
        if (ledgerTo) params.set("to", ledgerTo);
        const ledger = await api(`/api/cash-ledger/accounts/${encodeURIComponent(focusedAccount.id)}/entries?${params}`);
        setEntries(ledger.items.map((entry: any) => ({
          id: entry.id,
          date: entry.date,
          custodyId: focusedAccount.id,
          custodyName: focusedAccount.name,
          direction: entry.direction,
          amountPaise: entry.amountPaise,
          runningPaise: entry.runningPaise,
          reason: entry.type,
          reference: entry.reversesId,
          counterparty: entry.counterparty,
          purpose: entry.purpose,
          note: null,
          handedTo: null,
          acknowledgement: null,
          state: entry.state,
          userName: entry.userName,
          sourceLots: entry.sourceLots,
        })));
        setInTransit(ledger.inTransit);
        setLedgerOpeningPaise(ledger.openingBalancePaise);
        setLedgerClosingPaise(ledger.closingBalancePaise);
        setLedgerTotal(ledger.total);
      } else {
        const [custody, dashboard, ledger] = await Promise.all([
          api("/api/custody"),
          api("/api/dashboard/summary"),
          api("/api/custody/entries"),
        ]);
        const activeAccounts = custody.items.filter((account: { active?: boolean }) => account.active !== false);
        setAccounts(activeAccounts);
        setSummary(dashboard);
        setEntries(ledger.items);
        setInTransit([]);
        setLedgerTotal(ledger.items.length);
      }
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Unable to load custody data");
    } finally {
      setLoading(false);
    }
  }, [focusLedger, ledgerFrom, ledgerPage, ledgerTo]);
  useEffect(() => { void loadCustody(); }, [loadCustody]);
  const title = cashRegister ? "Cash register" : focusLedger === "home" ? "Home Custody" : focusLedger === "office" ? "Office Cash Box" : "Custody accounts";
  if (loading) return <main className="workspace-main"><div className="list-skeleton"><div /><div /><div /></div></main>;
  if (error) return <main className="workspace-main"><div className="inline-error" role="alert">{error}<button onClick={() => location.reload()}>Retry</button></div></main>;
  const cashTotal = accounts.reduce((sum, account) => sum + BigInt(account.balancePaise), 0n);
  const displayedAccounts = focusLedger ? accounts.filter((account) => account.id === selectedAccount) : accounts;
  const visibleEntries = entries.filter((entry) => !selectedAccount || entry.custodyId === selectedAccount);
  const transitTotalPaise = inTransit.reduce((sum, entry) => sum + BigInt(entry.amountPaise), 0n);
  async function acknowledge(entry: (typeof entries)[number]) {
    const acknowledgement = window.prompt(`Confirm cash received by ${entry.handedTo ?? "custodian"}:`);
    if (acknowledgement === null) return;
    if (acknowledgement.trim().length < 2) {
      setError("Enter an acknowledgement of at least two characters.");
      return;
    }
    try {
      setAcknowledging(entry.id);
      setError("");
      await api(`/api/distributions/${entry.id}/acknowledge`, {
        method: "POST",
        body: JSON.stringify({ acknowledgement: acknowledgement.trim() }),
      });
      await loadCustody();
      setMessage("Cash distribution acknowledged.");
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Unable to acknowledge distribution");
    } finally {
      setAcknowledging("");
    }
  }
  async function decideTransit(entry: (typeof inTransit)[number], decision: "acknowledge" | "reject") {
    const text = window.prompt(
      decision === "acknowledge" ? "Acknowledgement for cash received:" : "Reason for rejecting this cash transfer:",
    );
    if (text === null) return;
    if (text.trim().length < 2) {
      setError(decision === "acknowledge" ? "Enter an acknowledgement of at least two characters." : "Enter a rejection reason.");
      return;
    }
    try {
      setAcknowledging(entry.id);
      setError("");
      const distribution = entry.sourceType === "CASH_DISTRIBUTION";
      const endpoint = distribution
        ? `/api/distributions/${encodeURIComponent(entry.id)}/${decision}`
        : `/api/custody/transfers/${encodeURIComponent(entry.id)}/${decision}`;
      await api(endpoint, {
        method: "POST",
        body: JSON.stringify(decision === "acknowledge" ? { acknowledgement: text.trim() } : { reason: text.trim() }),
      });
      await loadCustody();
      setMessage(decision === "acknowledge" ? "Cash receipt acknowledged." : "Cash transfer rejected and returned to the sender.");
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : `Unable to ${decision} cash transfer`);
    } finally {
      setAcknowledging("");
    }
  }
  async function exportEntries() {
    const csvCell = (value: unknown) => {
      let text = value == null ? "" : String(value);
      if (/^[\t\r ]*[=+\-@]/.test(text)) text = `'${text}`;
      return `"${text.replaceAll('"', '""')}"`;
    };
    let rowsToExport = visibleEntries;
    if (focusLedger && selectedAccount) {
      const params = new URLSearchParams({ pageSize: "200" });
      if (ledgerFrom) params.set("from", ledgerFrom);
      if (ledgerTo) params.set("to", ledgerTo);
      const firstPage = await api(`/api/cash-ledger/accounts/${encodeURIComponent(selectedAccount)}/entries?${params}&page=1`);
      rowsToExport = [...firstPage.items];
      for (let page = 2; rowsToExport.length < firstPage.total; page += 1) {
        const nextPage = await api(`/api/cash-ledger/accounts/${encodeURIComponent(selectedAccount)}/entries?${params}&page=${page}`);
        rowsToExport.push(...nextPage.items);
      }
    }
    const rows = [
      ["Date", "Cash ledger", "Direction", "Amount (INR)", "Balance after (INR)", "Entry type", "Counterparty", "Source", "UTR", "User", "Purpose", "Note", "Reference", "Status"],
      ...rowsToExport.map((entry: any) => [
        String(entry.date).slice(0, 10),
        entry.custodyName ?? accounts.find((account) => account.id === selectedAccount)?.name ?? "",
        entry.direction === "in" ? "Cash in" : "Cash out",
        (Number(entry.amountPaise) / 100).toFixed(2),
        (Number(entry.runningPaise) / 100).toFixed(2),
        entry.type ?? entry.reason,
        entry.counterparty,
        entry.sourceLots?.map((lot: { sourceLabel: string }) => lot.sourceLabel).join("; "),
        entry.sourceLots?.map((lot: { utr: string }) => lot.utr).join("; "),
        entry.userName,
        entry.purpose,
        entry.note,
        entry.reference,
        entry.state.replaceAll("_", " "),
      ]),
    ];
    const csv = rows.map((row) => row.map(csvCell).join(",")).join("\r\n");
    const link = document.createElement("a");
    link.href = URL.createObjectURL(new Blob([csv], { type: "text/csv;charset=utf-8" }));
    link.download = "swift-cash-ledger.csv";
    link.click();
    window.setTimeout(() => URL.revokeObjectURL(link.href), 1000);
  }
  return (
    <main className="workspace-main">
      <header className="page-heading"><div><p className="eyebrow">Cash control</p><h1>{title}</h1><p>{focusLedger ? `Review this ledger's transactions or move / spend cash directly from ${title}.` : "Choose the ledger holding cash to move it to Home, Office, or another place, or record cash spent."}</p></div><div className="page-actions">{userRole !== "CEO" && <button className="secondary-button" type="button" onClick={() => { setTransferSourceId(focusLedger ? selectedAccount : ""); setTransferOpen(true); }}>Cash Distribution &amp; Transfers</button>}<a className="primary-button" href="#exchange"><Plus size={16} /> New exchange</a></div></header>
      {message && <div className="inline-success" role="status">{message}</div>}
      {cashRegister && <section className="cash-register-summary"><div><span>Cash in custody</span><strong>{rupees(cashTotal.toString())}</strong></div><div><span>Unallocated cash</span><strong>{rupees(summary?.unallocatedPaise ?? "0")}</strong></div><div><span>Physical count</span><strong>Not counted</strong></div><button className="secondary-button"><ClipboardCheck size={16} /> Count and close</button></section>}
      {focusLedger && <section className="cash-ledger-position panel" aria-label={`${title} balance summary`}>
        <div><span>Opening before filter</span><strong>{rupees(ledgerOpeningPaise)}</strong></div>
        <div><span>Closing balance</span><strong>{rupees(ledgerClosingPaise)}</strong></div>
        <div><span>In transit (not spendable)</span><strong>{rupees(transitTotalPaise.toString())}</strong></div>
      </section>}
      {!accounts.length ? <section className="panel"><EmptyState title="No custody accounts" detail="Add named custody accounts before distributing receipt cash." /></section> : (
        <div className="custody-card-grid">{displayedAccounts.map((account) => <article className="panel custody-card" key={account.id}><div className="custody-card-header"><span className="kpi-icon blue"><Wallet size={17} /></span></div><p>{account.name}</p><strong>{rupees(account.balancePaise)}</strong><small>Available cash balance</small><div className="custody-card-actions">{userRole !== "CEO" && !/cash pool/i.test(account.name) && <button className="secondary-button" type="button" aria-label={`Move or spend cash from ${account.name}`} onClick={() => { setTransferSourceId(account.id); setTransferOpen(true); }}><ArrowLeftRight size={13} /> Move / spend</button>}<button className="text-button" type="button" onClick={() => { setSelectedAccount(account.id); document.getElementById("custody-ledger-history")?.scrollIntoView({ behavior: "smooth" }); }}>View transactions <ArrowUpRight size={14} /></button></div></article>)}</div>
      )}
      {focusLedger && inTransit.length > 0 && <section className="panel transit-panel">
        <PanelTitle eyebrow="Not spendable by receiver" title="Cash in transit" />
        <div className="transit-list">{inTransit.map((entry) => <article key={entry.movementId}>
          <div><strong>{rupees(entry.amountPaise)}</strong><span>{entry.fromAccount ? `From ${entry.fromAccount}` : "Incoming cash"}</span></div>
          <div><strong>{entry.counterpartySnapshot ?? entry.purpose ?? "Cash transfer"}</strong><small>{entry.sourceLots.map((lot) => lot.sourceLabel).filter(Boolean).join(" · ") || "unattributed"}</small></div>
          <span>{new Date(entry.date).toLocaleDateString("en-IN")}</span>
          {userRole !== "CEO" ? <div className="transit-actions">
            <button className="secondary-button" type="button" disabled={acknowledging === entry.id} onClick={() => void decideTransit(entry, "acknowledge")}>Acknowledge</button>
            <button className="text-button" type="button" disabled={acknowledging === entry.id} onClick={() => void decideTransit(entry, "reject")}>Reject</button>
          </div> : <span className="status-pill">in transit</span>}
        </article>)}</div>
      </section>}
      <section id="custody-ledger-history" className="panel table-panel"><div className="list-toolbar"><PanelTitle eyebrow={focusLedger ? title : "Cash distribution ledger"} title={focusLedger ? `${title} activity` : "Cash activity"} /><div className="panel-actions">
        {!focusLedger && <label>Cash ledger<select aria-label="Filter cash ledger by account" value={selectedAccount} onChange={(event) => setSelectedAccount(event.target.value)}><option value="">All ledgers</option>{accounts.map((account) => <option value={account.id} key={account.id}>{account.name}</option>)}</select></label>}
        {focusLedger && <div className="cash-ledger-date-filter"><label>From<input type="date" aria-label="Cash ledger start date" value={ledgerFrom} onChange={(event) => { setLedgerFrom(event.target.value); setLedgerPage(1); }} /></label><label>To<input type="date" aria-label="Cash ledger end date" value={ledgerTo} onChange={(event) => { setLedgerTo(event.target.value); setLedgerPage(1); }} /></label></div>}
        <button className="secondary-button" type="button" onClick={() => void exportEntries()} disabled={focusLedger ? !ledgerTotal : !visibleEntries.length}>Download CSV</button>
        {focusLedger && <button className="secondary-button" type="button" onClick={() => window.print()}>Print</button>}
      </div></div>
        {!visibleEntries.length ? <EmptyState title="No cash activity recorded" detail="Receipts, movements and payments will appear here." /> : <div className={`vendor-table-wrap ${focusLedger ? "cash-ledger-table-wrap" : ""}`}><table className={`data-table ${focusLedger ? "cash-ledger-table" : ""}`}><thead><tr><th>Date</th><th>Cash ledger</th><th>Movement</th><th>Amount</th><th>Balance after</th><th>Entry / source trace</th><th>Status</th><th>Action</th></tr></thead><tbody>{visibleEntries.map((entry) => {
          const movementLabel = entry.reason === "TRANSFER" || entry.reason === "custody-transfer" ? "Cash transfer" : entry.reason === "PAYMENT" ? "Cash payment" : entry.direction === "in" ? "Cash in" : "Cash out";
          const counterparty = entry.counterparty ?? entry.handedTo ?? entry.reason.replaceAll("_", " ");
          const sourceTrace = entry.sourceLots?.map((lot) => `${lot.sourceLabel} · ${lot.utr}`).join(" / ");
          const details = [entry.purpose, entry.note, sourceTrace, entry.userName ? `By ${entry.userName}` : null, entry.acknowledgement ?? entry.reference].filter(Boolean).join(" · ");
          return <tr key={entry.id}><td data-label="Date">{String(entry.date).slice(0, 10)}</td><td data-label="Cash ledger">{entry.custodyName}</td><td data-label="Movement"><span className={`entry-type ${entry.direction === "in" ? "receipt" : "transfer"}`}>{movementLabel}</span></td><td data-label="Amount" className="amount-cell">{rupees(entry.amountPaise)}</td><td data-label="Balance after" className="amount-cell">{rupees(entry.runningPaise)}</td><td data-label="Entry / source trace"><strong>{counterparty}</strong><small>{details || "—"}</small></td><td data-label="Status"><span className="status-pill">{entry.state.replaceAll("_", " ").toLowerCase()}</span></td><td data-label="Action">{entry.state === "PENDING_ACKNOWLEDGEMENT" && entry.reason === "distribution" ? <button className="text-button" type="button" disabled={acknowledging === entry.id} onClick={() => void acknowledge(entry)}>{acknowledging === entry.id ? "Saving…" : "Acknowledge"}</button> : focusLedger && entry.reason === "PAYMENT" && entry.direction === "out" && userRole !== "CEO" ? <button className="text-button" type="button" onClick={() => setReturnPayment({ id: entry.id, amountPaise: entry.amountPaise })}>Record return</button> : "—"}</td></tr>;
        })}</tbody></table></div>}
        {focusLedger && ledgerTotal > 50 && <nav className="cash-ledger-pagination" aria-label="Cash ledger pages"><span>Page {ledgerPage} of {Math.ceil(ledgerTotal / 50)} · {ledgerTotal} entries</span><div><button className="secondary-button" type="button" disabled={ledgerPage <= 1} onClick={() => setLedgerPage((page) => page - 1)}>Previous</button><button className="secondary-button" type="button" disabled={ledgerPage >= Math.ceil(ledgerTotal / 50)} onClick={() => setLedgerPage((page) => page + 1)}>Next</button></div></nav>}
      </section>
      {transferOpen && <CashDistributionTransferModal accounts={accounts} initialSourceId={transferSourceId} unallocatedPaise={summary?.unallocatedPaise ?? "0"} userRole={userRole} onClose={() => setTransferOpen(false)} onSaved={async () => { setTransferOpen(false); setMessage("Cash ledger updated."); await loadCustody(); }} />}
      {returnPayment && <CashReturnModal movementId={returnPayment.id} originalAmountPaise={returnPayment.amountPaise} onClose={() => setReturnPayment(undefined)} onSaved={async () => { setReturnPayment(undefined); setMessage("Cash return recorded against the original payment."); await loadCustody(); }} />}
    </main>
  );
}

function CashDistributionTransferModal({
  accounts,
  initialSourceId,
  unallocatedPaise,
  userRole,
  onClose,
  onSaved,
}: {
  accounts: Array<{ id: string; name: string; balancePaise: string; active?: boolean }>;
  initialSourceId: string;
  unallocatedPaise: string;
  userRole?: UserRole;
  onClose: () => void;
  onSaved: () => Promise<void>;
}) {
  const [tab, setTab] = useState<"split" | "transfer">("transfer");
  const cashAccounts = accounts.filter((account) => account.active !== false && !/cash pool/i.test(account.name));
  const home = cashAccounts.find((account) => /home/i.test(account.name));
  const office = cashAccounts.find((account) => /office/i.test(account.name));
  const [fromCustodyId, setFromCustodyId] = useState(initialSourceId);
  const [toCustodyId, setToCustodyId] = useState("");
  const [destinationMode, setDestinationMode] = useState<"custody" | "external" | "party">("custody");
  const [externalDestination, setExternalDestination] = useState("");
  const [partyId, setPartyId] = useState("");
  const [parties, setParties] = useState<Array<{ id: string; name: string; kind: string }>>([]);
  const [purpose, setPurpose] = useState("");
  const [amount, setAmount] = useState("");
  const [date, setDate] = useState(dateInputValue(new Date()));
  const [note, setNote] = useState("");
  const [splitAllocations, setSplitAllocations] = useState<Record<string, string>>({});
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const source = cashAccounts.find((account) => account.id === fromCustodyId) ?? home ?? office ?? cashAccounts[0];
  const destination = cashAccounts.find((account) => account.id === toCustodyId && account.id !== source?.id)
    ?? cashAccounts.find((account) => account.id !== source?.id);
  const amountPaise = (() => {
    try { return amount === "" ? 0 : amountToPaise(amount); } catch { return 0; }
  })();
  const splitAmountPaise = (custodyId: string) => {
    try { return splitAllocations[custodyId] ? amountToPaise(splitAllocations[custodyId]) : 0; } catch { return 0; }
  };
  const splitTotal = cashAccounts.reduce((total, account) => total + splitAmountPaise(account.id), 0);
  const splitRemaining = BigInt(unallocatedPaise) - BigInt(splitTotal);

  useEffect(() => {
    if (destinationMode !== "party") return;
    api("/api/parties").then((response) => setParties(response.items.filter((party: { active: boolean }) => party.active)))
      .catch((caught) => setError(caught instanceof Error ? caught.message : "Unable to load parties"));
  }, [destinationMode]);

  async function submit(event: FormEvent) {
    event.preventDefault();
    setError("");
    if (!source) {
      setError("Select an active source cash ledger.");
      return;
    }

    if (!amount || amountPaise <= 0) {
      setError("Enter a transfer amount greater than zero.");
      return;
    }
    if (destinationMode === "custody" && (!destination || destination.id === source.id)) {
      setError("Choose a destination cash ledger different from the source.");
      return;
    }
    if (destinationMode === "external" && (!externalDestination.trim() || !purpose.trim())) {
      setError("Enter the place or person receiving the cash and its purpose.");
      return;
    }
    if (destinationMode === "party" && (!partyId || !purpose.trim())) {
      setError("Select a party and enter the payment purpose.");
      return;
    }
    setSaving(true);
    try {
      await api("/api/custody/transfers", {
        method: "POST",
        body: JSON.stringify({
          fromCustodyId: source.id,
          ...(destinationMode === "custody"
            ? { toCustodyId: destination?.id }
            : destinationMode === "party"
              ? { partyId, purpose: purpose.trim() }
              : { externalDestination: externalDestination.trim(), purpose: purpose.trim() }),
          amountPaise,
          date,
          note: note || undefined,
          idempotencyKey: crypto.randomUUID(),
        }),
      });
      await onSaved();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Unable to record cash transfer");
    } finally {
      setSaving(false);
    }
  }

  async function submitSplit(event: FormEvent) {
    event.preventDefault();
    setError("");
    if (splitTotal <= 0) {
      setError("Enter an amount to allocate to a cash ledger.");
      return;
    }
    if (splitRemaining < 0n) {
      setError("The split exceeds the unallocated cash pool.");
      return;
    }
    const allocations = cashAccounts
      .map((account) => ({ custodyId: account.id, amountPaise: splitAmountPaise(account.id) }))
      .filter((allocation) => allocation.amountPaise > 0);
    setSaving(true);
    try {
      await api("/api/cash-pool/split", {
        method: "POST",
        body: JSON.stringify({ date, allocations, idempotencyKey: crypto.randomUUID() }),
      });
      await onSaved();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Unable to split unallocated cash");
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="modal-backdrop" role="presentation">
      <section className="modal-panel cash-transfer-modal" role="dialog" aria-modal="true" aria-labelledby="cash-transfer-title">
        <div className="panel-heading"><h2 id="cash-transfer-title">Cash Distribution &amp; Transfers</h2><button className="icon-button" type="button" aria-label="Close" onClick={onClose}><X size={18} /></button></div>
        <div className="ledger-tabs"><button type="button" className={tab === "split" ? "active" : ""} onClick={() => setTab("split")}>Split Unallocated Pool</button><button type="button" className={tab === "transfer" ? "active" : ""} onClick={() => setTab("transfer")}>Move / spend cash</button></div>
        {tab === "split" ? (
          <form className="cash-transfer-form" onSubmit={submitSplit}>
            <p className="cash-transfer-intro">Allocate unassigned receipts to any active cash ledger. The original receipt and each custody entry remain linked.</p>
            <aside className="cash-transfer-preview"><p>Available unallocated pool</p><strong>{rupees(unallocatedPaise)}</strong></aside>
            {cashAccounts.map((account) => <label key={account.id}>Allocate to {account.name} (₹)<input inputMode="decimal" value={splitAllocations[account.id] ?? ""} onChange={(event) => setSplitAllocations((current) => ({ ...current, [account.id]: event.target.value }))} placeholder="0.00" /></label>)}
            <label>Date Cash Distributed<input type="date" max={dateInputValue(new Date())} value={date} onChange={(event) => setDate(event.target.value)} /></label>
            <aside className={`cash-transfer-preview ${splitRemaining < 0n ? "invalid" : ""}`}><p>Allocation preview</p><ol><li>Total to allocate <b>{rupees(String(splitTotal))}</b></li><li>Remaining unallocated <b>{rupees(String(splitRemaining > 0n ? splitRemaining : 0n))}</b></li></ol></aside>
            {error && <p className="opening-error" role="alert">{error}</p>}
            <div className="modal-actions"><button type="button" className="secondary-button" onClick={onClose}>Cancel</button><button className="primary-button" type="submit" disabled={saving || userRole === "CEO" || BigInt(unallocatedPaise) <= 0n || splitTotal <= 0 || splitRemaining < 0n}>{saving ? "Saving…" : "Allocate cash"}</button></div>
          </form>
        ) : (
          <form className="cash-transfer-form" onSubmit={submit}>
            <p className="cash-transfer-intro">Start with the ledger holding the cash. Choose another ledger to transfer it, or choose an outside person or place to record cash spent.</p>
            <label>Cash source ledger<select aria-label="Cash paid from" value={source?.id ?? ""} onChange={(event) => setFromCustodyId(event.target.value)} required><option value="" disabled>Select source ledger</option>{cashAccounts.map((account) => <option value={account.id} key={account.id}>{account.name} · available {rupees(account.balancePaise)}</option>)}</select></label>
            <label>Movement type<select aria-label="Movement type" value={destinationMode} onChange={(event) => setDestinationMode(event.target.value as "custody" | "external" | "party")}><option value="custody">Move to another cash ledger</option><option value="party">Pay a recorded person, place or expense party</option><option value="external">Pay / hand cash to an unlisted place or person</option></select></label>
            {destinationMode === "custody" ? (
              <label>Cash received at<select aria-label="Cash received at" value={destination?.id ?? ""} onChange={(event) => setToCustodyId(event.target.value)} required><option value="" disabled>Select destination ledger</option>{cashAccounts.filter((account) => account.id !== source?.id).map((account) => <option value={account.id} key={account.id}>{account.name} · {rupees(account.balancePaise)}</option>)}</select></label>
            ) : destinationMode === "party" ? <>
              <label>Party<select aria-label="Cash payment party" value={partyId} onChange={(event) => setPartyId(event.target.value)} required><option value="">Select a recorded party</option>{parties.map((party) => <option key={party.id} value={party.id}>{party.name} · {party.kind.replaceAll("_", " ").toLowerCase()}</option>)}</select></label>
              <label>Purpose<input value={purpose} onChange={(event) => setPurpose(event.target.value)} placeholder="e.g. wages, supplies, site expenses" required /></label>
            </> : <>
              <label>Paid / handed to<input value={externalDestination} onChange={(event) => setExternalDestination(event.target.value)} placeholder="e.g. site supervisor, supplier, project site" required /></label>
              <label>Purpose<input value={purpose} onChange={(event) => setPurpose(event.target.value)} placeholder="e.g. wages, supplies, site expenses" required /></label>
            </>}
            <label>Amount to Pay (₹)<input inputMode="decimal" value={amount} onChange={(event) => setAmount(event.target.value)} placeholder="e.g. 2000" /></label>
            <label>Date Cash Paid / Sent<input type="date" max={dateInputValue(new Date())} value={date} onChange={(event) => setDate(event.target.value)} /></label>
            <label className="cash-transfer-note">Note (Optional)<input value={note} onChange={(event) => setNote(event.target.value)} placeholder="Add supporting details" /></label>
            <aside className="cash-transfer-preview"><p>{destinationMode === "custody" ? "Automatic paired ledger entries:" : "Cash-out ledger entry:"}</p><ol><li>{source?.name ?? "Source"} Books: <strong>{destinationMode === "custody" ? `Cash sent to ${destination?.name ?? "destination"}` : `Cash paid to ${destinationMode === "party" ? parties.find((party) => party.id === partyId)?.name ?? "party" : externalDestination || "recipient"}${purpose ? ` · ${purpose}` : ""}`}</strong><b className="cash-out">−{rupees(String(amountPaise))}</b></li>{destinationMode === "custody" && <li>{destination?.name ?? "Destination"} Books: <strong>Cash received from {source?.name ?? "source"}</strong><b className="cash-in">+{rupees(String(amountPaise))}</b></li>}</ol></aside>
            {error && <p className="opening-error" role="alert">{error}</p>}
            <div className="modal-actions"><button type="button" className="secondary-button" onClick={onClose}>Cancel</button><button className="primary-button" type="submit" disabled={saving || userRole === "CEO" || !cashAccounts.length || (destinationMode === "custody" && cashAccounts.length < 2)}>{saving ? "Saving…" : destinationMode === "custody" ? "Record Transfer" : "Record Cash Out"}</button></div>
          </form>
        )}
      </section>
    </div>
  );
}

function CashReturnModal({
  movementId,
  originalAmountPaise,
  onClose,
  onSaved,
}: {
  movementId: string;
  originalAmountPaise: string;
  onClose: () => void;
  onSaved: () => Promise<void>;
}) {
  const [amount, setAmount] = useState((Number(originalAmountPaise) / 100).toFixed(2));
  const [date, setDate] = useState(dateInputValue(new Date()));
  const [note, setNote] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  async function submit(event: FormEvent) {
    event.preventDefault();
    setError("");
    let amountPaise: number;
    try {
      amountPaise = amountToPaise(amount);
      if (amountPaise <= 0) throw new Error("Enter a return amount greater than zero.");
      if (BigInt(amountPaise) > BigInt(originalAmountPaise)) throw new Error("Return cannot exceed the original payment amount.");
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Enter a valid return amount.");
      return;
    }
    setSaving(true);
    try {
      await api(`/api/cash-movements/${encodeURIComponent(movementId)}/returns`, {
        method: "POST",
        body: JSON.stringify({ amountPaise, date, note: note || undefined, idempotencyKey: crypto.randomUUID() }),
      });
      await onSaved();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Unable to record the cash return.");
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="modal-backdrop" role="presentation">
      <section className="modal-panel" role="dialog" aria-modal="true" aria-labelledby="cash-return-title">
        <div className="panel-heading"><h2 id="cash-return-title">Return cash against payment</h2><button className="icon-button" type="button" aria-label="Close" onClick={onClose}><X size={18} /></button></div>
        <form className="cash-transfer-form" onSubmit={(event) => void submit(event)}>
          <p className="cash-transfer-intro">The returned amount restores the original source lots in reverse payment order.</p>
          <aside className="cash-transfer-preview"><p>Original payment</p><strong>{rupees(originalAmountPaise)}</strong></aside>
          <label>Return amount (₹)<input inputMode="decimal" value={amount} onChange={(event) => setAmount(event.target.value)} required /></label>
          <label>Date returned<input type="date" max={dateInputValue(new Date())} value={date} onChange={(event) => setDate(event.target.value)} required /></label>
          <label>Note (optional)<input value={note} onChange={(event) => setNote(event.target.value)} maxLength={500} /></label>
          {error && <p className="opening-error" role="alert">{error}</p>}
          <div className="modal-actions"><button type="button" className="secondary-button" onClick={onClose}>Cancel</button><button className="primary-button" type="submit" disabled={saving}>{saving ? "Saving…" : "Record return"}</button></div>
        </form>
      </section>
    </div>
  );
}

function ExchangesPage({ dateFilter, onDateFilterChange }: { dateFilter: DateFilter; onDateFilterChange: (value: DateFilter) => void }) {
  const [entries, setEntries] = useState<Summary["recentExchanges"]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [query, setQuery] = useState("");
  useEffect(() => {
    let active = true;
    const query = new URLSearchParams({ from: dateFilter.from, to: dateFilter.to });
    api(`/api/dashboard/summary?${query}`)
      .then((data) => { if (active) { setEntries(data.recentExchanges); setError(""); } })
      .catch((caught) => { if (active) setError(caught instanceof Error ? caught.message : "Unable to load exchanges"); })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [dateFilter.from, dateFilter.to]);
  const filtered = entries.filter((entry) => `${entry.vendorName} ${entry.reference} ${entry.type}`.toLowerCase().includes(query.toLowerCase()));
  return (
    <main className="workspace-main">
      <header className="page-heading"><div><p className="eyebrow">Activity</p><h1>Exchanges</h1><p>Recent bank-transfer and cash-receipt legs</p></div><div className="page-actions"><a className="secondary-button" href="#matching">Match transactions</a><a className="primary-button" href="#exchange"><Plus size={16} /> New exchange</a></div></header>
      {error && <div className="inline-error" role="alert">{error}</div>}
      <section className="panel table-panel"><div className="list-toolbar"><label className="inline-search"><Search size={16} /><input value={query} onChange={(event) => setQuery(event.target.value)} placeholder="Search vendor, UTR or type" /></label><DateRangeControl value={dateFilter} onChange={onDateFilterChange} /></div>
        {loading ? <div className="list-skeleton"><div /><div /><div /></div> : !filtered.length ? <EmptyState title={query ? "No entries match" : `No exchanges for ${dateFilter.label.toLowerCase()}`} detail={query ? "Try another search." : "Choose a wider date range or create a new exchange."} action="New exchange" href="#exchange" /> : <div className="recent-table"><div className="recent-table-head"><span>Date</span><span>Vendor</span><span>Type</span><span>Amount</span><span>Status</span></div>{filtered.map((entry) => <a className="recent-table-row" href={`#vendor/${entry.vendorId}`} key={entry.id}><span>{new Date(entry.date).toLocaleDateString("en-IN")}</span><strong>{entry.vendorName}</strong><span className={`entry-type ${entry.type.toLowerCase()}`}>{entry.type}</span><strong className="amount-cell">{rupees(entry.amountPaise)}</strong><span className="status-pill">{entry.state.replaceAll("_", " ").toLowerCase()}</span></a>)}</div>}
      </section>
    </main>
  );
}

type MatchBankEntry = {
  id: string;
  vendorId: string;
  vendorName: string;
  direction: "OUT" | "IN";
  date: string;
  amountPaise: string;
  utr: string;
  purpose: string | null;
  matchedPaise: string;
  pendingPaise: string;
  ageDays: number;
};

type MatchCashEntry = {
  id: string;
  vendorId: string;
  vendorName: string;
  bankDirection: "OUT" | "IN";
  cashType: "CASH_RECEIPT" | "CASH_PAYMENT";
  date: string;
  amountPaise: string;
  matchedPaise: string;
  pendingPaise: string;
  ageDays: number;
};

function ExchangeMatchingPage({ userRole }: { userRole?: UserRole }) {
  const [bankEntries, setBankEntries] = useState<MatchBankEntry[]>([]);
  const [cashEntries, setCashEntries] = useState<MatchCashEntry[]>([]);
  const [selectedBankId, setSelectedBankId] = useState("");
  const [selectedCashId, setSelectedCashId] = useState("");
  const [amount, setAmount] = useState("");
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");

  async function load() {
    try {
      setLoading(true);
      setError("");
      const result = await api("/api/exchange-matches");
      setBankEntries(result.bankEntries);
      setCashEntries(result.cashEntries);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Unable to load pending matches");
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => { void load(); }, []);
  const selectedBank = bankEntries.find((entry) => entry.id === selectedBankId);
  const compatibleCash = cashEntries.filter((entry) => selectedBank
    && entry.vendorId === selectedBank.vendorId
    && entry.bankDirection === selectedBank.direction);
  const selectedCash = compatibleCash.find((entry) => entry.id === selectedCashId);

  async function submit(event: FormEvent) {
    event.preventDefault();
    setError("");
    setMessage("");
    if (!selectedBank || !selectedCash) {
      setError("Select one bank entry and a compatible cash entry for the same vendor.");
      return;
    }
    let amountPaise: number;
    try {
      amountPaise = amountToPaise(amount);
      if (amountPaise <= 0) throw new Error("Enter a match amount greater than zero.");
      if (BigInt(amountPaise) > BigInt(selectedBank.pendingPaise)
        || BigInt(amountPaise) > BigInt(selectedCash.pendingPaise)) {
        throw new Error("Match amount exceeds the pending amount on one of the selected entries.");
      }
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Enter a valid match amount.");
      return;
    }
    try {
      setSaving(true);
      await api("/api/exchange-matches", {
        method: "POST",
        body: JSON.stringify({
          bankEntryId: selectedBank.id,
          ...(selectedCash.cashType === "CASH_RECEIPT"
            ? { cashReceiptId: selectedCash.id }
            : { cashMovementId: selectedCash.id }),
          amountPaise,
          idempotencyKey: crypto.randomUUID(),
        }),
      });
      setMessage("Match saved. Matching does not change bank or cash balances.");
      setSelectedCashId("");
      setAmount("");
      await load();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Unable to save the match.");
    } finally {
      setSaving(false);
    }
  }

  return (
    <main className="workspace-main">
      <header className="page-heading"><div><p className="eyebrow">Reconciliation</p><h1>Match bank and cash</h1><p>Link explicit vendor bank and cash entries. Partial matches can be added more than once.</p></div><button className="secondary-button" type="button" onClick={() => void load()} disabled={loading}>Refresh</button></header>
      {message && <div className="inline-success" role="status">{message}</div>}
      {error && <div className="inline-error" role="alert">{error}</div>}
      {loading ? <div className="list-skeleton"><div /><div /><div /></div> : (
        <div className="vendor-detail-grid">
          <section className="panel table-panel">
            <div className="panel-heading"><div><p className="eyebrow">Unmatched amounts</p><h2>Bank entries</h2></div></div>
            {!bankEntries.length ? <EmptyState title="No pending bank amounts" detail="Posted bank entries with an unallocated amount appear here." /> : (
              <div className="vendor-table-wrap"><table className="data-table"><thead><tr><th>Select</th><th>Date / UTR</th><th>Vendor</th><th>Pending</th><th>Age</th></tr></thead><tbody>
                {bankEntries.map((entry) => <tr key={entry.id}><td><input aria-label={`Select bank entry ${entry.utr}`} type="radio" name="bank-match" checked={selectedBankId === entry.id} onChange={() => { setSelectedBankId(entry.id); setSelectedCashId(""); }} /></td><td><strong>{entry.date} · {entry.utr}</strong><small>{entry.direction === "OUT" ? "Bank paid vendor" : "Bank received from vendor"}</small></td><td>{entry.vendorName}</td><td>{rupees(entry.pendingPaise)}</td><td>{entry.ageDays} days</td></tr>)}
              </tbody></table></div>
            )}
          </section>
          <section className="panel table-panel">
            <div className="panel-heading"><div><p className="eyebrow">Same-vendor counterpart</p><h2>Cash entries</h2></div></div>
            {!compatibleCash.length ? <EmptyState title={selectedBank ? "No compatible pending cash entries" : "Select a bank entry first"} detail="Outgoing bank payments match cash receipts; incoming bank receipts match cash payments." /> : (
              <div className="vendor-table-wrap"><table className="data-table"><thead><tr><th>Select</th><th>Date / type</th><th>Vendor</th><th>Pending</th><th>Age</th></tr></thead><tbody>
                {compatibleCash.map((entry) => <tr key={entry.id}><td><input aria-label={`Select cash entry ${entry.id}`} type="radio" name="cash-match" checked={selectedCashId === entry.id} onChange={() => setSelectedCashId(entry.id)} /></td><td><strong>{entry.date} · {entry.cashType === "CASH_RECEIPT" ? "Cash received" : "Cash paid"}</strong><small>{entry.cashType.replaceAll("_", " ")}</small></td><td>{entry.vendorName}</td><td>{rupees(entry.pendingPaise)}</td><td>{entry.ageDays} days</td></tr>)}
              </tbody></table></div>
            )}
            {userRole === "OWNER" || userRole === "ACCOUNTS" ? <form className="opening-modal-form" onSubmit={(event) => void submit(event)}>
              <label>Amount to match (₹)<input inputMode="decimal" value={amount} onChange={(event) => setAmount(event.target.value)} required /></label>
              {selectedBank && selectedCash && <p className="opening-intro">Pending: bank {rupees(selectedBank.pendingPaise)} · cash {rupees(selectedCash.pendingPaise)}. Available since {Math.min(selectedBank.ageDays, selectedCash.ageDays)}–{Math.max(selectedBank.ageDays, selectedCash.ageDays)} days ago.</p>}
              <button className="primary-button" type="submit" disabled={saving || !selectedBank || !selectedCash}>{saving ? "Saving…" : "Save match"}</button>
            </form> : <p className="approval-note">CEO access is read-only. Ask Owner or Accounts to record a match.</p>}
          </section>
        </div>
      )}
    </main>
  );
}

function AuditLogPage() {
  const [data, setData] = useState<AuditResponse>();
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [page, setPage] = useState(1);
  const [reloadToken, setReloadToken] = useState(0);
  const [filters, setFilters] = useState({ search: "", action: "", entity: "", from: "", to: "" });
  const [draft, setDraft] = useState(filters);

  useEffect(() => {
    let active = true;
    const query = new URLSearchParams({ page: String(page), pageSize: "25" });
    for (const [key, value] of Object.entries(filters)) {
      if (value) query.set(key, value);
    }
    setLoading(true);
    api(`/api/audit?${query}`)
      .then((result: AuditResponse) => { if (active) { setData(result); setError(""); } })
      .catch((caught) => { if (active) setError(caught instanceof Error ? caught.message : "Unable to load audit history"); })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [filters, page, reloadToken]);

  function applyFilters(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setPage(1);
    setFilters({ ...draft });
  }

  function clearFilters() {
    const empty = { search: "", action: "", entity: "", from: "", to: "" };
    setDraft(empty);
    setFilters(empty);
    setPage(1);
  }

  return (
    <main className="workspace-main audit-page">
      <header className="page-heading">
        <div><p className="eyebrow">Control · Audit trail</p><h1>Audit log</h1><p>Search the recorded financial and account actions, including who made each change and its before-and-after details.</p></div>
      </header>
      {error && data && <div className="inline-error" role="alert">{error}</div>}
      <section className="panel audit-panel">
        <form className="audit-filters" onSubmit={applyFilters}>
          <label className="inline-search"><Search size={16} /><input aria-label="Search audit log" value={draft.search} onChange={(event) => setDraft((current) => ({ ...current, search: event.target.value }))} placeholder="Search action, record, person…" /></label>
          <label>Action<select aria-label="Filter audit log by action" value={draft.action} onChange={(event) => setDraft((current) => ({ ...current, action: event.target.value }))}><option value="">All actions</option>{(data?.filters.actions ?? []).map((action) => <option key={action} value={action}>{formatAuditAction(action)}</option>)}</select></label>
          <label>Record type<select aria-label="Filter audit log by record type" value={draft.entity} onChange={(event) => setDraft((current) => ({ ...current, entity: event.target.value }))}><option value="">All record types</option>{(data?.filters.entities ?? []).map((entity) => <option key={entity} value={entity}>{entity}</option>)}</select></label>
          <label>From<input type="date" aria-label="Audit log from date" value={draft.from} max={draft.to || undefined} onChange={(event) => setDraft((current) => ({ ...current, from: event.target.value }))} /></label>
          <label>To<input type="date" aria-label="Audit log to date" value={draft.to} min={draft.from || undefined} onChange={(event) => setDraft((current) => ({ ...current, to: event.target.value }))} /></label>
          <div className="audit-filter-actions"><button className="primary-button" type="submit">Apply filters</button><button className="text-button" type="button" onClick={clearFilters}>Clear</button></div>
        </form>
        <div className="audit-results-heading"><div><strong>{loading ? "Loading audit records…" : `${data?.total ?? 0} recorded actions`}</strong><span>Entries are ordered newest first and cannot be changed here.</span></div></div>
        {loading ? <div className="list-skeleton"><div /><div /><div /></div> : !data ? <section className="audit-load-error" role="alert"><strong>Could not load audit records</strong><p>{error || "Audit history is unavailable."}</p><button className="secondary-button" type="button" onClick={() => setReloadToken((current) => current + 1)}>Retry</button></section> : !data.items.length ? <EmptyState title="No audit records found" detail="Try changing the search or filters to find recorded activity." action="Clear filters" onAction={clearFilters} /> : (
          <div className="vendor-table-wrap">
            <table className="data-table audit-table">
              <thead><tr><th>Time</th><th>Action</th><th>Record</th><th>Actor</th><th>Change details</th></tr></thead>
              <tbody>{data.items.map((entry) => (
                <tr key={entry.id}>
                  <td><time dateTime={entry.timestamp}>{new Date(entry.timestamp).toLocaleString("en-IN", { dateStyle: "medium", timeStyle: "short" })}</time></td>
                  <td><strong>{formatAuditAction(entry.action)}</strong><small>{entry.action}</small></td>
                  <td><strong>{entry.entity}</strong><small>{entry.entityId ?? "No record ID"}</small></td>
                  <td><strong>{entry.actorName ?? (entry.userId ? "Unknown user" : "System / public action")}</strong><small>{entry.actorEmail ?? entry.actorRole ?? "No signed-in actor"}</small></td>
                  <td><details className="audit-change-details"><summary>View details</summary><div className="audit-change-grid"><section><strong>Before</strong><pre>{prettyAuditJson(entry.beforeJson)}</pre></section><section><strong>After</strong><pre>{prettyAuditJson(entry.afterJson)}</pre></section></div><small>{entry.ip ? `IP address: ${entry.ip}` : "IP address not recorded"}</small></details></td>
                </tr>
              ))}</tbody>
            </table>
          </div>
        )}
        {data && data.totalPages > 1 && <nav className="audit-pagination" aria-label="Audit log pages">
          <span>Page {data.page} of {data.totalPages}</span>
          <div><button className="secondary-button" type="button" disabled={page <= 1 || loading} onClick={() => setPage((current) => current - 1)}>Previous</button><button className="secondary-button" type="button" disabled={page >= data.totalPages || loading} onClick={() => setPage((current) => current + 1)}>Next</button></div>
        </nav>}
      </section>
    </main>
  );
}

function ReportsPage() {
  const [vendors, setVendors] = useState<Vendor[]>([]);
  const [vendorId, setVendorId] = useState("");
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [error, setError] = useState("");
  useEffect(() => {
    api("/api/vendors?search=")
      .then((response) => setVendors(response.items))
      .catch((caught) => setError(caught instanceof Error ? caught.message : "Unable to load vendors"));
  }, []);
  function reportUrl(path: string, format: "csv" | "xlsx") {
    const params = new URLSearchParams({ format });
    if (path.includes("vendor-statement")) params.set("vendorId", vendorId);
    if (from) params.set("from", from);
    if (to) params.set("to", to);
    return `/api/reports/${path}?${params}`;
  }
  const filters = <div className="report-filters">
    <label>From<input type="date" value={from} onChange={(event) => setFrom(event.target.value)} /></label>
    <label>To<input type="date" value={to} onChange={(event) => setTo(event.target.value)} /></label>
  </div>;
  function downloadLinks(path: string, disabled = false) {
    return <div className="report-downloads">
      <a className={`secondary-button${disabled ? " disabled" : ""}`} href={disabled ? undefined : reportUrl(path, "csv")} aria-disabled={disabled}>Download CSV</a>
      <a className={`secondary-button${disabled ? " disabled" : ""}`} href={disabled ? undefined : reportUrl(path, "xlsx")} aria-disabled={disabled}>Download Excel</a>
    </div>;
  }
  return <main className="workspace-main">
    <header className="page-heading"><div><p className="eyebrow">Control · Reports</p><h1>Statements & reconciliation</h1><p>Export vendor ledger statements and open bank-to-cash matches as CSV or Excel.</p></div></header>
    {error && <section className="panel error-state" role="alert"><p>{error}</p></section>}
    <div className="report-filter-bar">{filters}</div>
    <section className="panel report-card">
      <div><p className="eyebrow">Vendor ledger</p><h2>Vendor statement</h2><p>Includes balance forward, posted entries, signed changes, and running balances in integer paise.</p></div>
      <label>Vendor<select value={vendorId} onChange={(event) => setVendorId(event.target.value)}><option value="">Select a vendor</option>{vendors.map((vendor) => <option value={vendor.id} key={vendor.id}>{vendor.name}</option>)}</select></label>
      {downloadLinks("vendor-statement", !vendorId || (Boolean(from && to) && from > to))}
    </section>
    <section className="panel report-card">
      <div><p className="eyebrow">Open balances</p><h2>Reconciliation</h2><p>Lists posted vendor bank and cash entries with matched, pending, and age amounts.</p></div>
      {downloadLinks("reconciliation", Boolean(from && to) && from > to)}
    </section>
  </main>;
}

type DayCloseSummary = {
  date: string;
  status: "OPEN" | "COUNTED" | "APPROVED";
  countedPaise: string | null;
  systemPaise: string;
  currentSystemPaise: string;
  differencePaise: string | null;
  inTransitPaise: string;
  reason: string | null;
};

function EnforcedRulesSettingsPage() {
  const rules = [
    { title: "Integer paise", detail: "Money is stored in integer paise. Transaction APIs validate integer amounts and enforce their positive or non-negative bounds." },
    { title: "Idempotent money writes", detail: "Money transaction requests require UUID idempotency keys; database uniqueness and transaction locks prevent duplicate posting on retries." },
    { title: "Role-gated actions", detail: "Owner and Accounts can record money. CEO is read-only for regular money entry. Reversals require Owner or CEO approval; only Owner approves a day close." },
    { title: "Duplicate bank references", detail: "Bank UTR values are normalized for case and whitespace and rejected when already used." },
    { title: "Approved-day lock", detail: "An Owner-approved day close locks that business date against money writes and matches." },
    { title: "Match safeguards", detail: "A match must use the same vendor and a direction-compatible bank/cash pair; database checks prevent matching beyond either entry's remaining amount." },
    { title: "Reversal control", detail: "Posted-entry reversal requests require a reason of at least 20 characters. Requesting does not change balances; an Owner or CEO must approve it." },
    { title: "Proof files", detail: "Uploads are limited to one PDF, PNG, or JPEG file per request, capped at 10 MiB, and checked against the file signature. Proof metadata is append-only." },
    { title: "Sign-in protection", detail: "Five failed sign-in attempts lock the account/IP attempt key for 15 minutes." },
  ];
  return <main className="workspace-main">
    <header className="page-heading"><div><p className="eyebrow">Admin · Settings</p><h1>Enforced rules</h1><p>These are the rules the API and database currently enforce. This screen does not expose unimplemented or advisory settings.</p></div></header>
    <section className="panel enforced-rules-panel">
      <div className="enforced-rules-heading"><ShieldCheck size={18} /><div><strong>Read-only policy summary</strong><small>Changing a rule requires a reviewed API/database change.</small></div></div>
      <div className="enforced-rules-list">{rules.map((rule) => <article key={rule.title}><span><ShieldCheck size={15} /></span><div><h2>{rule.title}</h2><p>{rule.detail}</p></div></article>)}</div>
    </section>
  </main>;
}

function DayClosePage({ userRole }: { userRole?: UserRole }) {
  const [date, setDate] = useState(indiaDateInputValue(new Date()));
  const [countedAmount, setCountedAmount] = useState("");
  const [reason, setReason] = useState("");
  const [data, setData] = useState<DayCloseSummary>();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  const [reloadToken, setReloadToken] = useState(0);

  const load = useCallback(async () => {
    try {
      setLoading(true);
      setError("");
      const current = await api(`/api/day-close?date=${encodeURIComponent(date)}`);
      setData(current);
      if (current.countedPaise !== null) setCountedAmount((Number(current.countedPaise) / 100).toFixed(2));
      setReason(current.reason ?? "");
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Unable to load day close");
    } finally {
      setLoading(false);
    }
  }, [date]);

  useEffect(() => { void load(); }, [load, reloadToken]);

  async function recordCount(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    try {
      const countedPaise = amountToPaise(countedAmount);
      const difference = BigInt(countedPaise) - BigInt(data?.currentSystemPaise ?? "0");
      if (difference !== 0n && reason.trim().length < 10) {
        setError("Enter at least 10 characters explaining the cash difference.");
        return;
      }
      setError("");
      setMessage("");
      await api("/api/day-close/count", {
        method: "POST",
        body: JSON.stringify({
          date,
          countedPaise,
          reason: reason.trim() || undefined,
          idempotencyKey: crypto.randomUUID(),
        }),
      });
      setMessage("Cash count recorded. An Owner must approve the close.");
      setReloadToken((current) => current + 1);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Unable to record cash count");
    }
  }

  async function approveClose() {
    if (!window.confirm(`Approve and lock cash entries for ${date}?`)) return;
    try {
      setError("");
      setMessage("");
      await api(`/api/day-close/${encodeURIComponent(date)}/approve`, { method: "POST", body: "{}" });
      setMessage("Day close approved. Money entries for this date are locked.");
      setReloadToken((current) => current + 1);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Unable to approve day close");
    }
  }

  const canCount = userRole === "OWNER" || userRole === "ACCOUNTS";
  const ledgerChangedSinceCount = data?.status === "COUNTED" && data.systemPaise !== data.currentSystemPaise;
  return (
    <main className="workspace-main">
      <header className="page-heading"><div><p className="eyebrow">Control · Reconciliation</p><h1>Day close</h1><p>Count cash across the cash pool and custody ledgers. A difference is recorded for review; it does not adjust balances.</p></div></header>
      {error && <div className="inline-error" role="alert">{error}</div>}
      {message && <div className="inline-success" role="status">{message}</div>}
      <section className="panel opening-balance-card">
        <div>
          <label className="day-close-date">Business date<input type="date" value={date} max={indiaDateInputValue(new Date())} onChange={(event) => { setData(undefined); setCountedAmount(""); setReason(""); setDate(event.target.value); }} /></label>
          <p className="eyebrow">Status</p>
          <strong>{loading ? "Loading…" : data?.status ?? "Unavailable"}</strong>
          {data?.status === "APPROVED" && <small>Approved and date-locked</small>}
          {ledgerChangedSinceCount && <small>Cash ledger changed after the count; recount before approval.</small>}
        </div>
        <dl className="day-close-totals">
          <div><dt>System cash</dt><dd>{data ? rupees(data.systemPaise) : "—"}</dd></div>
          <div><dt>Current cash ledger</dt><dd>{data ? rupees(data.currentSystemPaise) : "—"}</dd></div>
          <div><dt>Counted cash</dt><dd>{data?.countedPaise === null || !data ? "—" : rupees(data.countedPaise)}</dd></div>
          <div><dt>Difference</dt><dd>{data?.differencePaise === null || !data ? "—" : rupees(data.differencePaise)}</dd></div>
          <div><dt>Cash in transit (not included in count)</dt><dd>{data ? rupees(data.inTransitPaise) : "—"}</dd></div>
        </dl>
        {canCount && data && data.status !== "APPROVED" && <form className="day-close-count-form" onSubmit={(event) => void recordCount(event)}>
          <label>Physical cash count (₹)<input aria-label="Physical cash count in rupees" inputMode="decimal" value={countedAmount} onChange={(event) => setCountedAmount(event.target.value)} placeholder="0.00" required /></label>
          <label>Reason for difference<textarea aria-label="Reason for cash difference" value={reason} onChange={(event) => setReason(event.target.value)} maxLength={500} placeholder="Required when counted and system cash differ" /></label>
          <button className="primary-button" type="submit" disabled={loading}>{data.status === "COUNTED" ? "Record recount" : "Record cash count"}</button>
        </form>}
        {userRole === "OWNER" && data?.status === "COUNTED" && <button className="primary-button" type="button" disabled={loading || ledgerChangedSinceCount} onClick={() => void approveClose()}>Approve and lock date</button>}
        {data?.reason && <p className="rail-footnote">Count reason: {data.reason}</p>}
      </section>
    </main>
  );
}

type CompanyBankAccount = { id: string; name: string; bankName: string; accountNoLast4: string };
type CompanyBankEntry = {
  id: string;
  date: string;
  direction: "IN" | "OUT";
  amountPaise: string;
  utr: string;
  purpose: string | null;
  vendorName: string | null;
  isReversal: boolean;
  reversalEntity: string;
  reversalEntityId: string;
  reversalState: string | null;
  runningPaise: string;
};

function CompanyBankLedgerPage({ userRole }: { userRole?: UserRole }) {
  const [accounts, setAccounts] = useState<CompanyBankAccount[]>([]);
  const [accountId, setAccountId] = useState("");
  const [ledger, setLedger] = useState<{ account: CompanyBankAccount; balanceType: string; openingPaise: string; closingPaise: string; currentPaise: string; items: CompanyBankEntry[] }>();
  const [name, setName] = useState("");
  const [bankName, setBankName] = useState("");
  const [accountNo, setAccountNo] = useState("");
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  const [reloadToken, setReloadToken] = useState(0);

  useEffect(() => {
    api("/api/bank-accounts").then((response) => {
      setAccounts(response.items);
      setAccountId((current) => current || response.items[0]?.id || "");
    }).catch((caught) => setError(caught instanceof Error ? caught.message : "Unable to load company bank accounts"));
  }, [reloadToken]);

  const loadLedger = useCallback(async () => {
    if (!accountId) {
      setLedger(undefined);
      return;
    }
    try {
      setLoading(true);
      setError("");
      const query = new URLSearchParams();
      if (from) query.set("from", from);
      if (to) query.set("to", to);
      const suffix = query.size ? `?${query}` : "";
      setLedger(await api(`/api/bank-accounts/${encodeURIComponent(accountId)}/ledger${suffix}`));
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Unable to load company bank ledger");
    } finally {
      setLoading(false);
    }
  }, [accountId, from, to]);

  useEffect(() => { void loadLedger(); }, [loadLedger, reloadToken]);

  async function createAccount(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    try {
      setError("");
      setMessage("");
      const created = await api("/api/bank-accounts", {
        method: "POST",
        body: JSON.stringify({ name, bankName, accountNo }),
      });
      setName("");
      setBankName("");
      setAccountNo("");
      setAccountId(created.id);
      setMessage("Company bank account added.");
      setReloadToken((current) => current + 1);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Unable to add company bank account");
    }
  }

  async function requestReversal(entry: CompanyBankEntry) {
    if (!window.confirm("Request a reversal for this bank entry? Only an Owner or CEO can approve it.")) return;
    const reason = window.prompt("Reason for requesting this reversal (at least 20 characters):", "");
    if (reason === null) return;
    if (reason.trim().length < 20) {
      setError("Enter a reversal reason of at least 20 characters.");
      return;
    }
    try {
      await api(`/api/entries/${encodeURIComponent(entry.reversalEntityId)}/reverse`, {
        method: "POST",
        body: JSON.stringify({ entity: entry.reversalEntity, reason: reason.trim(), idempotencyKey: crypto.randomUUID() }),
      });
      setMessage("Reversal request submitted; the bank balance has not changed.");
      setReloadToken((current) => current + 1);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Unable to request bank-entry reversal");
    }
  }

  return (
    <main className="workspace-main">
      <header className="page-heading"><div><p className="eyebrow">Ledgers · Company bank</p><h1>Company bank</h1><p>Bank activity is shown as recorded transactions until a verified opening balance is available.</p></div></header>
      {error && <div className="inline-error" role="alert">{error}</div>}
      {message && <div className="inline-success" role="status">{message}</div>}
      {userRole !== "CEO" && <form className="panel bank-account-form" onSubmit={(event) => void createAccount(event)}>
        <strong>Add company bank account</strong>
        <label>Account label<input value={name} onChange={(event) => setName(event.target.value)} maxLength={80} required /></label>
        <label>Bank name<input value={bankName} onChange={(event) => setBankName(event.target.value)} maxLength={100} required /></label>
        <label>Account number<input value={accountNo} onChange={(event) => setAccountNo(event.target.value)} inputMode="numeric" minLength={4} maxLength={34} required /></label>
        <button className="primary-button" type="submit">Add account</button>
      </form>}
      <section className="panel bank-ledger-panel">
        <div className="bank-ledger-toolbar">
          <label>Account<select aria-label="Company bank account" value={accountId} onChange={(event) => setAccountId(event.target.value)}><option value="">Select account</option>{accounts.map((account) => <option key={account.id} value={account.id}>{account.name} · {account.bankName} · •••• {account.accountNoLast4}</option>)}</select></label>
          <label>From<input type="date" value={from} max={to || undefined} onChange={(event) => setFrom(event.target.value)} /></label>
          <label>To<input type="date" value={to} min={from || undefined} onChange={(event) => setTo(event.target.value)} /></label>
        </div>
        {!accounts.length ? <EmptyState title="No company bank accounts" detail="Add an account to see bank transfers and incoming bank entries." /> : loading ? <div className="list-skeleton"><div /><div /><div /></div> : !ledger?.items.length ? <EmptyState title="No bank activity in this range" detail="Outgoing transfers and incoming bank entries linked to this account will appear here." /> : (
          <>
            <div className="bank-ledger-summary"><article><span>Opening · recorded only</span><strong>{rupees(ledger.openingPaise)}</strong></article><article><span>Closing · recorded only</span><strong>{rupees(ledger.closingPaise)}</strong></article><article><span>Current · recorded only</span><strong>{rupees(ledger.currentPaise)}</strong></article></div>
            <div className="vendor-table-wrap"><table className="data-table"><thead><tr><th>Date / UTR</th><th>Entry</th><th>Debit</th><th>Credit</th><th>Running total</th></tr></thead><tbody>
              {ledger.items.map((entry) => {
                const reversalState = entry.reversalState?.toLowerCase() ?? "not requested";
                const canReverse = userRole !== "CEO" && !entry.isReversal && !["requested", "approved"].includes(reversalState);
                return <tr key={entry.id}>
                  <td><strong>{entry.utr}</strong><small>{new Date(entry.date).toLocaleDateString("en-IN")} {entry.vendorName ? `· ${entry.vendorName}` : ""}</small></td>
                  <td><strong>{entry.isReversal ? "Reversal" : entry.direction === "OUT" ? "Transfer out" : "Bank received"}</strong><small>{entry.purpose ?? ""} · reversal {reversalState}{canReverse && <> · <button className="text-button" type="button" onClick={() => void requestReversal(entry)}>Request reversal</button></>}</small></td>
                  <td>{entry.direction === "OUT" ? rupees(entry.amountPaise) : "—"}</td><td>{entry.direction === "IN" ? rupees(entry.amountPaise) : "—"}</td><td><strong>{rupees(entry.runningPaise)}</strong></td>
                </tr>;
              })}
            </tbody></table></div>
          </>
        )}
      </section>
    </main>
  );
}

type PartyEntry = { id: string; date: string; type: string; amountPaise: string; purpose: string | null; reversesId: string | null; runningPaise: string; recordedBy: string | null };
type PartyRecord = { id: string; name: string; kind: string; active: boolean; entryCount: number; netPaidPaise: string };

function PartyLedgersPage({ userRole }: { userRole?: UserRole }) {
  const [parties, setParties] = useState<PartyRecord[]>([]);
  const [selectedId, setSelectedId] = useState("");
  const [items, setItems] = useState<PartyEntry[]>([]);
  const [partyName, setPartyName] = useState("");
  const [kind, setKind] = useState<"PERSON" | "PLACE" | "EXPENSE_HEAD">("PERSON");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  const [reloadToken, setReloadToken] = useState(0);
  const selected = parties.find((party) => party.id === selectedId);

  useEffect(() => {
    api("/api/parties").then((response) => {
      setParties(response.items);
      setSelectedId((current) => current || response.items[0]?.id || "");
    }).catch((caught) => setError(caught instanceof Error ? caught.message : "Unable to load parties"));
  }, [reloadToken]);

  useEffect(() => {
    if (!selectedId) {
      setItems([]);
      return;
    }
    let active = true;
    setLoading(true);
    api(`/api/parties/${encodeURIComponent(selectedId)}/ledger`)
      .then((response) => { if (active) setItems(response.items); })
      .catch((caught) => { if (active) setError(caught instanceof Error ? caught.message : "Unable to load party ledger"); })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [selectedId, reloadToken]);

  async function createParty(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    try {
      setError("");
      const created = await api("/api/parties", { method: "POST", body: JSON.stringify({ name: partyName, kind }) });
      setPartyName("");
      setSelectedId(created.id);
      setMessage("Party added. Posted spending is recorded separately from vendor balances.");
      setReloadToken((current) => current + 1);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Unable to create party");
    }
  }

  return (
    <main className="workspace-main">
      <header className="page-heading"><div><p className="eyebrow">Ledgers · Parties</p><h1>People, places &amp; expenses</h1><p>Record cash paid to non-vendor parties. Totals show net cash spent, not an unpaid liability.</p></div></header>
      {error && <div className="inline-error" role="alert">{error}</div>}
      {message && <div className="inline-success" role="status">{message}</div>}
      {userRole !== "CEO" && <form className="panel party-create-form" onSubmit={(event) => void createParty(event)}>
        <label>Party name<input value={partyName} onChange={(event) => setPartyName(event.target.value)} maxLength={120} required /></label>
        <label>Type<select value={kind} onChange={(event) => setKind(event.target.value as typeof kind)}><option value="PERSON">Person</option><option value="PLACE">Place</option><option value="EXPENSE_HEAD">Expense head</option></select></label>
        <button className="primary-button" type="submit">Add party</button>
      </form>}
      <section className="party-ledger-layout">
        <div className="panel party-list-panel">
          <h2>Party directory</h2>
          {!parties.length ? <EmptyState title="No parties recorded" detail="Add a person, place or expense head before recording a linked cash payment." /> : <div className="party-list">{parties.map((party) => <button key={party.id} className={selectedId === party.id ? "selected" : ""} type="button" onClick={() => setSelectedId(party.id)}><span><strong>{party.name}</strong><small>{party.kind === "EXPENSE_HEAD" ? "Expense head" : party.kind.toLowerCase()} · {party.entryCount} entries</small></span><strong>{rupees(party.netPaidPaise)}</strong></button>)}</div>}
        </div>
        <section className="panel party-statement-panel">
          <div className="panel-heading"><div><p className="eyebrow">Party statement</p><h2>{selected?.name ?? "Select a party"}</h2></div>{selected && <strong>Net paid {rupees(selected.netPaidPaise)}</strong>}</div>
          {!selected ? <EmptyState title="Select a party" detail="The party's recorded cash payments and reversals will appear here." /> : loading ? <div className="list-skeleton"><div /><div /><div /></div> : !items.length ? <EmptyState title="No posted cash spending" detail="Use Cash register → Move / spend → Pay a recorded party to create the first statement entry." /> : <div className="vendor-table-wrap"><table className="data-table"><thead><tr><th>Date</th><th>Purpose</th><th>Cash paid</th><th>Running net paid</th></tr></thead><tbody>{items.map((entry) => <tr key={entry.id}><td>{new Date(entry.date).toLocaleDateString("en-IN")}</td><td><strong>{entry.reversesId ? "Approved reversal" : entry.purpose ?? entry.type}</strong><small>{entry.recordedBy ?? "Actor not recorded"}</small></td><td>{entry.reversesId ? `−${rupees(entry.amountPaise)}` : rupees(entry.amountPaise)}</td><td>{rupees(entry.runningPaise)}</td></tr>)}</tbody></table></div>}
        </section>
      </section>
    </main>
  );
}

type ReversalApproval = {
  id: string;
  entityType: string;
  entityId: string;
  reason: string;
  createdAt: string;
  requesterName: string;
  requesterEmail: string;
};

function ReversalApprovals({ userRole }: { userRole?: UserRole }) {
  const [items, setItems] = useState<ReversalApproval[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  const [actingId, setActingId] = useState("");

  const load = useCallback(async () => {
    try {
      setLoading(true);
      setError("");
      if (userRole === "OWNER" || userRole === "CEO") setItems((await api("/api/approvals/reversals")).items);
      else setItems([]);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Unable to load reversal requests");
    } finally {
      setLoading(false);
    }
  }, [userRole]);

  useEffect(() => { void load(); }, [load]);

  async function decide(item: ReversalApproval, decision: "approve" | "reject") {
    const reason = window.prompt(
      decision === "approve" ? "Optional approval note:" : "Reason for rejecting this request (at least 10 characters):",
      "",
    );
    if (reason === null) return;
    if (decision === "reject" && reason.trim().length < 10) {
      setError("Enter a rejection reason of at least 10 characters.");
      return;
    }
    try {
      setActingId(item.id);
      setError("");
      await api(`/api/reversals/${encodeURIComponent(item.id)}/${decision}`, {
        method: "POST",
        body: JSON.stringify(decision === "approve" ? { reason: reason.trim() || undefined } : { reason: reason.trim() }),
      });
      setMessage(decision === "approve" ? "Reversal approved and posted." : "Reversal request rejected; balances were not changed.");
      await load();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : `Unable to ${decision} reversal`);
    } finally {
      setActingId("");
    }
  }

  return (
    <main className="workspace-main">
      <header className="page-heading"><div><p className="eyebrow">Control</p><h1>Approvals</h1><p>Owner review of requested money reversals.</p></div></header>
      {message && <div className="inline-success" role="status">{message}</div>}
      {error && <div className="inline-error" role="alert">{error}</div>}
      {userRole !== "OWNER" && userRole !== "CEO" ? <section className="panel feature-pending"><span className="feature-pending-icon"><ShieldCheck size={20} /></span><h2>Owner or CEO approval queue</h2><p>Reversal approval does not change balances until an Owner or CEO approves the request.</p></section> : (
        <section className="panel table-panel reversal-approval-panel">
          <div className="list-toolbar"><PanelTitle eyebrow="Money controls" title="Pending reversals" /><button className="secondary-button" type="button" onClick={() => void load()} disabled={loading}>Refresh</button></div>
          {loading ? <div className="list-skeleton"><div /><div /><div /></div> : !items.length ? <EmptyState title="No reversal requests" detail="New requests appear here for Owner approval." /> : (
            <div className="reversal-approval-list">{items.map((item) => <article key={item.id}>
              <div><span className="status-pill">requested</span><strong>{item.entityType}</strong><small>{item.entityId}</small></div>
              <div><strong>{item.reason}</strong><small>Requested by {item.requesterName} · {item.requesterEmail} · {new Date(item.createdAt).toLocaleString("en-IN")}</small></div>
              <div className="reversal-approval-actions">
                <button className="primary-button" type="button" disabled={actingId === item.id} onClick={() => void decide(item, "approve")}>{actingId === item.id ? "Saving…" : "Approve reversal"}</button>
                <button className="secondary-button" type="button" disabled={actingId === item.id} onClick={() => void decide(item, "reject")}>Reject</button>
              </div>
            </article>)}</div>
          )}
          <p className="approval-note">Requests do not change balances. Approval posts a linked reversal; rejection leaves the original entry and balances unchanged.</p>
        </section>
      )}
    </main>
  );
}

function UserManagement({ currentUserId }: { currentUserId: string }) {
  const [users, setUsers] = useState<ManagedUser[]>([]);
  const [form, setForm] = useState<{ name: string; email: string; role: UserRole }>({ name: "", email: "", role: "ACCOUNTS" });
  const [credentials, setCredentials] = useState<{ email: string; password: string; purpose: "initial" | "reset" }>();
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [resettingUserId, setResettingUserId] = useState("");
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  const [copied, setCopied] = useState(false);

  async function loadUsers() {
    try {
      setLoading(true);
      setError("");
      setUsers((await api("/api/admin/users")).items);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Unable to load users");
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => { void loadUsers(); }, []);

  async function createUser(event: FormEvent) {
    event.preventDefault();
    setSaving(true);
    setError("");
    setMessage("");
    setCredentials(undefined);
    setCopied(false);
    const password = createInitialPassword();
    try {
      await api("/api/admin/users", {
        method: "POST",
        body: JSON.stringify({ ...form, email: form.email.trim().toLowerCase(), password }),
      });
      setCredentials({ email: form.email.trim().toLowerCase(), password, purpose: "initial" });
      setMessage("Account created. Share its initial password securely.");
      setForm({ name: "", email: "", role: "ACCOUNTS" });
      await loadUsers();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Unable to create user");
    } finally {
      setSaving(false);
    }
  }

  async function toggleActive(user: ManagedUser) {
    const active = !user.active;
    if (!active && !window.confirm(`Deactivate ${user.name}? They will lose access immediately.`)) return;
    setError("");
    setMessage("");
    try {
      await api(`/api/admin/users/${encodeURIComponent(user.id)}`, {
        method: "PATCH",
        body: JSON.stringify({ active }),
      });
      setMessage(`${user.name} ${active ? "activated" : "deactivated"}.`);
      await loadUsers();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Unable to update user");
    }
  }

  async function resetUserPassword(user: ManagedUser) {
    if (!window.confirm(`Generate a new temporary password for ${user.name}? They will need the new password at their next sign-in.`)) return;
    const password = createInitialPassword();
    setResettingUserId(user.id);
    setError("");
    setMessage("");
    setCredentials(undefined);
    setCopied(false);
    try {
      await api(`/api/admin/users/${encodeURIComponent(user.id)}/password`, {
        method: "POST",
        body: JSON.stringify({ password }),
      });
      setCredentials({ email: user.email, password, purpose: "reset" });
      setMessage(`Password reset for ${user.name}. Share the temporary password securely.`);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Unable to reset user password");
    } finally {
      setResettingUserId("");
    }
  }

  async function copyInitialPassword() {
    if (!credentials) return;
    try {
      await navigator.clipboard.writeText(credentials.password);
      setCopied(true);
      setError("");
    } catch {
      setError("Clipboard access is unavailable. Select and copy the initial password manually.");
    }
  }

  return (
    <main className="workspace-main user-admin-page">
      <header className="page-heading"><div><p className="eyebrow">Admin</p><h1>Users</h1><p>Create finance-team accounts and manage access.</p></div></header>
      {error && <div className="inline-error" role="alert">{error}</div>}
      {message && <div className="inline-success" role="status">{message}</div>}
      <div className="user-admin-grid">
        <section className="panel user-admin-form-panel">
          <div className="panel-heading"><div><p className="eyebrow">Invite a teammate</p><h2>Create account</h2></div></div>
          <form className="user-admin-form" onSubmit={createUser}>
            <label>Full name<input autoComplete="name" required minLength={2} value={form.name} onChange={(event) => setForm((current) => ({ ...current, name: event.target.value }))} /></label>
            <label>Email address<input type="email" autoComplete="email" required value={form.email} onChange={(event) => setForm((current) => ({ ...current, email: event.target.value }))} /></label>
            <label>Access role<select value={form.role} onChange={(event) => {
              const role = event.target.value;
              if (role === "OWNER" || role === "CEO" || role === "ACCOUNTS") setForm((current) => ({ ...current, role }));
            }}>
              <option value="ACCOUNTS">Accounts</option>
              <option value="CEO">CEO</option>
              <option value="OWNER">Owner</option>
            </select></label>
            <p className="user-onboarding-note">A strong initial password is generated for you. New users must enroll an authenticator before they can access the ledger.</p>
            <button className="primary-button" type="submit" disabled={saving}>{saving ? "Creating account…" : "Create user"}</button>
          </form>
          {credentials && <section className="initial-password-panel">
            <strong>{credentials.purpose === "initial" ? "Initial sign-in details" : "Temporary sign-in details"}</strong>
            <span>{credentials.email}</span>
            <label>{credentials.purpose === "initial" ? "Initial password" : "Temporary password"}<input readOnly autoComplete="off" value={credentials.password} /></label>
            <button className="secondary-button" type="button" onClick={() => void copyInitialPassword()}><Copy size={15} />{copied ? "Copied" : "Copy password"}</button>
            <small>Share this password privately. It is shown only until you leave this page.</small>
          </section>}
        </section>

        <section className="panel user-list-panel">
          <div className="user-list-heading"><div><p className="eyebrow">Team access</p><h2>Accounts</h2></div><button className="secondary-button" type="button" onClick={() => void loadUsers()} disabled={loading}>Refresh</button></div>
          {loading ? <div className="list-skeleton"><div /><div /><div /></div> : !users.length ? <EmptyState title="No user accounts found" detail="Create the first finance-team account to get started." /> : (
            <div className="user-table-wrap"><table className="data-table user-data-table"><thead><tr><th>User</th><th>Role</th><th>Multi-factor</th><th>Status</th><th>Action</th></tr></thead><tbody>{users.map((account) => <tr key={account.id}>
              <td><strong>{account.name}</strong><small>{account.email}</small></td>
              <td>{account.role === "ACCOUNTS" ? "Accounts" : account.role === "CEO" ? "CEO" : "Owner"}</td>
              <td><span className={`status-chip ${account.totpEnabled ? "active" : "blocked"}`}>{account.totpEnabled ? "Enabled" : "Setup required"}</span></td>
              <td><span className={`status-chip ${account.active ? "active" : "archived"}`}>{account.active ? "Active" : "Inactive"}</span></td>
              <td>{!currentUserId || account.id === currentUserId ? <span className="current-user-label">{currentUserId ? "Current account" : "Verifying account…"}</span> : <div className="user-row-actions">{account.active && <button className="secondary-button user-toggle-button" type="button" disabled={resettingUserId === account.id} onClick={() => void resetUserPassword(account)}>{resettingUserId === account.id ? "Resetting…" : "Reset password"}</button>}<button className="secondary-button user-toggle-button" type="button" onClick={() => void toggleActive(account)}>{account.active ? "Deactivate" : "Activate"}</button></div>}</td>
            </tr>)}</tbody></table></div>
          )}
        </section>
      </div>
    </main>
  );
}

function CommandPalette({ onClose }: { onClose: () => void }) {
  const [query, setQuery] = useState("");
  const [vendors, setVendors] = useState<Vendor[]>([]);
  const pages = [
    { title: "Dashboard", href: "#dashboard" }, { title: "Vendors", href: "#vendors" },
    { title: "Exchanges", href: "#exchanges" }, { title: "Cash register", href: "#cash" },
    { title: "Custody", href: "#custody" }, { title: "Approvals", href: "#approvals" },
    { title: "Home Custody", href: "#custody/home" }, { title: "Office Cash Box", href: "#custody/office" },
    { title: "Day close", href: "#day-close" }, { title: "Reports", href: "#reports" },
    { title: "Audit log", href: "#audit" },
  ];
  useEffect(() => {
    if (query.trim().length < 2) { setVendors([]); return; }
    api(`/api/vendors?search=${encodeURIComponent(query)}`).then((data) => setVendors(data.items)).catch(() => setVendors([]));
  }, [query]);
  const visiblePages = pages.filter((page) => page.title.toLowerCase().includes(query.toLowerCase()));
  return <div className="command-backdrop" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }}><section className="command-palette" role="dialog" aria-modal="true" aria-label="Search the workspace"><label><Search size={18} /><input autoFocus value={query} onChange={(event) => setQuery(event.target.value)} placeholder="Search vendors, UTR, amount or jump to…" /><kbd>Esc</kbd></label>{visiblePages.length > 0 && <div className="command-group"><small>Pages</small>{visiblePages.map((page) => <a href={page.href} onClick={onClose} key={page.href}><LayoutDashboard size={16} />{page.title}<ArrowUpRight size={14} /></a>)}</div>}{vendors.length > 0 && <div className="command-group"><small>Vendors</small>{vendors.map((vendor) => <a href={`#vendor/${vendor.id}`} onClick={onClose} key={vendor.id}><Users size={16} />{vendor.name}<span>{vendor.statusText}</span></a>)}</div>}{query.length >= 2 && !vendors.length && !visiblePages.length && <p className="command-empty">No vendors or pages matched that search.</p>}</section></div>;
}

function ChangePasswordDialog({ onClose }: { onClose: () => void }) {
  const [currentPassword, setCurrentPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [confirmation, setConfirmation] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");

  async function submit(event: FormEvent) {
    event.preventDefault();
    setError("");
    setMessage("");
    if (newPassword !== confirmation) {
      setError("New password and confirmation do not match.");
      return;
    }
    if (newPassword === currentPassword) {
      setError("New password must be different from the current password.");
      return;
    }
    setSaving(true);
    try {
      await api("/api/auth/password/change", {
        method: "POST",
        body: JSON.stringify({ currentPassword, newPassword }),
      });
      setCurrentPassword("");
      setNewPassword("");
      setConfirmation("");
      setMessage("Password changed successfully.");
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Unable to change password");
    } finally {
      setSaving(false);
    }
  }

  return <div className="command-backdrop" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }}><section className="command-palette password-change-dialog" role="dialog" aria-modal="true" aria-labelledby="password-change-title">
    <h2 id="password-change-title">Change password</h2>
    <p>Verify your current password and choose a new one with at least 12 characters.</p>
    {error && <div className="inline-error" role="alert">{error}</div>}
    {message && <div className="inline-success" role="status">{message}</div>}
    <form onSubmit={submit}>
      <label>Current password<input type="password" autoComplete="current-password" minLength={8} maxLength={128} required value={currentPassword} onChange={(event) => setCurrentPassword(event.target.value)} /></label>
      <label>New password<input type="password" autoComplete="new-password" minLength={12} maxLength={128} required value={newPassword} onChange={(event) => setNewPassword(event.target.value)} /></label>
      <label>Confirm new password<input type="password" autoComplete="new-password" minLength={12} maxLength={128} required value={confirmation} onChange={(event) => setConfirmation(event.target.value)} /></label>
      <div className="password-change-actions"><button className="secondary-button" type="button" onClick={onClose}>Close</button><button className="primary-button" type="submit" disabled={saving}>{saving ? "Saving…" : "Update password"}</button></div>
    </form>
  </section></div>;
}

export default function WorkspaceApp({ onSignOut }: { onSignOut: (expired?: boolean) => void }) {
  const [route, setRoute] = useState(location.hash.slice(1) || "dashboard");
  const [dateFilter, setDateFilter] = useState(() => getDateFilter("This month"));
  const [sidebarCollapsed, setSidebarCollapsed] = useState(() => localStorage.getItem("swift-ledger-sidebar-collapsed") === "true");
  const [mobileNavOpen, setMobileNavOpen] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const [passwordChangeOpen, setPasswordChangeOpen] = useState(false);
  const [moreOpen, setMoreOpen] = useState(false);
  const [theme, setTheme] = useState<"light" | "dark">(() => {
    const saved = localStorage.getItem("swift-ledger-theme");
    return saved === "light" || saved === "dark" ? saved : window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
  });
  const [user, setUser] = useState<{ id: string; name: string; email: string; role: "OWNER" | "CEO" | "ACCOUNTS" }>();
  const [userError, setUserError] = useState("");
  const [approvalCount, setApprovalCount] = useState(0);

  const loadUser = useCallback(async () => {
    try {
      const currentUser = await api("/api/auth/me");
      setUser(currentUser);
      setUserError("");
    } catch (caught) {
      if (caught instanceof Error && "status" in caught && caught.status === 401) onSignOut(true);
      else setUserError(caught instanceof Error ? caught.message : "Unable to verify your session.");
    }
  }, [onSignOut]);

  useEffect(() => {
    const onHash = () => {
      setRoute(location.hash.slice(1) || "dashboard");
      setMobileNavOpen(false);
    };
    window.addEventListener("hashchange", onHash);
    void loadUser();
    return () => window.removeEventListener("hashchange", onHash);
  }, [loadUser]);

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    localStorage.setItem("swift-ledger-theme", theme);
  }, [theme]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") { event.preventDefault(); setSearchOpen(true); }
      if (event.key === "Escape") { setSearchOpen(false); setPasswordChangeOpen(false); setMobileNavOpen(false); }
      if (event.key.toLowerCase() === "n" && !["INPUT", "TEXTAREA"].includes((event.target as HTMLElement).tagName)) location.hash = "exchange";
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  useEffect(() => {
    api("/api/dashboard/summary").then((summary: Summary) => {
      const needs = summary.needsAttention;
      setApprovalCount(Number(needs.openApprovals) + Number(needs.undistributedReceipts));
    }).catch(() => setApprovalCount(0));
  }, []);

  const vendorMatch = route.match(/^vendor\/(.+)$/);
  const focusLedger = route === "custody/home" ? "home" : route === "custody/office" ? "office" : undefined;
  const routePages: Record<string, { title: string; eyebrow: string; detail: string }> = {
    dashboard: { title: "Dashboard", eyebrow: "Overview", detail: "Your ledger position at a glance" },
    vendors: { title: "Vendors", eyebrow: "Ledgers", detail: "Vendor balances and account records" },
    exchanges: { title: "Exchanges", eyebrow: "Ledgers", detail: "Transfers and cash receipts" },
    matching: { title: "Matching", eyebrow: "Reconciliation", detail: "Match vendor bank and cash entries" },
    "bank-ledgers": { title: "Company bank", eyebrow: "Ledgers", detail: "Company bank activity and recorded balance" },
    parties: { title: "Parties", eyebrow: "Ledgers", detail: "People, places and expense statements" },
    cash: { title: "Cash register", eyebrow: "Ledgers", detail: "Cash-in-hand activity and reconciliation" },
    custody: { title: "Custody", eyebrow: "Ledgers", detail: "Named cash custodian balances" },
    "custody/home": { title: "Home Custody", eyebrow: "Cash ledgers", detail: "Home cash balance, movements and activity" },
    "custody/office": { title: "Office Cash Box", eyebrow: "Cash ledgers", detail: "Office cash balance, movements and activity" },
    approvals: { title: "Approvals", eyebrow: "Control", detail: "Review requests that need your decision" },
    "day-close": { title: "Day close", eyebrow: "Control", detail: "Count, reconcile and close the day" },
    reports: { title: "Reports", eyebrow: "Control", detail: "Statements and reconciliation exports" },
    audit: { title: "Audit log", eyebrow: "Control", detail: "Append-only record of activity" },
    users: { title: "Users", eyebrow: "Admin", detail: "Manage internal roles and access" },
    settings: { title: "Settings", eyebrow: "Admin", detail: "Ledger configuration and thresholds" },
  };
  const navGroups = [
    { title: "Overview", items: [{ id: "dashboard", label: "Dashboard", icon: <LayoutDashboard size={18} /> }] },
    { title: "Ledgers", items: [
      { id: "vendors", label: "Vendors", icon: <Users size={18} /> },
      { id: "exchanges", label: "Exchanges", icon: <ArrowLeftRight size={18} /> },
      { id: "matching", label: "Match entries", icon: <ArrowLeftRight size={18} /> },
      { id: "bank-ledgers", label: "Company bank", icon: <Building2 size={18} /> },
      { id: "parties", label: "People & expenses", icon: <Users size={18} /> },
      { id: "cash", label: "Cash register", icon: <Wallet size={18} /> },
    ] },
    { title: "Cash ledgers", items: [
      { id: "custody", label: "All custody", icon: <Wallet size={18} /> },
      { id: "custody/home", label: "Home Custody", icon: <Home size={18} /> },
      { id: "custody/office", label: "Office Cash Box", icon: <Building2 size={18} /> },
    ] },
    { title: "Control", items: [
      { id: "approvals", label: "Approvals", icon: <ClipboardCheck size={18} /> },
      { id: "day-close", label: "Day close", icon: <CalendarDays size={18} /> },
      { id: "reports", label: "Reports", icon: <FileText size={18} /> },
      { id: "audit", label: "Audit log", icon: <FileClock size={18} /> },
    ] },
    ...(user?.role === "OWNER" ? [{ title: "Admin", items: [
      { id: "users", label: "Users", icon: <Users size={18} /> },
      { id: "settings", label: "Settings", icon: <Settings size={18} /> },
    ] }] : []),
  ];
  const currentPage = vendorMatch ? { title: "Vendor ledger", eyebrow: "Vendors", detail: "Account activity and running balance" } : routePages[route] ?? { title: "Dashboard", eyebrow: "Overview", detail: "Your ledger position at a glance" };
  let content;
  if (route === "vendors") content = <Vendors userRole={user?.role} />;
  else if (route === "exchange") content = <ExchangeForm />;
  else if (vendorMatch) content = <VendorLedger id={vendorMatch[1]} userRole={user?.role} />;
  else if (focusLedger) content = <CustodyPage userRole={user?.role} focusLedger={focusLedger} />;
  else if (route === "custody") content = <CustodyPage userRole={user?.role} />;
  else if (route === "cash") content = <CustodyPage cashRegister userRole={user?.role} />;
  else if (route === "exchanges") content = <ExchangesPage dateFilter={dateFilter} onDateFilterChange={setDateFilter} />;
  else if (route === "matching") content = <ExchangeMatchingPage userRole={user?.role} />;
  else if (route === "bank-ledgers") content = <CompanyBankLedgerPage userRole={user?.role} />;
  else if (route === "parties") content = <PartyLedgersPage userRole={user?.role} />;
  else if (route === "approvals") content = <ReversalApprovals userRole={user?.role} />;
  else if (route === "day-close") content = <DayClosePage userRole={user?.role} />;
  else if (route === "reports") content = <ReportsPage />;
  else if (route === "audit") content = <AuditLogPage />;
  else if (route === "users") content = <UserManagement currentUserId={user?.id ?? ""} />;
  else if (route === "settings") content = <EnforcedRulesSettingsPage />;
  else content = <Dashboard dateFilter={dateFilter} onDateFilterChange={setDateFilter} />;

  return (
    <div className={`app-layout ${sidebarCollapsed ? "sidebar-collapsed" : ""} ${mobileNavOpen ? "mobile-nav-open" : ""}`}>
      {mobileNavOpen && <button className="mobile-nav-backdrop" type="button" aria-label="Close navigation" onClick={() => setMobileNavOpen(false)} />}
      <aside className="app-sidebar">
        <a className="workspace-brand" href="#dashboard"><img className="workspace-brand-logo" src="/swift_logo.png" alt="" /><span className="workspace-brand-copy"><strong>Swift Strips India</strong><small>Private Limited · Cash ledger</small></span></a>
        <div className="workspace-switch"><img className="workspace-switch-logo" src="/swift_logo.png" alt="" /><div><strong>Swift Strips India</strong><small>Private Limited · Finance</small></div><ChevronDown size={15} /></div>
        <nav className="sidebar-nav" aria-label="Workspace navigation">
          {navGroups.map((group) => <section className={`nav-group ${group.title === "Cash ledgers" ? "nav-group-cash-ledgers" : ""}`} key={group.title}><span className="nav-group-label">{group.title}</span>{group.items.map((item) => {
            const active = route === item.id || (vendorMatch && item.id === "vendors");
            return <a className={`sidebar-link ${item.id.startsWith("custody/") ? "cash-ledger-link" : ""} ${active ? "active" : ""}`} href={`#${item.id}`} key={item.id} title={sidebarCollapsed ? item.label : undefined} aria-current={active ? "page" : undefined} onClick={() => setMobileNavOpen(false)}>{item.icon}<span>{item.label}</span>{item.id === "approvals" && approvalCount > 0 && <b className="nav-count">{approvalCount}</b>}</a>;
          })}</section>)}
        </nav>
        <div className="sidebar-bottom">
          <button className="sidebar-link sidebar-theme" onClick={() => setTheme((current) => current === "light" ? "dark" : "light")}>{theme === "light" ? <Moon size={18} /> : <Sun size={18} />}<span>{theme === "light" ? "Dark mode" : "Light mode"}</span></button>
          <button className="sidebar-collapse" onClick={() => { const next = !sidebarCollapsed; setSidebarCollapsed(next); localStorage.setItem("swift-ledger-sidebar-collapsed", String(next)); }} aria-label={sidebarCollapsed ? "Expand sidebar" : "Collapse sidebar"}><Menu size={17} /><span>Collapse sidebar</span></button>
          <div className="user-profile"><span className="profile-avatar">{(user?.name ?? "U").slice(0, 1).toUpperCase()}</span><div className="profile-copy"><strong>{user?.name ?? "Finance user"}</strong><small>{user?.role ?? "Team member"}</small></div><button className="profile-password" aria-label="Change password" title="Change password" onClick={() => setPasswordChangeOpen(true)}><KeyRound size={16} /></button><button className="profile-logout" aria-label="Sign out" onClick={async () => { await api("/api/auth/logout", { method: "POST" }); onSignOut(false); }}><LogOut size={16} /></button></div>
        </div>
      </aside>

      <div className="app-main-column">
        <header className="workspace-topbar">
          <div className="topbar-title"><button className="mobile-menu-button" onClick={() => setMobileNavOpen((current) => !current)} aria-label={mobileNavOpen ? "Close navigation" : "Open navigation"} aria-expanded={mobileNavOpen}><Menu size={18} /></button><div><span>{currentPage.eyebrow}</span><strong>{currentPage.title}</strong></div></div>
          <button className="global-search" onClick={() => setSearchOpen(true)}><Search size={16} /><span>Search vendors, UTR, amount…</span><kbd><Command size={11} /> K</kbd></button>
          <div className="topbar-actions"><DateRangeControl value={dateFilter} onChange={setDateFilter} /><button className="password-change-shortcut" type="button" aria-label="Change password" title="Change password" onClick={() => setPasswordChangeOpen(true)}><KeyRound size={16} /></button><a className="notification-button" href="#approvals" aria-label="Notifications"><Bell size={18} />{approvalCount > 0 && <i />}</a><a className="primary-button topbar-new" href="#exchange"><Plus size={16} /> New exchange</a></div>
        </header>
        {userError && <div className="error-box session-error-banner" role="alert"><span>Could not verify your session: {userError}</span><button className="secondary-button" type="button" onClick={() => void loadUser()}>Retry</button></div>}
        <div className="workspace-content">{content}</div>
      </div>

      <nav className="mobile-tabs" aria-label="Mobile navigation">
        <a className={route === "dashboard" ? "active" : ""} href="#dashboard"><LayoutDashboard size={18} /><span>Home</span></a>
        <a className={route === "vendors" || vendorMatch ? "active" : ""} href="#vendors"><Users size={18} /><span>Vendors</span></a>
        <a className="mobile-new-tab" href="#exchange"><span><Plus size={21} /></span><span>New</span></a>
        <a className={route === "cash" || route === "custody" || Boolean(focusLedger) ? "active" : ""} href="#cash"><Wallet size={18} /><span>Cash</span></a>
        <button className={moreOpen ? "active" : ""} onClick={() => setMoreOpen((open) => !open)}><MoreHorizontal size={18} /><span>More</span></button>
      </nav>
      {moreOpen && <div className="mobile-more-menu">{navGroups.flatMap((group) => group.items).filter((item) => !["dashboard", "vendors", "cash"].includes(item.id)).map((item) => <a href={`#${item.id}`} onClick={() => setMoreOpen(false)} key={item.id}>{item.icon}{item.label}</a>)}<button type="button" onClick={() => { setMoreOpen(false); setPasswordChangeOpen(true); }}><KeyRound size={16} />Change password</button></div>}
      {searchOpen && <CommandPalette onClose={() => setSearchOpen(false)} />}
      {passwordChangeOpen && <ChangePasswordDialog onClose={() => setPasswordChangeOpen(false)} />}
    </div>
  );
}
