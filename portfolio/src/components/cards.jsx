import { useMemo } from "react";
import { billingModeOf, commitmentsLeft, hoursText, money, n, pct, totalsOf } from "../columns.jsx";
import { byYear, lastMonths, marginAt, marginOf, monthLabel, MONTH_NAMES, NO_CLIENT } from "../history.js";
import { MiniColumns, PanelChart, YearLegend } from "./charts.jsx";

// Every card and graph the board can show (CardBoard.jsx). Each offers fixed
// sizes (Ben, 2026-12-22): S is the headline, M adds context, L the full
// breakdown. `body` gets { size, totals, projects, hist, period, opts, setOpts }.

const whole = (v) => Math.round(v).toLocaleString("en-CA");
const compactMoney = (v) =>
  v == null ? "—" : Number(v).toLocaleString("en-CA", { style: "currency", currency: "CAD", notation: "compact", maximumFractionDigits: 1 });
const compact = (v) => Number(v).toLocaleString("en-CA", { notation: "compact", maximumFractionDigits: 1 });
const pct0 = (v) => `${Math.round(v)}%`;

// ---- Small controls inside a card (hidden on the PDF) ----

function Choice({ label, value, options, onChange }) {
  return (
    <span className="choice" role="group" aria-label={label}>
      {options.map(([key, text]) => (
        <button key={key} type="button" aria-pressed={value === key} onClick={() => onChange(key)}>{text}</button>
      ))}
    </span>
  );
}

const RANGES = [["12", "12 months"], ["24", "24 months"], ["all", "All"]];

function Waiting({ hist }) {
  if (hist?.error) return <p className="card-wait">Couldn&apos;t load the history: {hist.error}</p>;
  return <p className="card-wait">{hist ? "Nothing in these months for the projects shown." : "Loading the history…"}</p>;
}

// Projects without cost by month are left out of margin, and it says so.
function CostNote({ hist, what = "Margin covers" }) {
  if (!hist || hist.costLoaded >= hist.costTotal) return null;
  return (
    <span className="stat-caption">
      {what} {hist.costLoaded} of {hist.costTotal} projects so far. LEDGER works through the rest overnight.
    </span>
  );
}

function Stat({ value, sub }) {
  return (
    <>
      <span className="stat-value">{value}</span>
      {sub && <span className="stat-sub">{sub}</span>}
    </>
  );
}

function TopProjects({ projects, value, format = money, title, count = 5 }) {
  const top = projects.map((p) => [p, n(value(p)) || 0]).filter(([, v]) => v > 0).sort((a, b) => b[1] - a[1]).slice(0, count);
  if (!top.length) return null;
  const max = top[0][1];
  return (
    <div className="top-list">
      <span className="stat-caption">{title}</span>
      {top.map(([p, v]) => (
        <div key={p.project_id} className="top-row">
          <span className="top-name" title={p.name}>{p.name}</span>
          <span className="meter"><span style={{ width: `${(v / max) * 100}%` }} /></span>
          <span className="top-value">{format(v)}</span>
        </div>
      ))}
    </div>
  );
}

function Recent({ hist, value, format, what }) {
  if (!hist?.months?.length) return null;
  const months = lastMonths(hist.months, "12").map((m) => ({ ...m, label: monthLabel(m.key) }));
  return <MiniColumns months={months} value={value} format={format} caption={`${what} per month, last 12 months`} />;
}

// ---- Margin to date vs budgeted ----

const GROUPS = [["departments", "Department"], ["region", "Region"], ["client_name", "Client"], ["billing", "Billing type"]];
const BILLING = { tm: "T&M", fixed_price: "Fixed price", non_billable: "Non-billable" };
const groupOf = (p, by) => (by === "billing" ? BILLING[billingModeOf(p)] || billingModeOf(p) : p[by]) || "(none)";

function Gap({ actual, budgeted }) {
  if (actual == null || budgeted == null) return null;
  const gap = actual - budgeted;
  return <span className={`gap-chip ${gap >= 0 ? "gap-up" : "gap-down"}`}>{gap >= 0 ? "▲" : "▼"} {Math.abs(gap).toFixed(1)} pts</span>;
}

function MarginCard({ size, totals, projects, period, opts, setOpts }) {
  const by = opts.by || "departments";
  const groups = useMemo(() => {
    if (size !== "L") return [];
    const map = new Map();
    for (const p of projects) {
      const g = groupOf(p, by);
      if (!map.has(g)) map.set(g, []);
      map.get(g).push(p);
    }
    return [...map].map(([name, list]) => ({ name, ...totalsOf(list) }))
      .filter((g) => g.invoicedToDate || g.jtd)
      .sort((a, b) => b.invoicedToDate - a.invoicedToDate);
  }, [size, projects, by]);
  if (size === "S") {
    return (
      <>
        <span className={`stat-value${n(totals.mtdPct) < 0 ? " neg" : ""}`}>{pct(totals.mtdPct)}</span>
        <span className="stat-caption">budgeted {pct(totals.budgetedPct)}</span>
      </>
    );
  }
  return (
    <>
      <div className="margin-compare">
        <div>
          <span className={`stat-big${n(totals.mtdPct) < 0 ? " neg" : ""}`}>{pct(totals.mtdPct)}</span>
          <span className="stat-caption">{period ? "all time, not just this month" : "to date"} · {money(totals.mtd)}</span>
        </div>
        <span className="margin-vs">vs</span>
        <div>
          <span className="stat-big stat-big-muted">{pct(totals.budgetedPct)}</span>
          <span className="stat-caption">budgeted</span>
        </div>
        <Gap actual={totals.mtdPct} budgeted={totals.budgetedPct} />
      </div>
      {size === "L" && (
        <>
          <div className="card-controls"><Choice label="Break down by" value={by} options={GROUPS} onChange={(v) => setOpts({ by: v })} /></div>
          <div className="card-table">
            <table>
              <thead><tr><th>{GROUPS.find(([k]) => k === by)[1]}</th><th>Projects</th><th>Invoiced</th><th>Cost</th><th>Margin $</th><th>Margin %</th><th>Budgeted %</th><th>Gap</th></tr></thead>
              <tbody>
                {groups.slice(0, 12).map((g) => (
                  <tr key={g.name}>
                    <td>{g.name}</td><td>{g.projects}</td><td>{money(g.invoicedToDate)}</td><td>{money(g.jtd)}</td>
                    <td className={g.mtd < 0 ? "neg" : ""}>{money(g.mtd)}</td>
                    <td className={g.mtdPct < 0 ? "neg" : ""}>{pct(g.mtdPct)}</td>
                    <td>{pct(g.budgetedPct)}</td>
                    <td>{g.mtdPct != null && g.budgetedPct != null ? `${g.mtdPct >= g.budgetedPct ? "+" : "−"}${Math.abs(g.mtdPct - g.budgetedPct).toFixed(1)} pts` : "—"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {groups.length > 12 && <span className="stat-caption">The 12 with the most invoiced, of {groups.length}.</span>}
        </>
      )}
    </>
  );
}

// ---- LEDGER records ----

const STATUSES = [["unbilled", "Unbilled"], ["billed", "Billed"], ["writtenOff", "Written off"], ["budgeted", "Budgeted"]];
const TYPES = [["tm", "T&M tickets"], ["dc", "Direct costs"], ["cm", "Commitments"]];

// Active projects only, whatever the filters show (Ben, 2026-12-23): records on
// a project set inactive are closed business. With no active project: dashes.
function RecordsCard({ size, projects: shown }) {
  const projects = useMemo(() => shown.filter((p) => p.active !== false), [shown]);
  const totals = useMemo(() => totalsOf(projects), [projects]);
  const none = projects.length === 0;
  const count = (v) => (none ? "—" : v.toLocaleString());
  const split = useMemo(() => {
    if (size !== "L" || projects.length === 0) return null;
    const withSplit = projects.filter((p) => p.counts_by_type?.tm);
    const rows = TYPES.map(([key, label]) => ({
      key, label,
      ...Object.fromEntries(STATUSES.map(([s]) => [s, withSplit.reduce((sum, p) => sum + (p.counts_by_type[key]?.[s] || 0), 0)])),
    }));
    return { rows, projects: withSplit.length };
  }, [size, projects]);
  if (size === "S") return <Stat value={count(totals.unbilled)} sub="unbilled" />;
  return (
    <>
      <div className="record-counts">
        {STATUSES.map(([key, label]) => (
          <div key={key} className={`record-count${key === "unbilled" ? " record-count-key" : ""}`}>
            <span className={`stat-big${key === "unbilled" ? "" : " stat-big-muted"}`}>{count(totals[key])}</span>
            <span className="stat-caption">{label.toLowerCase()}</span>
          </div>
        ))}
      </div>
      <span className="stat-caption">
        {none ? "Only active projects are counted here." : <>T&amp;M tickets, direct costs and commitments · counted on {totals.countedProjects} of {totals.projects} active projects</>}
      </span>
      {split && (
        <div className="card-split">
          <div>
            <div className="card-table">
              <table>
                <thead><tr><th>Type</th>{STATUSES.map(([k, l]) => <th key={k}>{l}</th>)}</tr></thead>
                <tbody>
                  {split.rows.map((r) => (
                    <tr key={r.key}><td>{r.label}</td>{STATUSES.map(([k]) => <td key={k}>{r[k].toLocaleString()}</td>)}</tr>
                  ))}
                </tbody>
              </table>
            </div>
            <span className="stat-caption">
              By type on {split.projects} of {totals.countedProjects} counted projects
              {split.projects < totals.countedProjects ? "; LEDGER works through the rest overnight, so these add up to less than the totals above" : ""}.
              A partly billed record counts in more than one column.
            </span>
          </div>
          <TopProjects projects={projects} value={(p) => p.unbilled_count} format={whole} title="Most unbilled records" count={6} />
        </div>
      )}
    </>
  );
}

// ---- Single-figure cards ----

function CostsCard({ size, totals, hist }) {
  const parts = totals.directCosts + totals.subInvoices;
  return (
    <>
      <Stat value={money(totals.jtd)} />
      {size !== "S" && (
        <>
          {parts > 0 && (
            <div>
              <div className="split-bar">
                <span className="split-a" style={{ flexGrow: totals.directCosts }} />
                <span className="split-b" style={{ flexGrow: totals.subInvoices }} />
              </div>
              <div className="split-legend">
                <span><i className="split-a" />Direct costs {money(totals.directCosts)}</span>
                <span><i className="split-b" />Sub invoices {money(totals.subInvoices)}</span>
              </div>
            </div>
          )}
          {hist?.costReady && <Recent hist={hist} value={(m) => m.cost} format={money} what="Cost" />}
          <CostNote hist={hist} what={hist?.costReady ? "The months cover" : "Cost by month appears once LEDGER has loaded enough of it:"} />
        </>
      )}
    </>
  );
}

function InvoicedCard({ size, totals, hist, period }) {
  return (
    <>
      <Stat value={money(totals.invoiced)} sub={period ? null : `${pct(totals.pctInvoiced)} of contract`} />
      {size !== "S" && <Recent hist={hist} value={(m) => m.invoiced} format={money} what="Invoiced" />}
    </>
  );
}

function HoursCard({ size, totals, hist }) {
  return (
    <>
      <Stat value={hoursText(totals.hours)} sub={totals.hours > 0 ? `${money(totals.invoiced / totals.hours)} invoiced / hour` : null} />
      {size !== "S" && <Recent hist={hist} value={(m) => m.hours} format={(v) => `${whole(v)} h`} what="Hours" />}
    </>
  );
}

const figure = (key, title, value) => function FigureCard({ size, totals, projects }) {
  return (
    <>
      <Stat value={money(totals[key])} />
      {size !== "S" && <TopProjects projects={projects} value={value} title={title} />}
    </>
  );
};

// ---- Margin over time, with crew hours below on the same months ----

function useSpan(hist, range) {
  return useMemo(() => {
    const months = hist?.months || [];
    const shown = lastMonths(months, range);
    return { months, shown, offset: months.length - shown.length };
  }, [hist, range]);
}
const shortMonths = (shown) => shown.map((m, i) => (i === 0 || m.key.endsWith("-01") ? `${MONTH_NAMES[Number(m.key.slice(5)) - 1]} ’${m.key.slice(2, 4)}` : MONTH_NAMES[Number(m.key.slice(5)) - 1]));

function TrendCard({ size, hist, opts, setOpts }) {
  const range = opts.range || "12";
  const span = opts.smooth === "1" ? 1 : 3;
  const compare = opts.compare === "years";
  const { months, shown, offset } = useSpan(hist, range);
  const h = size === "L" ? [190, 110] : [130, 80];
  if (!shown.length) return <Waiting hist={hist} />;
  // The month in progress has costs before its invoices, so its margin isn't drawn.
  const margin = (all, i) => (all[i].partial ? null : marginAt(all, i, span));
  const marginName = span === 1 ? "Margin %" : "Margin %, 3-month average";
  const years = compare ? byYear(months, margin) : [];
  const yearHours = compare ? byYear(months, (all, i) => all[i].hours) : [];
  const both = !compare ? [] : !hist.costReady ? yearHours.map((y) => y.name) : years.map((y) => y.name).filter((y) => yearHours.some((x) => x.name === y));
  const pick = (list) => both.map((y) => list.find((x) => x.name === y));
  return (
    <>
      <div className="card-controls">
        <Choice label="Compare" value={compare ? "years" : "run"} options={[["run", "Timeline"], ["years", "Year over year"]]} onChange={(v) => setOpts({ compare: v })} />
        {!compare && <Choice label="Months" value={range} options={RANGES} onChange={(v) => setOpts({ range: v })} />}
        {hist.costReady && <Choice label="Margin" value={String(span)} options={[["3", "3-month average"], ["1", "Each month"]]} onChange={(v) => setOpts({ smooth: v })} />}
      </div>
      {compare && <YearLegend years={both} />}
      <PanelChart
        describe="Margin percent and crew hours by month"
        labels={compare ? MONTH_NAMES : shown.map((m) => monthLabel(m.key))}
        short={compare ? MONTH_NAMES : shortMonths(shown)}
        partial={compare ? -1 : shown.findIndex((m) => m.partial)}
        panels={[
          ...(hist.costReady ? [{ title: marginName, short: "Margin", kind: "line", height: h[0], floor: -100, format: pct, axisFormat: pct0,
            series: compare ? pick(years) : [{ name: "Margin", values: shown.map((_, i) => margin(months, i + offset)) }] }] : []),
          { title: "Crew hours", kind: compare ? "line" : "bar", height: h[1], format: (v) => `${whole(v)} h`, axisFormat: compact,
            series: compare ? pick(yearHours) : [{ name: "Hours", values: shown.map((m) => m.hours) }] },
        ]}
      />
      {!hist.costReady && (
        <span className="stat-caption">
          The margin line appears once LEDGER has loaded costs for most of the money on these projects: {hist.costLoaded} of {hist.costTotal} projects so far. It works through the rest overnight.
        </span>
      )}
      {hist.costReady && <span className="stat-caption">
        Invoiced less cost, by invoice date and cost date. One month can swing when costs land before their invoice; the 3-month average smooths that.
      </span>}
      {hist.costReady && <CostNote hist={hist} />}
    </>
  );
}

// ---- Invoicing cadence ----

function CadenceCard({ size, hist, opts, setOpts }) {
  const range = opts.range || "12";
  const compare = opts.compare === "years";
  const { months, shown } = useSpan(hist, range);
  const h = size === "L" ? [130, 130] : [100, 100];
  if (!shown.length) return <Waiting hist={hist} />;
  const counts = compare ? byYear(months, (all, i) => all[i].invoices) : [];
  const amounts = compare ? byYear(months, (all, i) => all[i].invoiced) : [];
  const done = shown.filter((m) => !m.partial);
  const total = done.reduce((s, m) => ({ n: s.n + m.invoices, amt: s.amt + m.invoiced }), { n: 0, amt: 0 });
  return (
    <>
      <div className="card-controls">
        <Choice label="Compare" value={compare ? "years" : "run"} options={[["run", "Timeline"], ["years", "Year over year"]]} onChange={(v) => setOpts({ compare: v })} />
        {!compare && <Choice label="Months" value={range} options={RANGES} onChange={(v) => setOpts({ range: v })} />}
      </div>
      {compare && <YearLegend years={counts.map((y) => y.name)} />}
      <PanelChart
        describe="Invoices issued and amount invoiced by month"
        labels={compare ? MONTH_NAMES : shown.map((m) => monthLabel(m.key))}
        short={compare ? MONTH_NAMES : shortMonths(shown)}
        partial={compare ? -1 : shown.findIndex((m) => m.partial)}
        panels={[
          { title: "Invoices issued", kind: compare ? "line" : "bar", height: h[0], format: whole, axisFormat: compact,
            series: compare ? counts : [{ name: "Invoices", values: shown.map((m) => m.invoices) }] },
          { title: "Amount invoiced", kind: compare ? "line" : "bar", height: h[1], format: money, axisFormat: compactMoney,
            series: compare ? amounts : [{ name: "Invoiced", values: shown.map((m) => m.invoiced) }] },
        ]}
      />
      {!compare && total.n > 0 && (
        <span className="stat-caption">
          On average {(total.n / done.length).toFixed(0)} invoices a month, {money(total.amt / total.n)} each (complete months only).
        </span>
      )}
    </>
  );
}

// ---- Most active clients, month by month ----

const MEASURES = [["hours", "Hours"], ["invoiced", "Invoiced"], ["cost", "Cost"]];

function ClientsCard({ size, hist, opts, setOpts }) {
  const by = opts.by || "hours";
  const months = hist?.months || [];
  const complete = months.filter((m) => !m.partial);
  const fallback = (complete[complete.length - 1] || months[months.length - 1])?.key;
  const month = months.some((m) => m.key === opts.month) ? opts.month : fallback;
  if (!month) return <Waiting hist={hist} />;
  const total = months.find((m) => m.key === month);
  const ranked = [...hist.clients]
    .map(([name, map]) => ({ name, map, ...(map.get(month) || { hours: 0, invoiced: 0, cost: 0, marginInvoiced: 0, projects: 0 }) }))
    .filter((c) => c.hours > 0 || c.cost > 0 || c.invoiced > 0)
    .sort((a, b) => b[by] - a[by]);
  const top = ranked.slice(0, size === "L" ? 10 : 6);
  const share = (v) => (total[by] > 0 ? (v / total[by]) * 100 : 0);
  const strip = lastMonths(months, "12");
  const peak = Math.max(1, ...top.flatMap((c) => strip.map((m) => c.map.get(m.key)?.[by] || 0)));
  const fmt = by === "hours" ? (v) => `${whole(v)} h` : money;
  return (
    <>
      <div className="card-controls">
        <select value={month} onChange={(e) => setOpts({ month: e.target.value === fallback ? undefined : e.target.value })} aria-label="Month">
          {[...months].reverse().map((m) => <option key={m.key} value={m.key}>{monthLabel(m.key)}{m.partial ? " (so far)" : ""}</option>)}
        </select>
        <Choice label="Rank by" value={by} options={MEASURES} onChange={(v) => setOpts({ by: v })} />
      </div>
      <span className="print-only stat-caption">{monthLabel(month)}, ranked by {by}</span>
      {top.length === 0 ? <Waiting hist={hist} /> : (
        <div className="card-table clients">
          <table>
            <thead>
              <tr>
                <th>Client</th><th>Share of {by}</th><th>Hours</th><th>Invoiced</th><th>Cost</th><th>Margin</th>
                {size === "L" && <th className="heat-head">{by === "hours" ? "Hours" : by === "cost" ? "Cost" : "Invoiced"}, {monthLabel(strip[0].key)} to {monthLabel(strip[strip.length - 1].key)}</th>}
              </tr>
            </thead>
            <tbody>
              {top.map((c) => {
                const margin = marginOf(c);
                return (
                  <tr key={c.name}>
                    <td className={c.name === NO_CLIENT ? "cell-muted" : ""} title={c.name}><span className="client-name">{c.name}</span></td>
                    <td><span className="share"><span className="meter"><span style={{ width: `${top[0][by] > 0 ? Math.max(0, (c[by] / top[0][by]) * 100) : 0}%` }} /></span>{pct0(share(c[by]))}</span></td>
                    <td>{c.hours ? whole(c.hours) : "—"}</td><td>{money(c.invoiced)}</td><td>{money(c.cost)}</td>
                    <td className={margin < 0 ? "neg" : ""}>{margin == null ? "—" : pct0(margin)}</td>
                    {size === "L" && (
                      <td className="heat">
                        {strip.map((m) => {
                          const v = c.map.get(m.key)?.[by] || 0;
                          return <span key={m.key} className={m.key === month ? "is-now" : ""} title={`${monthLabel(m.key)}: ${fmt(v)}`}><i style={{ opacity: v > 0 ? 0.15 + 0.85 * (v / peak) : 0 }} /></span>;
                        })}
                      </td>
                    )}
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      <span className="stat-caption">
        {ranked.length} client{ranked.length === 1 ? "" : "s"} with hours, cost or invoicing in {monthLabel(month)}. Margin is that month&apos;s invoicing less its cost.
      </span>
      <CostNote hist={hist} />
    </>
  );
}

export const CARDS = [
  { id: "margin", title: "Margin to date vs budgeted", sizes: ["S", "M", "L"], Body: MarginCard },
  { id: "records", title: "LEDGER records", sizes: ["S", "M", "L"], Body: RecordsCard },
  { id: "costs", title: "Total costs", sizes: ["S", "M"], Body: CostsCard },
  { id: "invoiced", title: "Total invoiced", monthTitle: "Invoiced in month", sizes: ["S", "M"], Body: InvoicedCard },
  { id: "hours", title: "Crew hours", monthTitle: "Crew hours in month", sizes: ["S", "M"], Body: HoursCard },
  { id: "contract", title: "Contract value", sizes: ["S", "M"], Body: figure("contract", "Biggest contracts", (p) => p.revised_contract) },
  { id: "remaining", title: "Left to invoice", sizes: ["S", "M"], Body: figure("remaining", "Most left to invoice", (p) => p.invoicing_remaining) },
  { id: "commitments", title: "Commitments left to pay", sizes: ["S", "M"], Body: figure("commitmentsLeft", "Most left to pay", commitmentsLeft) },
  { id: "trend", title: "Margin and crew hours over time", sizes: ["M", "L"], chart: true, Body: TrendCard },
  { id: "cadence", title: "Invoicing cadence", sizes: ["M", "L"], chart: true, Body: CadenceCard },
  { id: "clients", title: "Most active clients", sizes: ["M", "L"], chart: true, Body: ClientsCard },
];
export const CARD_BY_ID = new Map(CARDS.map((c) => [c.id, c]));
