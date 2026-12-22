// The filters, folded away at the top of the page (Ben, 2026-12-22). They
// filter everything below: the cards, the graphs and the project list.

// A field label with an explanation on hover or keyboard focus.
export function Field({ label, tip, children }) {
  return (
    <div className="filter-field">
      <span className="filter-label">
        {label}
        {tip && <span className="tip" tabIndex={0} role="note" aria-label={tip} data-tip={tip}>?</span>}
      </span>
      {children}
    </div>
  );
}

export function FilterToggle({ open, onToggle, applied, onClear }) {
  return (
    <div className="filter-bar">
      <button type="button" className="btn btn-ghost btn-sm" aria-expanded={open} aria-controls="filter-panel" onClick={onToggle}>
        Filters{applied.length > 0 ? ` (${applied.length})` : ""} {open ? "▴" : "▾"}
      </button>
      {applied.length > 0 && (
        <>
          <span className="filter-applied">
            {applied.map(([label, value]) => <span key={label} className="filter-chip"><b>{label}</b> {value}</span>)}
          </span>
          <button type="button" className="link-btn" onClick={onClear}>Reset</button>
        </>
      )}
    </div>
  );
}
