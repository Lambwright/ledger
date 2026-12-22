import { useEffect, useRef, useState } from "react";

// Excel or PDF, in one menu beside Reload (Ben, 2026-12-22).
export default function ExportMenu({ disabled, onExcel, onPdf }) {
  const [open, setOpen] = useState(false);
  const ref = useRef(null);
  useEffect(() => {
    if (!open) return undefined;
    const close = (e) => { if (ref.current && !ref.current.contains(e.target)) setOpen(false); };
    const onKey = (e) => e.key === "Escape" && setOpen(false);
    document.addEventListener("click", close);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("click", close);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);
  const pick = (fn) => () => { setOpen(false); fn(); };
  return (
    <div className="column-picker" ref={ref}>
      <button type="button" className="btn btn-ghost btn-sm" aria-haspopup="true" aria-expanded={open} disabled={disabled} onClick={() => setOpen((v) => !v)}>
        Export ▾
      </button>
      {open && (
        <div className="column-picker-menu export-menu">
          <button type="button" onClick={pick(() => onPdf("landscape"))}>PDF, landscape<small>Cards, filters and the list as shown</small></button>
          <button type="button" onClick={pick(() => onPdf("portrait"))}>PDF, portrait<small>Fewer columns fit on each page</small></button>
          <button type="button" onClick={pick(onExcel)}>Excel<small>The list as shown, plus the filters applied</small></button>
        </div>
      )}
    </div>
  );
}
