// Project notes on the dashboard (Ben, 2026-12-22): a running timeline per
// project that everyone with LEDGER can read, e.g. to flag a job that's upside
// down. Notes only ever get added: nothing edits or deletes one, so the
// history of who said what, and when, stays intact. LEDGER only, not Procore.
import { dbQuery } from './db.js';

const MAX_NOTE = 2000;

let ready = false;
async function ensureNotes(env) {
  if (ready) return;
  await dbQuery(env, `create table if not exists project_notes (
    id bigint generated always as identity primary key,
    tenant_id text not null,
    project_id text not null,
    body text not null,
    created_by text not null,
    created_by_name text,
    created_at timestamptz not null default now()
  )`, []);
  await dbQuery(env, `create index if not exists project_notes_project on project_notes (tenant_id, project_id, created_at desc)`, []);
  ready = true;
}

// { project_id: how many notes } for the icons in the list.
export async function noteCounts(env, tenantId) {
  await ensureNotes(env);
  const rows = await dbQuery(env, `select project_id, count(*) as notes from project_notes where tenant_id = $1 group by project_id`, [tenantId]);
  return Object.fromEntries(rows.map((r) => [r.project_id, Number(r.notes)]));
}

// Newest first.
export async function listNotes(env, tenantId, projectId) {
  await ensureNotes(env);
  return dbQuery(env, `select id, body, created_by, created_by_name, created_at from project_notes
    where tenant_id = $1 and project_id = $2 order by created_at desc, id desc`, [tenantId, String(projectId)]);
}

// The author comes from the verified session, never from the page.
export async function addNote(env, tenantId, projectId, text, user) {
  const body = String(text || '').trim();
  if (!body) throw new Error('Write something in the note first.');
  if (body.length > MAX_NOTE) throw new Error(`A note can be up to ${MAX_NOTE.toLocaleString('en-CA')} characters.`);
  await ensureNotes(env);
  const added = await dbQuery(env, `insert into project_notes (tenant_id, project_id, body, created_by, created_by_name)
    select $1, $2, $3, $4, $5 where exists (select 1 from portfolio_projects where tenant_id = $1 and project_id = $2)
    returning id`, [tenantId, String(projectId), body, user.username, user.displayName || null]);
  if (added.length === 0) throw new Error("LEDGER doesn't have that project.");
  return listNotes(env, tenantId, projectId);
}
