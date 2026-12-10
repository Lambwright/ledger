// ============================================================
// Setting projects inactive in Procore (Ben's ask 2026-12-10, portfolio tidy-up).
//
// A LEDGER admin queues projects from the dashboard ("Is Active: No"). The
// overnight run works through them one at a time:
//   1. waits while the project still has a bulk reconciliation queued or
//      running (bulk.js), so its records are settled first;
//   2. takes a last snapshot — the money figures and the record counts — so
//      LEDGER keeps the project's final numbers (Procore stops listing an
//      inactive project, and LEDGER stops refreshing it);
//   3. sets Is Active to No in Procore (PATCH /rest/v1.0/projects/{id}).
// The project stays in LEDGER's database; the dashboard's "Is Active" filter
// (Procore's own wording) shows it again. An admin can set it back to active
// from the dashboard, which is one Procore request, straight away.
// ============================================================

import { dbQuery } from './db.js';
import { procoreRequest } from './procore.js';

let schemaReady = false;
export async function ensureDeactivationSchema(env) {
  if (schemaReady) return;
  await dbQuery(env, `create table if not exists project_deactivations (
    id uuid primary key default gen_random_uuid(),
    tenant_id text not null,
    project_id text not null,
    status text not null default 'queued' check (status in ('queued', 'running', 'done', 'failed', 'cancelled', 'reactivated')),
    requested_by text not null,
    requested_by_name text,
    requested_at timestamptz not null default now(),
    started_at timestamptz,
    completed_at timestamptz,
    error text,
    reactivated_by text,
    reactivated_at timestamptz
  )`, []);
  await dbQuery(env, `create index if not exists project_deactivations_project on project_deactivations (tenant_id, project_id, requested_at desc)`, []);
  schemaReady = true;
}

// Is Active in Procore. Returns the project as Procore reports it afterwards.
export async function setProcoreProjectActive(env, projectId, active) {
  const companyId = env.PROCORE_COMPANY_ID;
  const { status, data } = await procoreRequest(
    env, 'PATCH', `/rest/v1.0/projects/${projectId}?company_id=${companyId}`,
    { company_id: Number(companyId), project: { active: !!active } }
  );
  if (status === 429) {
    const e = new Error('Procore rate limit reached');
    e.status = 429;
    throw e;
  }
  if (status < 200 || status >= 300) {
    const detail = data?.errors ? JSON.stringify(data.errors) : data?.error || data?.message || '';
    throw new Error(`Procore refused (${status})${detail ? `: ${String(detail).slice(0, 200)}` : ''}`);
  }
  if (data?.active !== !!active) throw new Error(`Procore answered ${status} but the project still reads active = ${data?.active}`);
  return data;
}

export async function queueDeactivation(env, tenantId, { projectIds, user }) {
  await ensureDeactivationSchema(env);
  const ids = [...new Set((Array.isArray(projectIds) ? projectIds : []).map(String).filter(Boolean))];
  if (ids.length === 0) throw new Error('Pick at least one project.');
  if (ids.length > 1000) throw new Error('Too many projects at once — 1,000 at most.');
  // Skip projects already inactive, or already queued.
  const queued = await dbQuery(
    env,
    `insert into project_deactivations (tenant_id, project_id, requested_by, requested_by_name)
     select $1, pid, $3, $4 from unnest($2::text[]) as pid
     where not exists (
       select 1 from project_deactivations d
       where d.tenant_id = $1 and d.project_id = pid and d.status in ('queued', 'running')
     )
     and not exists (
       select 1 from portfolio_projects p where p.tenant_id = $1 and p.project_id = pid and p.active = false
     )
     returning project_id`,
    [tenantId, ids, user.username, user.displayName || user.username]
  );
  return { queued: queued.length, skipped: ids.length - queued.length };
}

export async function cancelDeactivation(env, tenantId, projectId) {
  await ensureDeactivationSchema(env);
  const rows = await dbQuery(
    env,
    `update project_deactivations set status = 'cancelled', completed_at = now()
     where tenant_id = $1 and project_id = $2 and status in ('queued', 'failed') returning id`,
    [tenantId, String(projectId)]
  );
  if (rows.length === 0) throw new Error('Nothing queued to cancel. It may already be running or done.');
  return { cancelled: true };
}

// Admin "Set Is Active to Yes": one Procore request, straight away.
export async function reactivateProject(env, tenantId, projectId, user) {
  await ensureDeactivationSchema(env);
  await setProcoreProjectActive(env, projectId, true);
  await dbQuery(env, `update portfolio_projects set active = true, refreshed_at = null where tenant_id = $1 and project_id = $2`, [tenantId, String(projectId)]);
  await dbQuery(
    env,
    `update project_deactivations set status = 'reactivated', reactivated_by = $3, reactivated_at = now()
     where tenant_id = $1 and project_id = $2 and status = 'done'`,
    [tenantId, String(projectId), user.username]
  );
  return { reactivated: true };
}

export async function hasQueuedDeactivation(env, tenantId) {
  await ensureDeactivationSchema(env);
  const rows = await dbQuery(env, `select 1 from project_deactivations where tenant_id = $1 and status = 'queued' limit 1`, [tenantId]);
  return rows.length > 0;
}

// One project per call. `snapshot(projectId)` takes the last money + counts
// snapshot (passed in by portfolio.js, which owns those refreshes).
export async function processNextDeactivation(env, tenantId, snapshot) {
  await ensureDeactivationSchema(env);
  await dbQuery(
    env,
    `update project_deactivations set status = 'queued'
     where tenant_id = $1 and status = 'running' and started_at < now() - interval '20 minutes'`,
    [tenantId]
  );
  // Skip projects whose bulk reconciliation hasn't run yet.
  const claimed = await dbQuery(
    env,
    `update project_deactivations set status = 'running', started_at = now()
     where id = (
       select d.id from project_deactivations d
       where d.tenant_id = $1 and d.status = 'queued'
         and not exists (select 1 from project_deactivations r where r.tenant_id = $1 and r.status = 'running')
         and not exists (
           select 1 from bulk_reconciliations b
           where b.tenant_id = $1 and b.project_id = d.project_id and b.status in ('queued', 'running')
         )
       order by d.requested_at
       limit 1
       for update skip locked
     )
     returning *`,
    [tenantId]
  );
  const job = claimed[0];
  if (!job) return null;
  const projectId = job.project_id;
  try {
    await snapshot(projectId);
    await setProcoreProjectActive(env, projectId, false);
    await dbQuery(env, `update portfolio_projects set active = false where tenant_id = $1 and project_id = $2`, [tenantId, projectId]);
    await dbQuery(env, `update project_deactivations set status = 'done', completed_at = now(), error = null where id = $1`, [job.id]);
    return `set inactive ${projectId}`;
  } catch (e) {
    if (e.status === 429 || /\b429\b|rate limit/i.test(e.message)) {
      // Not the project's fault — back in the queue for the next run.
      await dbQuery(env, `update project_deactivations set status = 'queued', started_at = null where id = $1`, [job.id]);
      throw e;
    }
    await dbQuery(env, `update project_deactivations set status = 'failed', completed_at = now(), error = $2 where id = $1`, [job.id, e.message.slice(0, 500)]);
    return `set inactive FAILED ${projectId}: ${e.message}`;
  }
}
