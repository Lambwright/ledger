// Small, idempotent schema additions the worker applies to itself the first
// time an instance needs them (LEDGER has no migration runner; the service key
// that the old manual path needed stays server-side). Each is guarded by a
// module flag, so it runs once per worker instance, not per request.
import { dbQuery } from './db.js';

let bulkSchemaReady = false;

// Bulk project reconciliation (Ben's ask 2026-09-30) — see bulk.js.
export async function ensureBulkSchema(env) {
  if (bulkSchemaReady) return;
  await dbQuery(env, `create table if not exists bulk_reconciliations (
    id uuid primary key default gen_random_uuid(),
    tenant_id text not null,
    project_id text not null,
    disposition text not null check (disposition in ('billed', 'reconciled_to_period', 'written_off')),
    notes text,
    invoice_number text,
    status text not null default 'queued' check (status in ('queued', 'running', 'done', 'failed', 'reopened', 'cancelled')),
    requested_by text not null,
    requested_by_name text,
    requested_at timestamptz not null default now(),
    started_at timestamptz,
    completed_at timestamptz,
    record_count integer,
    amount numeric,
    error text,
    reopened_by text,
    reopened_at timestamptz
  )`, []);
  await dbQuery(env, `create index if not exists bulk_reconciliations_project on bulk_reconciliations (tenant_id, project_id, requested_at desc)`, []);
  await dbQuery(env, `alter table billing_records add column if not exists bulk_reconciliation_id uuid`, []);
  // The write-off reason list gains 'bulk_reconciliation'. Replace the check
  // constraint only if it doesn't already allow it.
  const constraints = await dbQuery(env, `
    select conname, pg_get_constraintdef(oid) as def from pg_constraint
    where conrelid = 'write_offs'::regclass and contype = 'c' and pg_get_constraintdef(oid) like '%reason_category%'`, []);
  if (!constraints.some(c => c.def.includes('bulk_reconciliation'))) {
    for (const c of constraints) {
      await dbQuery(env, `alter table write_offs drop constraint "${c.conname.replace(/"/g, '')}"`, []);
    }
    await dbQuery(env, `alter table write_offs add constraint write_offs_reason_category_check check (reason_category in
      ('warranty', 'service_call', 'goodwill', 'pm_decision', 'other', 'already_billed', 'bulk_reconciliation')) not valid`, []);
    // NOT VALID: applies to new rows only, so an odd reason on some old row
    // can't make this migration fail halfway (constraint dropped, not re-added).
  }
  bulkSchemaReady = true;
}

let prefsSchemaReady = false;

// Per-person view preferences (Ben, 2026-10-06: dashboard column setup), keyed
// by Einbau ID username. Only ever the person's own view — never billing data.
export async function ensurePrefsSchema(env) {
  if (prefsSchemaReady) return;
  await dbQuery(env, `create table if not exists user_preferences (
    tenant_id text not null,
    username text not null,
    pref_key text not null,
    value jsonb not null,
    updated_at timestamptz not null default now(),
    primary key (tenant_id, username, pref_key)
  )`, []);
  prefsSchemaReady = true;
}

let portfolioActualsReady = false;

// The budget view's own cost and invoicing totals, kept beside the actuals so
// the dashboard can flag a project whose budget doesn't cover everything
// (2026-10-07). See refreshProjectSnapshot.
export async function ensurePortfolioActualsColumns(env) {
  if (portfolioActualsReady) return;
  await dbQuery(env, `alter table portfolio_projects
    add column if not exists budget_view_cost numeric,
    add column if not exists budget_view_invoiced numeric,
    add column if not exists fiscal_year text,
    add column if not exists pc_original_all numeric,
    add column if not exists billing_staleness numeric,
    add column if not exists est_dc numeric,
    add column if not exists est_sub numeric,
    add column if not exists est_tm numeric,
    add column if not exists budget_view_contract numeric,
    add column if not exists project_type text,
    add column if not exists fixed_cost boolean,
    add column if not exists client_id text,
    add column if not exists client_name text,
    add column if not exists cost_months_at timestamptz,
    add column if not exists counts_by_type jsonb`, []);
  // One-time catch-up (2026-10-21): rows refreshed under the old budgeted-margin
  // rule (budget_basis 'original'/'live') get re-read overnight. A refresh sets
  // budget_basis to null, so this stops matching once they're done. dirty_at
  // 3h back keeps it out of daytime runs (portfolio.js RECENT_CHANGE_HOURS).
  await dbQuery(env, `update portfolio_projects set dirty_at = now() - interval '3 hours'
    where budget_basis is not null and dirty_at is null`, []);
  await dbQuery(env, `create table if not exists commitment_cost_types (
    tenant_id text not null,
    commitment_id text not null,
    cost_types text[] not null,
    checked_at timestamptz not null default now(),
    primary key (tenant_id, commitment_id)
  )`, []);
  portfolioActualsReady = true;
}

let lineCacheReady = false;

// The sidebar lists' memory of each record's line ids and amounts (2026-11-16),
// see linecache.js. record_kind: 'direct_cost', 'commitment',
// 'commitment_change_order', or 'prime_change_order' (draft-CO existence checks,
// lines always []).
export async function ensureLineCacheSchema(env) {
  if (lineCacheReady) return;
  await dbQuery(env, `create table if not exists procore_line_cache (
    tenant_id text not null,
    project_id text not null,
    record_kind text not null,
    record_id text not null,
    stamp text not null,
    lines jsonb not null,
    fetched_at timestamptz not null default now(),
    primary key (tenant_id, project_id, record_kind, record_id)
  )`, []);
  lineCacheReady = true;
}

let materialSchemaReady = false;

// T&M ticket materials (2026-10-23) bill as billing_records.record_type
// 'tm_material' (procore_record_id = the Procore material id). The table's
// record_type check constraint predates them, so widen it once.
export async function ensureMaterialSchema(env) {
  if (materialSchemaReady) return;
  const rows = await dbQuery(env, `select pg_get_constraintdef(oid) as def from pg_constraint
    where conrelid = 'billing_records'::regclass and contype = 'c' and conname = 'billing_records_record_type_check'`, []);
  if (!rows[0] || !rows[0].def.includes('tm_material')) {
    await dbQuery(env, `alter table billing_records drop constraint if exists billing_records_record_type_check`, []);
    await dbQuery(env, `alter table billing_records add constraint billing_records_record_type_check check (record_type in
      ('tm_ticket', 'direct_cost', 'sub_invoice', 'timecard', 'billing_period', 'direct_cost_line', 'commitment_line', 'tm_material'))`, []);
  }
  materialSchemaReady = true;
}
