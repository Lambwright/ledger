import { Fragment, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Card } from "./CardBoard.jsx";

// Export as PDF (Ben, 2026-12-22): the page laid out sheet by sheet in LEDGER's
// own look (and the person's accent), then handed to the browser's "Save as
// PDF". Page 1 is the cards and the filters applied; then the project list.
// Columns that don't fit across go on further sheets, with the project's name
// and number repeated on the left of each.

const SHEET = { landscape: [1056, 816], portrait: [816, 1056] }; // US Letter at 96 dpi
const PAD = 30;
const NAME_W = 230;
const ROW_H = 24;
const HEAD_H = 34;
const TOP_H = 44;
const COLUMN_W = {
  stage: 140, project_type: 96, departments: 100, region: 90, client_name: 120, fiscal_year: 62, fixed_cost: 52,
  billing_staleness: 64, hours: 66, refreshed_at: 64, unbilled_count: 62, billed_count: 56, written_off_count: 60, budgeted_count: 62,
  margin_to_date_pct: 62, budgeted_margin_pct: 66, pct_invoiced: 62,
};
const widthOf = (c) => COLUMN_W[c.key] || 84;

// Columns split into page-wide groups, shared out evenly so the last page isn't
// left with a single one. Name and number are on every page already.
export function columnPages(columns, orientation) {
  const room = SHEET[orientation][0] - 2 * PAD - NAME_W;
  const rest = columns.filter((x) => x.key !== "name" && x.key !== "project_number");
  const split = (limit) => {
    const pages = [[]];
    let used = 0;
    for (const c of rest) {
      if (used + widthOf(c) > limit && pages[pages.length - 1].length) { pages.push([]); used = 0; }
      pages[pages.length - 1].push(c);
      used += widthOf(c);
    }
    return pages;
  };
  const fewest = split(room).length;
  let limit = Math.ceil(rest.reduce((sum, c) => sum + widthOf(c), 0) / fewest);
  while (limit < room && split(limit).length > fewest) limit += 10;
  return split(Math.min(limit, room));
}

export default function PrintReport({ orientation, title, viewName, applied, layout, data, projects, columns, sortLabel, cellContext, onDone }) {
  const [w, h] = SHEET[orientation];
  const colPages = columnPages(columns, orientation);
  const perPage = Math.floor((h - 2 * PAD - TOP_H - HEAD_H) / ROW_H);
  const rowPages = [];
  for (let i = 0; i < projects.length; i += perPage) rowPages.push(projects.slice(i, i + perPage));
  const zones = layout.more ? [layout.top, layout.extra] : [layout.top];
  const cards = zones.flat();
  const pageCount = 1 + rowPages.length * colPages.length;
  const printed = new Date().toLocaleString("en-CA", { dateStyle: "medium", timeStyle: "short" });
  const finish = useRef(onDone);

  useEffect(() => {
    const previous = document.title;
    let cancelled = false;
    const done = () => { if (!cancelled) finish.current(); };
    window.addEventListener("afterprint", done);
    (async () => {
      await document.fonts?.ready;
      await new Promise((r) => setTimeout(r, 350)); // graphs measure themselves first
      if (cancelled) return;
      document.title = title; // the PDF's suggested file name
      window.print();
    })();
    return () => {
      cancelled = true;
      document.title = previous;
      window.removeEventListener("afterprint", done);
    };
  }, [title]);

  const sheet = (key, page, children) => (
    <div className="sheet" key={key} style={{ width: w, height: h, padding: PAD }}>
      <div className="sheet-head">
        <span className="sheet-brand">LEDGER</span>
        <span>{viewName} · {projects.length} project{projects.length === 1 ? "" : "s"} · {printed}</span>
        <span>Page {page} of {pageCount}</span>
      </div>
      {children}
    </div>
  );

  let page = 1;
  return createPortal(
    <div className="print-root">
      <style>{`@page { size: letter ${orientation}; margin: 0; }`}</style>
      {sheet("cards", page, (
        <>
          <div className="sheet-filters">
            <b>Filters</b>{applied.length ? applied.map(([label, value]) => <span key={label}>{label}: {value}</span>) : <span>None</span>}
            <span>Sorted by: {sortLabel}</span>
          </div>
          <FitBox width={w - 2 * PAD}>
            <div className="board">
              {cards.map((item) => <Card key={item.id} item={item} data={data} setOpts={() => {}} />)}
            </div>
          </FitBox>
        </>
      ))}
      {rowPages.map((rows, r) => colPages.map((cols, c) => {
        page += 1;
        return sheet(`${r}-${c}`, page, (
          <table className="table sheet-table">
            <colgroup>
              <col style={{ width: NAME_W }} />
              {cols.map((col) => <col key={col.key} style={{ width: widthOf(col) }} />)}
              {/* A short last page keeps its columns' normal widths. */}
              {c > 0 && c === colPages.length - 1 && <col />}
            </colgroup>
            <thead><tr style={{ height: HEAD_H }}><th>Project</th>{cols.map((col) => <th key={col.key} className={col.num ? "num" : ""}>{col.label}</th>)}{c > 0 && c === colPages.length - 1 && <th />}</tr></thead>
            <tbody>
              {rows.map((p) => (
                <tr key={p.project_id} style={{ height: ROW_H }}>
                  <td className="sheet-name"><div>{p.name}</div><small>{p.project_number || "—"}</small></td>
                  {cols.map((col) => <Fragment key={col.key}>{col.cell(p, cellContext)}</Fragment>)}
                  {c > 0 && c === colPages.length - 1 && <td />}
                </tr>
              ))}
            </tbody>
          </table>
        ));
      }))}
    </div>,
    document.body
  );
}

// Scales the cards down until they fit page 1.
function FitBox({ width, children }) {
  const outer = useRef(null);
  const inner = useRef(null);
  const [scale, setScale] = useState(1);
  useLayoutEffect(() => {
    // A narrower scale means a wider layout, which changes the height: settle it.
    const fit = () => {
      if (!inner.current || !outer.current) return;
      const room = outer.current.clientHeight;
      const need = inner.current.offsetHeight * scale;
      if (need > room + 1 && scale > 0.35) setScale(Math.max(0.35, scale * Math.max(0.8, Math.min(0.98, room / need))));
    };
    fit();
    const observer = new ResizeObserver(fit);
    observer.observe(inner.current);
    return () => observer.disconnect();
  }, [scale]);
  return (
    <div className="sheet-fit" ref={outer}>
      <div ref={inner} style={{ width: width / scale, transform: `scale(${scale})`, transformOrigin: "0 0" }}>{children}</div>
    </div>
  );
}
