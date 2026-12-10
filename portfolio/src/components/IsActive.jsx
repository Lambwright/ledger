import { BusyLabel } from "./Loading.jsx";

// Procore's "Is Active" (Ben's ask 2026-12-10, portfolio tidy-up). LEDGER
// admins queue projects to be set inactive; the overnight run takes a last
// snapshot, then sets Is Active to No in Procore (worker/src/deactivate.js).
// Inactive projects keep that snapshot and show with the Is Active filter.

const day = (ts) => (ts ? new Date(ts).toLocaleDateString("en-CA", { month: "short", day: "numeric", year: "numeric" }) : "");

export const isActiveValue = (p) => (p.active === false ? "No" : "Yes");
export const isQueuedInactive = (p) => p.active !== false && ["queued", "running"].includes(p.deactivation_status);

export function ActiveBadge({ project: p, isAdmin }) {
  if (p.active === false) {
    return (
      <span className="badge badge-muted" title="Inactive in Procore. These are the figures from LEDGER's last snapshot, taken before it was set inactive.">
        Inactive
      </span>
    );
  }
  if (isQueuedInactive(p)) return <span className="badge badge-muted">Setting inactive…</span>;
  if (p.deactivation_status === "failed" && isAdmin) return <span className="badge badge-warn">Setting inactive failed</span>;
  return null;
}

export function ActiveDetail({ project: p, isAdmin, busy, onCancel, onReactivate }) {
  const inactive = p.active === false;
  const queued = isQueuedInactive(p);
  const failed = !inactive && p.deactivation_status === "failed";
  if (!inactive && !queued && !(failed && isAdmin)) return null;
  return (
    <div className="bulk-detail">
      {inactive && (
        <div>
          <strong>Is Active: No.</strong>{" "}
          {p.deactivation_status === "done"
            ? `Set inactive by ${p.deactivation_by} on ${day(p.deactivation_at)}.`
            : "Set inactive in Procore."}{" "}
          These figures are LEDGER's last snapshot{p.refreshed_at ? ` (${day(p.refreshed_at)})` : ""}. LEDGER doesn't refresh inactive projects.
        </div>
      )}
      {queued && (
        <div>
          Queued by {p.deactivation_by} to be set <strong>inactive</strong> overnight. LEDGER takes a last snapshot first,
          and waits for any bulk reconciliation on the project to finish.
        </div>
      )}
      {failed && <div className="detail-error">Setting inactive failed: {p.deactivation_error}</div>}
      {isAdmin && (inactive || (queued && p.deactivation_status === "queued") || failed) && (
        <button
          className="btn btn-ghost btn-sm"
          disabled={busy}
          onClick={(e) => { e.stopPropagation(); (inactive ? onReactivate : onCancel)(p); }}
        >
          {busy ? <BusyLabel /> : inactive ? "Set Is Active to Yes" : failed ? "Clear" : "Cancel"}
        </button>
      )}
    </div>
  );
}
