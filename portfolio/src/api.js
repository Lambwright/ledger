// LEDGER worker's /portfolio route — authenticated with the Einbau ID token,
// never the sidebar's frontend key. It only ever reads LEDGER's stored
// snapshot rows, except 'refresh_project', which re-pulls one project live.
import { getStoredToken } from "./auth.js";

const WORKER_URL = import.meta.env.VITE_WORKER_URL || "https://ledger.ben-a90.workers.dev";

async function call(action, payload = {}) {
  const token = getStoredToken();
  const res = await fetch(`${WORKER_URL}/portfolio`, {
    method: "POST",
    // No header at all when signed out (never "Bearer null").
    headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify({ action, ...payload }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data.error || `Request failed (${res.status})`);
    err.unauthorized = res.status === 401;
    throw err;
  }
  return data;
}

export const api = {
  // Inactive projects too — the page's "Is Active" filter picks (2026-12-10).
  list: () => call("list", { include_inactive: true }),
  refreshProject: (projectId) => call("refresh_project", { project_id: projectId }),
  refreshCounts: (projectId) => call("refresh_counts", { project_id: projectId }),
  sourceRecords: (projectId) => call("source_records", { project_id: projectId }),
  // LEDGER admins only (checked by the worker) — bulk project reconciliation.
  bulkReconcile: ({ projectIds, disposition, notes, invoiceNumber }) =>
    call("bulk_reconcile", { project_ids: projectIds, disposition, notes, invoice_number: invoiceNumber }),
  reopenProject: (projectId) => call("reopen_project", { project_id: projectId }),
  // Is Active in Procore — LEDGER admins only (checked by the worker).
  setInactive: (projectIds) => call("set_inactive", { project_ids: projectIds }),
  cancelSetInactive: (projectId) => call("cancel_set_inactive", { project_id: projectId }),
  setActive: (projectId) => call("set_active", { project_id: projectId }),
  // This person's own dashboard preferences (e.g. column setup), any level.
  savePrefs: (key, value) => call("save_prefs", { key, value }),
  // Shared (standard) dashboard views — LEDGER admins only (checked by the worker).
  saveSharedView: ({ id, name, config }) => call("save_shared_view", { id, name, config }),
  // One month's crew hours and invoicing per project ("YYYY-MM").
  monthFigures: (month) => call("month_figures", { month }),
  // Hours, invoicing and cost per project per month, for the graphs.
  history: () => call("history"),
  // Project notes: a shared timeline per project (adding needs write access).
  notes: (projectId) => call("project_notes", { project_id: projectId }),
  addNote: (projectId, note) => call("add_project_note", { project_id: projectId, note }),
  deleteSharedView: (id) => call("delete_shared_view", { id }),
  // Overnight reconciling digest — LEDGER admins only (checked by the worker).
  reconcileDigest: () => call("reconcile_digest"),
  reconcileDigestReviewed: (items) => call("reconcile_digest_reviewed", { items }),
};
