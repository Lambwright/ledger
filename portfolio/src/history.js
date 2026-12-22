// Month-by-month figures for the graphs, added up over whichever projects the
// filters show. Rows come from the worker's "history" action:
// [project_id, "YYYY-MM", hours, invoiced, invoices, direct costs, sub invoices].
import { n } from "./columns.jsx";

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
export const MONTH_NAMES = MONTHS;
export const monthLabel = (key) => `${MONTHS[Number(key.slice(5, 7)) - 1]} ${key.slice(0, 4)}`;
const nextMonth = (key) => {
  const y = Number(key.slice(0, 4));
  const m = Number(key.slice(5, 7));
  return m === 12 ? `${y + 1}-01` : `${y}-${String(m + 1).padStart(2, "0")}`;
};
const thisMonth = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
};
export const NO_CLIENT = "No client on contract";

// A project whose cost by month is loaded (1970 = LEDGER couldn't read it).
const hasCostHistory = (p) => p.cost_months_at && new Date(p.cost_months_at).getFullYear() > 2000;

const COST_READY = 0.9;

const empty = () => ({ hours: 0, invoiced: 0, invoices: 0, cost: 0, marginInvoiced: 0, projects: 0 });

export function buildHistory(rows, projects) {
  const byId = new Map(projects.map((p) => [p.project_id, p]));
  const now = thisMonth();
  const months = new Map();
  const clients = new Map();
  for (const [id, month, hours, invoiced, invoices, direct, sub] of rows) {
    const p = byId.get(id);
    if (!p || month > now) continue;
    const costed = hasCostHistory(p);
    const client = p.client_name || NO_CLIENT;
    if (!clients.has(client)) clients.set(client, new Map());
    for (const map of [months, clients.get(client)]) {
      if (!map.has(month)) map.set(month, empty());
      const m = map.get(month);
      m.hours += hours;
      m.invoiced += invoiced;
      m.invoices += invoices;
      m.projects += 1;
      // Margin counts a project only once its cost is known by month —
      // invoicing without its cost would overstate it.
      if (costed) {
        m.cost += direct + sub;
        m.marginInvoiced += invoiced;
      }
    }
  }
  const list = [];
  const keys = [...months.keys()].sort();
  if (keys.length) {
    for (let k = keys[0]; k <= now; k = nextMonth(k)) list.push({ key: k, partial: k === now, ...(months.get(k) || empty()) });
  }
  // Only projects with money or hours can be missing anything.
  const active = projects.filter((p) => n(p.jtd_cost) || n(p.invoiced));
  // Share of the money (cost + invoicing) on projects whose costs are loaded. Below
  // COST_READY a handful of projects would pass for the company, so nothing is drawn.
  const size = (p) => Math.abs(n(p.jtd_cost) || 0) + Math.abs(n(p.invoiced) || 0);
  const total = active.reduce((sum, p) => sum + size(p), 0);
  const loaded = active.filter(hasCostHistory);
  const share = total > 0 ? loaded.reduce((sum, p) => sum + size(p), 0) / total : 0;
  return { months: list, clients, costLoaded: loaded.length, costTotal: active.length, costReady: share >= COST_READY };
}

// Margin % over the `span` months ending at index i; null when nothing was invoiced.
export function marginAt(months, i, span) {
  let invoiced = 0;
  let cost = 0;
  for (let j = Math.max(0, i - span + 1); j <= i; j++) {
    invoiced += months[j].marginInvoiced;
    cost += months[j].cost;
  }
  return invoiced > 0 ? ((invoiced - cost) / invoiced) * 100 : null;
}

// One client's month; null until every project invoiced in it has its cost loaded.
export const marginOf = (m) => (m && m.marginInvoiced > 0 && Math.abs(m.marginInvoiced - m.invoiced) < 1 ? ((m.marginInvoiced - m.cost) / m.marginInvoiced) * 100 : null);

// The last `range` months ("12" | "24" | "all").
export function lastMonths(months, range) {
  return range === "all" ? months : months.slice(-Number(range));
}

// Month values laid out Jan–Dec per calendar year, newest first (at most 3 years).
export function byYear(months, valueAt) {
  const years = [...new Set(months.map((m) => m.key.slice(0, 4)))].sort().reverse().slice(0, 3);
  return years
    .map((year) => ({
      name: year,
      values: MONTHS.map((_, i) => {
        const at = months.findIndex((m) => m.key === `${year}-${String(i + 1).padStart(2, "0")}`);
        return at < 0 ? null : valueAt(months, at);
      }),
    }))
    .filter((y) => y.values.some((v) => v != null));
}
