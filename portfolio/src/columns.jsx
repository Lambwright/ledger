// The project table's columns, and the figures behind them: shared by the
// table, the cards and graphs, and the Excel and PDF exports.
import { BulkBadge } from "./components/BulkReconcile.jsx";
import { ActiveBadge } from "./components/IsActive.jsx";

export const money = (v) =>
  v == null ? "—" : Number(v).toLocaleString("en-CA", { style: "currency", currency: "CAD", maximumFractionDigits: 0 });
export const pct = (v) => (v == null ? "—" : `${Number(v).toFixed(1)}%`);
export const n = (v) => (v == null ? null : Number(v));

export function ago(ts) {
  if (!ts) return "never";
  const mins = Math.round((Date.now() - new Date(ts).getTime()) / 60000);
  if (mins < 1) return "just now";
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.round(mins / 60);
  if (hrs < 48) return `${hrs}h ago`;
  return `${Math.round(hrs / 24)}d ago`;
}

// Projects with no budget reporting view (e.g. Overhead) or no budget set up
// are hidden by default — their margin numbers aren't meaningful.
export const isReportable = (p) => p.budget_status === "ok" || p.budget_status === "no_budget";

// Budget-view "Committed costs" minus what subs have invoiced so far.
export const commitmentsLeft = (p) =>
  p.committed_costs == null ? null : (n(p.committed_costs) || 0) - (n(p.sub_invoices) || 0);

// Every column the table can show (Ben, 2026-10-06: each person picks, hides
// and orders their own — see ColumnPicker; saved per Einbau ID on the worker).
// Catalogue order = the default order, by importance (Ben, 2026-09-29): margin
// vs budget, LEDGER's record counts, then cost / invoicing / contract / what's
// left. `hidden: true` = available but off until someone turns it on.
// "Project" is always first and can't be hidden.
export const noBudgetFor = (p) => p.budget_status === "no_budget";
// Billing mode as the sidebar resolves it (worker app.js resolveBillingMode):
// a PM override wins, else the Procore project type, else T&M.
export const PROJECT_TYPE_TO_MODE = {
  "Time & Material": "tm", "Service Call": "tm", Contract: "fixed_price", Overhead: "non_billable", Warranty: "non_billable",
};
export const billingModeOf = (p) => p.billing_mode_override || PROJECT_TYPE_TO_MODE[p.project_type] || "tm";
// A missing budget only matters on fixed-price work: T&M projects often never
// get one (Ben, 2026-10-29), and the flag was noise on otherwise healthy rows.
export const flagNoBudget = (p) => noBudgetFor(p) && billingModeOf(p) === "fixed_price";
// Money on cost codes that aren't in the project's budget (2026-10-07): the
// figures shown come from the real records; the budget view only sees what's
// budgeted. Any gap means the budget needs codes added.
export function outsideBudget(p) {
  if (p.budget_view_cost == null && p.budget_view_invoiced == null) return null;
  const cost = (n(p.jtd_cost) || 0) - (n(p.budget_view_cost) || 0);
  const invoiced = (n(p.invoiced) || 0) - (n(p.budget_view_invoiced) || 0);
  return Math.abs(cost) >= 1 || Math.abs(invoiced) >= 1 ? { cost, invoiced } : null;
}
// Crew hours vs invoicing (Ben, 2026-10-27). With a month picked,
// each row carries _period = { hours, invoiced } for that month and these
// read it; otherwise they're to date.
export const periodInvoiced = (p) => (p._period ? (p._period.invoiced ?? 0) : n(p.invoiced));
export const projectHours = (p) => (p._period ? (p._period.hours ?? 0) : n(p.hours_to_date));
export const invoicedPerHour = (p) => {
  const h = projectHours(p);
  const i = periodInvoiced(p);
  return h > 0 && i != null ? i / h : null;
};
export const hoursText = (v) => (v == null ? "—" : Number(v).toLocaleString("en-CA", { maximumFractionDigits: 1 }));
// The months the Period filter offers: this month back to January 2024.
export const PERIOD_MONTHS = (() => {
  const out = [];
  const d = new Date();
  d.setDate(1);
  for (;;) {
    const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
    if (key < "2024-01") break;
    out.push({ key, label: d.toLocaleDateString("en-CA", { month: "short", year: "numeric" }) });
    d.setMonth(d.getMonth() - 1);
  }
  return out;
})();

export const moneyCell = (key, extra = "") => (p) => (
  <td className={`num${extra}${n(p[key]) < 0 ? " neg" : ""}`}>{money(p[key])}</td>
);
export const countCell = (key, muted = true) => (p) => (
  <td className={`num${muted ? " cell-muted" : ""}`}>{p[key] ?? "—"}</td>
);

// Estimated billing value (Ben, 2026-10-21), everything to date: T&M hours at
// the project's rates + 20% on non-payroll direct costs and non-labour sub
// invoices. null until all three parts are known (see worker portfolio.js).
export const ESTIMATE_MARKUP = 0.2;
export function estimatedBilling(p) {
  const tm = n(p.est_tm), dc = n(p.est_dc), sub = n(p.est_sub);
  if (tm == null || dc == null || sub == null) return null;
  return Math.round((tm + (dc + sub) * (1 + ESTIMATE_MARKUP)) * 100) / 100;
}

export function stalenessClass(p) {
  const d = n(p.billing_staleness);
  if (d == null) return "";
  return d > 21 ? " neg" : d > 10 ? " warn" : ""; // Ben, 2026-10-21
}

export const COLUMN_CATALOG = [
  {
    key: "name", label: "Project", locked: true, sort: (p) => (p.name || "").toLowerCase(),
    cell: (p, { isAdmin, isLedgerAdmin }) => (
      <td className="cell-name">
        <div>{p.name}</div>
        <div className="cell-sub">
          {[p.region, p.departments].filter(Boolean).join(" · ")}
          {flagNoBudget(p) && (
            <span className="badge badge-warn" title="This fixed-price project's budget is $0 in Procore, so there's no budgeted margin to compare against. Enter the budget in Procore.">
              No budget
            </span>
          )}
          {p.budget_status === "no_view" && (
            <span className="badge badge-muted" title="LEDGER reads budgets through the Custom Reporting View, which is normally on every project. It's been turned off or removed on this one, so budget figures can't be shown.">
              No reporting view
            </span>
          )}
          {!p.refreshed_at && (
            <span className="badge badge-muted" title="LEDGER hasn't read this project yet. It fills in overnight; open the project to load it now.">
              Loading tonight
            </span>
          )}
          {/* Admin-only (Ben, 2026-10-29): PMs can't act on it. */}
          {isLedgerAdmin && outsideBudget(p) && (
            <span
              className="badge badge-warn"
              title={`Not in the budget: ${money(outsideBudget(p).cost)} of cost, ${money(outsideBudget(p).invoiced)} of invoicing. Add the cost codes to the project's budget in Procore.`}
            >
              Not all in budget
            </span>
          )}
          <BulkBadge project={p} isAdmin={isAdmin} />
          <ActiveBadge project={p} isAdmin={isAdmin} />
        </div>
      </td>
    ),
  },
  // The customer on the biggest approved prime contract (worker history.js, 2026-12-22).
  { key: "client_name", label: "Client", hidden: true, sort: (p) => (p.client_name || "").toLowerCase(), cell: (p) => <td>{p.client_name || "—"}</td> },
  // Its own column since 2026-11-18 (Ben); it used to be in the Project cell's small text.
  { key: "project_number", label: "Project #", sort: (p) => p.project_number || "", cell: (p) => <td>{p.project_number || "—"}</td> },
  {
    key: "billing_staleness", label: "Staleness", num: true,
    sort: (p) => n(p.billing_staleness) ?? -1,
    cell: (p) => <td className={`num${stalenessClass(p)}`}>{n(p.billing_staleness) == null ? "—" : `${Math.round(n(p.billing_staleness))} d`}</td>,
  },
  { key: "stage", label: "Stage", sort: (p) => p.stage || "", cell: (p) => <td>{p.stage || "—"}</td> },
  { key: "project_type", label: "Project type", hidden: true, sort: (p) => p.project_type || "", cell: (p) => <td>{p.project_type || "—"}</td> },
  { key: "fixed_cost", label: "Fixed cost", sort: (p) => (p.fixed_cost ? "Yes" : ""), cell: (p) => <td>{p.fixed_cost ? "Yes" : "—"}</td> },
  { key: "fiscal_year", label: "Fiscal year", sort: (p) => p.fiscal_year || "", cell: (p) => <td>{p.fiscal_year || "—"}</td> },
  {
    key: "margin_to_date_pct", label: "Margin %", num: true,
    cell: (p) => (
      <td className={`num${marginClass(p)}`} title={p.margin_to_date != null ? `${money(p.margin_to_date)} margin to date` : undefined}>
        {pct(p.margin_to_date_pct)}
      </td>
    ),
  },
  {
    key: "margin_to_date", label: "Margin $", num: true,
    cell: (p) => <td className={`num${marginClass(p)}`}>{money(p.margin_to_date)}</td>,
  },
  {
    key: "budgeted_margin_pct", label: "Budgeted %", num: true,
    cell: (p) => (
      <td className="num cell-muted">
        {noBudgetFor(p) ? "—" : pct(p.budgeted_margin_pct)}
      </td>
    ),
  },
  {
    key: "budgeted_margin", label: "Budgeted margin $", num: true, hidden: true,
    cell: (p) => <td className="num cell-muted">{noBudgetFor(p) ? "—" : money(p.budgeted_margin)}</td>,
  },
  { key: "unbilled_count", label: "Unbilled", num: true, cell: (p) => <td className={`num${n(p.unbilled_count) > 0 ? " cell-key" : ""}`}>{p.unbilled_count ?? "—"}</td> },
  { key: "billed_count", label: "Billed", num: true, cell: countCell("billed_count") },
  { key: "written_off_count", label: "Written off", num: true, cell: countCell("written_off_count") },
  { key: "budgeted_count", label: "Budgeted", num: true, cell: countCell("budgeted_count") },
  { key: "jtd_cost", label: "Cost", num: true, cell: moneyCell("jtd_cost") },
  { key: "direct_costs", label: "Direct costs", num: true, hidden: true, cell: moneyCell("direct_costs") },
  { key: "sub_invoices", label: "Sub invoices", num: true, hidden: true, cell: moneyCell("sub_invoices") },
  { key: "committed_costs", label: "Committed", num: true, hidden: true, cell: moneyCell("committed_costs") },
  { key: "revised_budget", label: "Revised budget", num: true, hidden: true, cell: moneyCell("revised_budget") },
  { key: "invoiced", label: "Invoiced", num: true, sort: periodInvoiced, cell: (p) => <td className="num">{money(periodInvoiced(p))}</td> },
  { key: "hours", label: "Hours", num: true, sort: projectHours, cell: (p) => <td className="num">{hoursText(projectHours(p))}</td> },
  { key: "invoiced_per_hour", label: "Invoiced / hour", num: true, sort: invoicedPerHour, cell: (p) => <td className="num">{money(invoicedPerHour(p))}</td> },
  {
    key: "est_billing", label: "Est. billing value", num: true, sort: (p) => estimatedBilling(p) ?? -Infinity,
    cell: (p) => <td className="num">{money(estimatedBilling(p))}</td>,
  },
  { key: "pct_invoiced", label: "% Invoiced", num: true, hidden: true, cell: (p) => <td className="num">{pct(p.pct_invoiced)}</td> },
  { key: "revised_contract", label: "Contract", num: true, cell: moneyCell("revised_contract") },
  { key: "original_contract", label: "Original contract", num: true, hidden: true, cell: moneyCell("original_contract") },
  {
    key: "invoicing_remaining", label: "Left to invoice", num: true,
    cell: (p) => (
      <td className="num">
        <div className="pct-cell">
          <span>{money(p.invoicing_remaining)}</span>
          {n(p.pct_invoiced) != null && (
            <span className="pct-bar" title={`${pct(p.pct_invoiced)} invoiced`}>
              <span style={{ width: `${Math.min(100, Math.max(0, n(p.pct_invoiced)))}%` }} />
            </span>
          )}
        </div>
      </td>
    ),
  },
  { key: "commitments_left", label: "Commitments left", num: true, sort: commitmentsLeft, cell: (p) => <td className="num">{money(commitmentsLeft(p))}</td> },
  { key: "region", label: "Region", hidden: true, sort: (p) => p.region || "", cell: (p) => <td>{p.region || "—"}</td> },
  { key: "departments", label: "Department", hidden: true, sort: (p) => p.departments || "", cell: (p) => <td>{p.departments || "—"}</td> },
  { key: "refreshed_at", label: "Updated", sort: (p) => (p.refreshed_at ? new Date(p.refreshed_at).getTime() : 0), cell: (p) => <td className="cell-sub">{ago(p.refreshed_at)}</td> },
];
export const CATALOG_BY_KEY = new Map(COLUMN_CATALOG.map((c) => [c.key, c]));

// Export to Excel (Ben, 2026-10-29): each column's raw value + Excel format,
// matching what the table shows (period figures, blanks where the table shows
// "—"). Columns not listed: numbers as money, text as text. Percents go out as
// fractions so Excel's % format reads them right.
export const asPct = (v) => (n(v) == null ? null : n(v) / 100);
export const EXPORT_AS = {
  billing_staleness: { fmt: "int", value: (p) => n(p.billing_staleness) },
  fixed_cost: { value: (p) => (p.fixed_cost ? "Yes" : null) },
  margin_to_date_pct: { fmt: "pct", value: (p) => asPct(p.margin_to_date_pct) },
  budgeted_margin_pct: { fmt: "pct", value: (p) => (noBudgetFor(p) ? null : asPct(p.budgeted_margin_pct)) },
  budgeted_margin: { fmt: "money", value: (p) => (noBudgetFor(p) ? null : n(p.budgeted_margin)) },
  unbilled_count: { fmt: "int" }, billed_count: { fmt: "int" }, written_off_count: { fmt: "int" }, budgeted_count: { fmt: "int" },
  invoiced: { fmt: "money", value: periodInvoiced },
  hours: { fmt: "hours", value: projectHours },
  invoiced_per_hour: { fmt: "money", value: invoicedPerHour },
  est_billing: { fmt: "money", value: estimatedBilling },
  pct_invoiced: { fmt: "pct", value: (p) => asPct(p.pct_invoiced) },
  commitments_left: { fmt: "money", value: commitmentsLeft },
  refreshed_at: { value: (p) => (p.refreshed_at ? new Date(p.refreshed_at).toLocaleString("en-CA", { dateStyle: "short", timeStyle: "short" }) : null) },
};
// Table columns → export columns.
export function exportColumns(columns) {
  return columns.flatMap((c) => {
    if (c.key === "name") return [{ label: "Project", value: (p) => p.name || null }];
    const spec = EXPORT_AS[c.key] || {};
    const fmt = spec.fmt ?? (c.num ? "money" : undefined);
    const value = spec.value || ((p) => (c.num ? n(p[c.key]) : p[c.key] ?? null));
    return [{ label: c.label, fmt, value }];
  });
}

// Header tooltips: what each figure is and where it comes from.
export const COLUMN_TIPS = {
  client_name: "The customer on the project's biggest approved prime contract in Procore",
  project_number: "The project's number in Procore",
  billing_staleness: "Billing Staleness (Days), calculated in Procore by Power Automate. Only calculated for projects in active stages, and resets when there's invoicing activity. Amber over 10 days, red over 21",
  stage: "The project's stage in Procore",
  project_type: "The project's type in Procore (e.g. Service Call, Time and Material)",
  fixed_cost: "The Fixed Cost Project checkbox on the project's Admin page in Procore",
  fiscal_year: "The project's Fiscal Year field in Procore",
  margin_to_date_pct: "Margin to date: (invoiced − cost) ÷ invoiced. Red below zero, amber behind budgeted, green at or above it",
  margin_to_date: "Margin to date in dollars: invoiced − cost",
  budgeted_margin_pct: "Budgeted margin from the project's budget (its Budgeted Margin column). An approved change order raises it until a matching budget change is entered",
  budgeted_margin: "Planned margin in dollars (see Budgeted %)",
  unbilled_count: "T&M tickets, direct costs and commitments not yet billed, written off or marked budgeted in LEDGER",
  billed_count: "Records billed through LEDGER (or marked Already Billed)",
  written_off_count: "Records written off in LEDGER",
  budgeted_count: "Records marked as budgeted in LEDGER",
  jtd_cost: "Cost to date = direct costs + subcontractor invoices (drafts excluded)",
  direct_costs: "Direct costs in Procore, drafts excluded",
  sub_invoices: "Each commitment's latest subcontractor invoice to date, drafts excluded",
  committed_costs: "Total value of commitments, from the project's budget",
  revised_budget: "The project's budget after approved budget changes",
  invoiced: "Owner invoices to date, before retainage, drafts excluded. With a month picked: invoices billed (by billing date) in that month",
  hours: "Crew hours from Procore Timesheets (Einbau's own people), to date — or in the picked month. Read overnight",
  invoiced_per_hour: "Invoiced ÷ crew hours, to date or for the picked month",
  est_billing: "Estimated billing value to date: every T&M hour at the project's rates + 20% on non-payroll direct costs and on approved sub invoices without labour (no S or L cost-type lines). Blank until LEDGER has worked out all three parts",
  pct_invoiced: "Invoiced ÷ contract",
  revised_contract: "Approved prime contracts, including approved change orders",
  original_contract: "Approved prime contracts before change orders, pass-through contracts excluded",
  invoicing_remaining: "Contract − invoiced",
  commitments_left: "Committed − subcontractor invoices to date: what's still to be paid out on commitments",
  region: "The project's region in Procore",
  departments: "The project's department in Procore",
  refreshed_at: "When LEDGER last refreshed this project from Procore. Click a row to refresh it now",
};

// Default setup: catalogue order, catalogue defaults.
export const defaultColumnSetup = () => ({
  order: COLUMN_CATALOG.map((c) => c.key),
  hidden: COLUMN_CATALOG.filter((c) => c.hidden).map((c) => c.key),
});

// A saved setup → the columns to draw. Unknown keys are dropped; columns added
// to the catalogue since someone saved show up in their default position and
// default visibility, so nobody misses a new column.
export function resolveColumns(setup) {
  const saved = setup && Array.isArray(setup.order) ? setup.order.filter((k) => CATALOG_BY_KEY.has(k)) : null;
  if (!saved) return COLUMN_CATALOG.filter((c) => !c.hidden);
  const order = [...saved];
  COLUMN_CATALOG.forEach((c, i) => {
    if (!order.includes(c.key)) {
      const before = COLUMN_CATALOG.slice(0, i).map((x) => x.key).filter((k) => order.includes(k)).pop();
      order.splice(before ? order.indexOf(before) + 1 : 0, 0, c.key);
    }
  });
  const known = new Set(saved);
  const hidden = new Set((setup.hidden || []).filter((k) => CATALOG_BY_KEY.has(k)));
  COLUMN_CATALOG.forEach((c) => { if (!known.has(c.key) && c.hidden) hidden.add(c.key); });
  const ordered = ["name", ...order.filter((k) => k !== "name")];
  return ordered.map((k) => CATALOG_BY_KEY.get(k)).filter((c) => c.locked || !hidden.has(c.key));
}

// Margin % coloured against the project's own budget: red below zero,
// amber when trailing budget, green at or above it.
export function marginClass(p) {
  const mtd = n(p.margin_to_date_pct);
  if (mtd == null) return "";
  if (mtd < 0) return " neg";
  const budgeted = p.budget_status === "ok" ? n(p.budgeted_margin_pct) : null;
  if (budgeted == null) return "";
  return mtd >= budgeted ? " pos" : " warn";
}

export function uniqueValues(projects, key) {
  const set = new Set();
  for (const p of projects) {
    for (const v of String(p[key] || "").split(", ").filter(Boolean)) set.add(v);
  }
  return [...set].sort();
}

// Headline figures for a set of projects — the cards, and each row of their breakdowns.
export function totalsOf(list) {
  const sumOf = (rows, key) => rows.reduce((s, p) => s + (n(typeof key === "function" ? key(p) : p[key]) || 0), 0);
  const contract = sumOf(list, "revised_contract");
  const invoiced = sumOf(list, periodInvoiced);
  const mtd = sumOf(list, "margin_to_date");
  // Margin is all-time on both sides: the Period filter has no monthly cost,
  // so dividing all-time margin by one month's invoicing gave e.g. 609.8%.
  // Only projects with a margin count, so a project missing its cost doesn't dilute it.
  const invoicedToDate = sumOf(list.filter((p) => p.margin_to_date != null), "invoiced");
  // Budgeted margin only from projects that actually have a budget — one
  // with no revised budget reports a meaningless 100%.
  const budgetedProjects = list.filter((p) => p.budget_status === "ok");
  // Each project's budgeted margin is measured against the budget's own contract.
  const budgetedContract = sumOf(budgetedProjects, (p) => p.budget_view_contract ?? p.revised_contract);
  const counted = list.filter((p) => p.counts_at);
  return {
    projects: list.length,
    contract, invoiced, mtd, invoicedToDate,
    hours: sumOf(list, projectHours),
    mtdPct: invoicedToDate ? (mtd / invoicedToDate) * 100 : null,
    budgetedPct: budgetedContract ? (sumOf(budgetedProjects, "budgeted_margin") / budgetedContract) * 100 : null,
    remaining: sumOf(list, "invoicing_remaining"),
    jtd: sumOf(list, "jtd_cost"),
    directCosts: sumOf(list, "direct_costs"),
    subInvoices: sumOf(list, "sub_invoices"),
    commitmentsLeft: sumOf(list, commitmentsLeft),
    pctInvoiced: contract ? (invoiced / contract) * 100 : null,
    unbilled: sumOf(counted, "unbilled_count"),
    billed: sumOf(counted, "billed_count"),
    writtenOff: sumOf(counted, "written_off_count"),
    budgeted: sumOf(counted, "budgeted_count"),
    countedProjects: counted.length,
  };
}
