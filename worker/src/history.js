// Month-by-month history behind the dashboard's graphs (Ben, 2026-12-22):
// cost per project per month, next to the crew hours and invoicing hours.js
// already keeps, plus each project's client.
//
// Cost by month comes from records every refresh already reads, so it adds no
// Procore calls: direct costs on their own date, and each sub invoice on its
// billing date for what it added to the commitment's total to date. The months
// add up to the project's Cost figure (direct_costs + sub_invoices).
//
// Closed projects only refresh monthly, so the overnight run also works through
// any project without history yet (portfolio.js, backfillHistory).
import { dbQuery } from './db.js';
import { ensurePortfolioActualsColumns } from './schema.js';
import { ensureHoursSchema } from './hours.js';

const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
const round2 = (v) => Math.round(v * 100) / 100;
const monthOf = (date) => `${String(date).slice(0, 7)}-01`;

let ready = false;
export async function ensureHistorySchema(env) {
  if (ready) return;
  await ensurePortfolioActualsColumns(env);
  await dbQuery(env, `create table if not exists project_cost_monthly (
    tenant_id text not null, project_id text not null, month date not null,
    direct_costs numeric not null default 0, sub_invoices numeric not null default 0,
    updated_at timestamptz not null default now(),
    primary key (tenant_id, project_id, month)
  )`, []);
  ready = true;
}

// Map of "YYYY-MM-01" → { direct, sub } from the (non-draft) lists.
export function costByMonth(directCosts, requisitions) {
  const months = new Map();
  const add = (date, key, amount) => {
    if (!date || !amount) return;
    const m = monthOf(date);
    const cur = months.get(m) || { direct: 0, sub: 0 };
    cur[key] += amount;
    months.set(m, cur);
  };
  for (const d of directCosts) {
    add(d.direct_cost_date || d.received_date || d.created_at, 'direct', num(d.grand_total ?? d.amount));
  }
  const byCommitment = new Map();
  for (const r of requisitions) {
    if (!byCommitment.has(r.commitment_id)) byCommitment.set(r.commitment_id, []);
    byCommitment.get(r.commitment_id).push(r);
  }
  const dateOf = (r) => String(r.billing_date || r.requisition_end || r.created_at || '');
  for (const list of byCommitment.values()) {
    list.sort((a, b) => dateOf(a).localeCompare(dateOf(b)) || num(a.number) - num(b.number));
    let toDate = 0; // highest total so far, the same basis as the Cost figure
    for (const r of list) {
      const v = num(r.summary?.total_completed_and_stored_to_date);
      if (v <= toDate) continue;
      add(dateOf(r), 'sub', v - toDate);
      toDate = v;
    }
  }
  return months;
}

// The customer on the project's biggest approved prime contract (any contract
// if none is approved yet).
export function clientOf(contracts) {
  const named = (contracts || []).filter((c) => c.vendor?.name);
  const approved = named.filter((c) => ['Approved', 'Complete'].includes(c.status));
  const best = (approved.length ? approved : named)
    .slice()
    .sort((a, b) => num(b.revised_contract_amount) - num(a.revised_contract_amount))[0];
  return best ? { id: String(best.vendor.id), name: String(best.vendor.name).trim() } : null;
}

// Replaces one project's cost-by-month and client. `actuals` is
// fetchProjectActuals' result; a list that failed to load leaves what's stored.
export async function saveProjectHistory(env, tenantId, projectId, actuals) {
  await ensureHistorySchema(env);
  const pid = String(projectId);
  const client = clientOf(actuals.contracts);
  if (client) {
    await dbQuery(env, `update portfolio_projects set client_id = $3, client_name = $4 where tenant_id = $1 and project_id = $2`,
      [tenantId, pid, client.id, client.name]);
  }
  if (!actuals.directCostList || !actuals.requisitions) return false;
  const rows = [...costByMonth(actuals.directCostList, actuals.requisitions).entries()];
  await dbQuery(env, `delete from project_cost_monthly where tenant_id = $1 and project_id = $2`, [tenantId, pid]);
  if (rows.length > 0) {
    const values = [];
    const params = [tenantId, pid];
    rows.forEach(([month, v], i) => {
      const b = 3 + i * 3;
      values.push(`($1, $2, $${b}::date, $${b + 1}, $${b + 2})`);
      params.push(month, round2(v.direct), round2(v.sub));
    });
    await dbQuery(env, `insert into project_cost_monthly (tenant_id, project_id, month, direct_costs, sub_invoices) values ${values.join(', ')}
      on conflict (tenant_id, project_id, month) do update set
        direct_costs = excluded.direct_costs, sub_invoices = excluded.sub_invoices, updated_at = now()`, params);
  }
  await dbQuery(env, `update portfolio_projects set cost_months_at = now() where tenant_id = $1 and project_id = $2`, [tenantId, pid]);
  return true;
}

// Everything the graphs draw, one row per project per month:
// [project_id, "YYYY-MM", hours, invoiced, invoices, direct costs, sub invoices].
// The page adds up only the projects its filters show. DB only.
export async function portfolioHistory(env, tenantId) {
  await ensureHoursSchema(env);
  await ensureHistorySchema(env);
  const rows = await dbQuery(env, `
    select project_id, to_char(month, 'YYYY-MM') as month,
           sum(hours) as hours, sum(invoiced) as invoiced, sum(invoices) as invoices, sum(direct) as direct, sum(sub) as sub
    from (
      select project_id, month, hours, 0 as invoiced, 0 as invoices, 0 as direct, 0 as sub from project_hours_monthly where tenant_id = $1
      union all
      select project_id, month, 0, invoiced, invoices, 0, 0 from project_invoiced_monthly where tenant_id = $1
      union all
      select project_id, month, 0, 0, 0, direct_costs, sub_invoices from project_cost_monthly where tenant_id = $1
    ) x
    group by project_id, month`, [tenantId]);
  return {
    rows: rows.map((r) => [r.project_id, r.month, Number(r.hours), Number(r.invoiced), Number(r.invoices), Number(r.direct), Number(r.sub)])
  };
}
