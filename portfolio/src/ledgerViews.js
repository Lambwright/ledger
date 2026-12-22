// LEDGER's own table views (Ben, 2026-12-22): ready-made column sets for each
// question people bring to the list. Nobody can edit them — changing columns
// while on one offers "Save as my view" instead. Each fits one landscape PDF
// page across (PrintReport.jsx drops Project # there: it sits under the name).
import { COLUMN_CATALOG } from "./columns.jsx";

const view = (key, name, about, columns, sort) => {
  const shown = ["name", "project_number", ...columns];
  const rest = COLUMN_CATALOG.map((c) => c.key).filter((k) => !shown.includes(k));
  return { key, name, about, config: { columns: { order: [...shown, ...rest], hidden: rest }, sort } };
};

export const LEDGER_VIEWS = [
  view("margin", "Margin", "Margin to date against each project's budgeted margin",
    ["stage", "revised_contract", "invoiced", "jtd_cost", "margin_to_date", "margin_to_date_pct", "budgeted_margin_pct", "budgeted_margin"],
    { key: "margin_to_date", dir: "desc" }),
  view("records", "LEDGER records", "What's been billed, budgeted or written off in LEDGER, and what hasn't",
    ["stage", "billing_staleness", "unbilled_count", "billed_count", "budgeted_count", "written_off_count", "est_billing", "invoiced", "invoicing_remaining"],
    { key: "unbilled_count", dir: "desc" }),
  view("commitments", "Commitments", "What's committed to subs and suppliers, invoiced so far and still to pay",
    ["stage", "region", "committed_costs", "sub_invoices", "commitments_left", "revised_budget", "jtd_cost"],
    { key: "commitments_left", dir: "desc" }),
  view("costs", "Costs", "Where the money has gone, against budget and invoicing",
    ["stage", "jtd_cost", "direct_costs", "sub_invoices", "committed_costs", "revised_budget", "invoiced", "margin_to_date_pct"],
    { key: "jtd_cost", dir: "desc" }),
  view("hours", "Hours and invoicing", "Crew hours next to invoicing, and what each hour brings in",
    ["departments", "stage", "hours", "invoiced", "invoiced_per_hour", "est_billing", "jtd_cost", "margin_to_date_pct"],
    { key: "hours", dir: "desc" }),
  view("invoicing", "Invoicing progress", "How much of each contract is invoiced, and how long since the last activity",
    ["stage", "billing_staleness", "revised_contract", "invoiced", "pct_invoiced", "invoicing_remaining", "est_billing"],
    { key: "invoicing_remaining", dir: "desc" }),
];
