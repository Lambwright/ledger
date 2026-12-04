// Wrong-sub-job alerts (Ben, 2026-12-04). On project 562949955456785 the crews
// switched from scope sub jobs (91–96) to new floor sub jobs, but the old sub
// jobs can't be deactivated (they're invoiced). Each morning a Power Automate
// flow asks LEDGER for any NEW timesheet entries on the old sub jobs and posts
// them to the PM in Teams.
//
//   - The nightly hours sync (hours.js) already reads every timesheet entry from
//     the last ~6 weeks. It hands those entries to saveSubJobEntries, which keeps
//     the ones that carry a sub job. Zero extra Procore calls.
//   - POST /alerts/wrong-sub-job (handleSubJobAlerts) is the flow's call. The
//     flow holds the project, the old sub job codes and the switch date; LEDGER
//     holds nothing project-specific. Each entry is reported once.
//   - Auth: the LEDGER_ALERTS_KEY secret, sent as X-Ledger-Alerts-Key. It only
//     opens this one read, never the general passthrough.

import { dbQuery } from './db.js';

let ready = false;
async function ensureSchema(env) {
  if (ready) return;
  await dbQuery(env, `create table if not exists timecard_sub_job_entries (
    tenant_id text not null, entry_id text not null, project_id text not null, project_name text,
    work_date date not null, hours numeric not null, worker text, sub_job_code text not null, sub_job_name text,
    cost_code text, approval_status text, updated_at timestamptz not null default now(),
    primary key (tenant_id, entry_id)
  )`, []);
  await dbQuery(env, `create table if not exists sub_job_alerts_sent (
    tenant_id text not null, entry_id text not null, sent_at timestamptz not null default now(),
    primary key (tenant_id, entry_id)
  )`, []);
  ready = true;
}

// Replaces the stored sub-job entries dated from..through with what Procore has
// now, so an entry that was recoded or deleted since last night drops out.
export async function saveSubJobEntries(env, tenantId, entries, from, through) {
  await ensureSchema(env);
  const rows = entries.filter((e) => !e.deleted_at && e.project_id && e.date && e.sub_job?.code);
  await dbQuery(env, `delete from timecard_sub_job_entries where tenant_id = $1 and work_date >= $2::date and work_date <= $3::date`,
    [tenantId, from, through]);
  for (let i = 0; i < rows.length; i += 200) {
    const chunk = rows.slice(i, i + 200);
    const values = [];
    const params = [tenantId];
    chunk.forEach((e, j) => {
      const b = 2 + j * 10;
      values.push(`($1, $${b}, $${b + 1}, $${b + 2}, $${b + 3}::date, $${b + 4}, $${b + 5}, $${b + 6}, $${b + 7}, $${b + 8}, $${b + 9})`);
      params.push(String(e.id), String(e.project_id), e.project?.name || null, e.date, Number(e.hours) || 0,
        e.party?.name || null, String(e.sub_job.code), e.sub_job.name || null,
        e.cost_code?.full_code || null, e.approval_status || null);
    });
    await dbQuery(env, `insert into timecard_sub_job_entries
      (tenant_id, entry_id, project_id, project_name, work_date, hours, worker, sub_job_code, sub_job_name, cost_code, approval_status)
      values ${values.join(', ')}
      on conflict (tenant_id, entry_id) do update set project_id = excluded.project_id, project_name = excluded.project_name,
        work_date = excluded.work_date, hours = excluded.hours, worker = excluded.worker, sub_job_code = excluded.sub_job_code,
        sub_job_name = excluded.sub_job_name, cost_code = excluded.cost_code, approval_status = excluded.approval_status, updated_at = now()`, params);
  }
  return rows.length;
}

const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const STATUS = { pending: 'Pending', reviewed: 'Reviewed', completed: 'Completed', approved: 'Approved' };

// The flow's call. Body: { project_id, sub_jobs: ["91", ...], from: "YYYY-MM-DD", peek?: true }.
// Answers with the entries not reported before (and marks them reported, unless
// peek), plus a ready-to-post Teams message.
export async function handleSubJobAlerts(request, env) {
  const json = (body, status) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
  if (request.method !== 'POST') return json({ error: 'POST only' }, 405);
  if (!env.LEDGER_ALERTS_KEY) return json({ error: 'alerts are not set up yet (LEDGER_ALERTS_KEY missing)' }, 503);
  if (request.headers.get('X-Ledger-Alerts-Key') !== env.LEDGER_ALERTS_KEY) return json({ error: 'unauthorized' }, 401);
  let body;
  try {
    body = await request.json();
  } catch {
    return json({ error: 'body must be JSON' }, 400);
  }
  const projectId = String(body?.project_id || '');
  const subJobs = Array.isArray(body?.sub_jobs) ? body.sub_jobs.map((s) => String(s).trim()).filter(Boolean) : [];
  const from = String(body?.from || '');
  if (!/^\d{5,}$/.test(projectId)) return json({ error: 'project_id must be a Procore project id' }, 400);
  if (subJobs.length === 0 || subJobs.length > 50) return json({ error: 'sub_jobs must list 1–50 sub job codes, e.g. ["91","92"]' }, 400);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(from)) return json({ error: 'from must be a date, YYYY-MM-DD' }, 400);

  await ensureSchema(env);
  const tenantId = String(env.PROCORE_COMPANY_ID);
  const rows = await dbQuery(env, `select e.entry_id, e.project_name, e.work_date::text as work_date, e.hours, e.worker,
      e.sub_job_code, e.sub_job_name, e.cost_code, e.approval_status
    from timecard_sub_job_entries e
    where e.tenant_id = $1 and e.project_id = $2 and e.sub_job_code = any($3::text[]) and e.work_date >= $4::date
      and not exists (select 1 from sub_job_alerts_sent s where s.tenant_id = e.tenant_id and s.entry_id = e.entry_id)
    order by e.work_date, e.worker`, [tenantId, projectId, subJobs, from]);
  const synced = (await dbQuery(env, `select hours_synced_at from portfolio_sync_state where tenant_id = $1`, [tenantId]))[0]?.hours_synced_at || null;

  if (rows.length && !body.peek) {
    await dbQuery(env, `insert into sub_job_alerts_sent (tenant_id, entry_id) select $1, unnest($2::text[]) on conflict do nothing`,
      [tenantId, rows.map((r) => r.entry_id)]);
  }

  const entries = rows.map((r) => ({
    date: r.work_date, worker: r.worker || 'Unknown', hours: Number(r.hours),
    sub_job: `${r.sub_job_code}${r.sub_job_name ? ` - ${r.sub_job_name.replace(/^\d+\s*-\s*/, '')}` : ''}`,
    cost_code: r.cost_code, approval_status: STATUS[r.approval_status] || r.approval_status || ''
  }));
  const hours = Math.round(entries.reduce((s, e) => s + e.hours, 0) * 100) / 100;
  const projectName = rows[0]?.project_name || projectId;
  const teams = entries.length === 0 ? '' :
    `<p><b>⚠ ${entries.length} timesheet ${entries.length === 1 ? 'entry' : 'entries'} on old sub jobs</b> (${esc(subJobs.join(', '))}) — ${esc(projectName)}, ${hours} h</p>` +
    `<p>Please move ${entries.length === 1 ? 'it' : 'them'} to the right floor sub job in Procore Timesheets before approving.</p><ul>` +
    entries.map((e) => `<li>${esc(e.date)} · ${esc(e.worker)} · ${e.hours} h · <b>${esc(e.sub_job)}</b>${e.cost_code ? ` · ${esc(e.cost_code)}` : ''}${e.approval_status ? ` · ${esc(e.approval_status)}` : ''}</li>`).join('') +
    `</ul>`;
  return json({ project_id: projectId, count: entries.length, hours, timesheets_read_at: synced, entries, teams_message: teams }, 200);
}
