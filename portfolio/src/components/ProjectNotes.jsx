import { useEffect, useRef, useState } from "react";
import { api } from "../api.js";

// Project notes (Ben, 2026-12-22): the icon at the far right of each project,
// and the pop-out timeline it opens. Everyone reads the same notes; new ones
// are added on top and nothing is overwritten.
const MAX_NOTE = 2000;
const when = (iso) => new Date(iso).toLocaleString("en-CA", { dateStyle: "medium", timeStyle: "short" });

export function NotesButton({ project, count, onOpen }) {
  const label = count ? `${count} note${count === 1 ? "" : "s"} on ${project.name}` : `Add a note to ${project.name}`;
  return (
    <button type="button" className={`notes-btn${count ? " has-notes" : ""}`} onClick={onOpen} aria-label={label} title={count ? `${count} note${count === 1 ? "" : "s"}` : "Notes"}>
      <svg viewBox="0 0 20 20" width="18" height="18" aria-hidden="true">
        <path d="M4 3.5h12a1.5 1.5 0 0 1 1.5 1.5v7.5A1.5 1.5 0 0 1 16 14H9l-4 3.2V14H4a1.5 1.5 0 0 1-1.5-1.5V5A1.5 1.5 0 0 1 4 3.5Z" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinejoin="round" />
        <path d="M6 7.2h8M6 10.2h5" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
      </svg>
      {count > 0 && <span className="notes-badge">{count > 99 ? "99+" : count}</span>}
    </button>
  );
}

export function NotesDialog({ project, canAdd, onCount, onClose, onUnauthorized }) {
  const [notes, setNotes] = useState(null); // null while loading
  const [draft, setDraft] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState(null);
  const box = useRef(null);
  const draftRef = useRef("");
  draftRef.current = draft;

  const show = (list) => { setNotes(list); onCount(list.length); };
  const fail = (e) => (e.unauthorized ? onUnauthorized() : setError(e.message));
  const close = () => {
    if (draftRef.current.trim() && !window.confirm("Close without adding your note?")) return;
    onClose();
  };

  useEffect(() => {
    let live = true;
    const before = document.activeElement;
    box.current?.focus();
    api.notes(project.project_id).then((res) => live && show(res.notes || [])).catch((e) => live && fail(e));
    const onKey = (e) => e.key === "Escape" && close();
    document.addEventListener("keydown", onKey);
    return () => { live = false; document.removeEventListener("keydown", onKey); before?.focus?.(); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  async function add(e) {
    e.preventDefault();
    if (!draft.trim() || saving) return;
    setSaving(true);
    setError(null);
    try {
      const res = await api.addNote(project.project_id, draft);
      setDraft("");
      show(res.notes || []);
    } catch (err) {
      fail(err);
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && close()}>
      <div className="modal notes-modal" role="dialog" aria-modal="true" aria-label={`Notes on ${project.name}`} tabIndex={-1} ref={box}>
        <button type="button" className="icon-btn card-modal-close" onClick={close} aria-label="Close">✕</button>
        <div>
          <span className="stat-label">Project notes</span>
          <h2 className="notes-title">{project.name}</h2>
          <span className="cell-sub">{project.project_number || "No project number"} · Everyone with LEDGER can see these</span>
        </div>
        {canAdd && (
          <form className="notes-form" onSubmit={add}>
            <textarea value={draft} onChange={(e) => setDraft(e.target.value)} maxLength={MAX_NOTE} rows={3} placeholder="Add a note…" aria-label="New note" />
            <div className="notes-actions">
              <span className="cell-sub">Notes can't be edited or deleted once added.</span>
              <button type="submit" className="btn btn-accent btn-sm" disabled={!draft.trim() || saving}>{saving ? "Adding…" : "Add note"}</button>
            </div>
          </form>
        )}
        {error && <div className="banner-error">{error}</div>}
        {!notes && !error && <p className="cell-sub">Loading notes…</p>}
        {notes?.length === 0 && <p className="cell-sub">No notes yet.</p>}
        {notes?.length > 0 && (
          <ol className="notes-list">
            {notes.map((x) => (
              <li key={x.id}>
                <div className="notes-meta"><strong>{x.created_by_name || x.created_by}</strong><time dateTime={x.created_at}>{when(x.created_at)}</time></div>
                <p>{x.body}</p>
              </li>
            ))}
          </ol>
        )}
      </div>
    </div>
  );
}
