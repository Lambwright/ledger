import { useEffect, useRef, useState } from "react";

// LEDGER's graphs, drawn as SVG in the page's own colours: the current series
// in the person's accent, earlier years in grey (then dashed grey), so the
// lines tell apart without relying on colour. Measures with different units get
// their own panel over one shared month axis — never two scales on one plot.

export function useWidth(initial = 600) {
  const ref = useRef(null);
  const [width, setWidth] = useState(initial);
  useEffect(() => {
    if (!ref.current) return undefined;
    const measure = () => { const w = ref.current?.clientWidth; if (w) setWidth(w); };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(ref.current);
    return () => observer.disconnect();
  }, []);
  return [ref, width];
}

function niceTicks(min, max, count) {
  if (min === max) max = min + 1;
  const raw = (max - min) / count;
  const mag = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].map((s) => s * mag).find((s) => s >= raw);
  const ticks = [];
  for (let t = Math.floor(min / step) * step; t < max + step * 0.999; t += step) ticks.push(Math.round(t * 1e6) / 1e6);
  return ticks;
}

const LEFT = 48;
const RIGHT = 14;
const TITLE = 30;
const GAP = 12;
const AXIS = 22;

// panels: [{ title, kind: "line" | "bar", format, axisFormat, height, floor, series: [{ name, values }] }]
// labels: one per position; short: the axis version; partial: index of a month still in progress.
export function PanelChart({ panels, labels, short, partial = -1, describe }) {
  const [ref, width] = useWidth();
  const [at, setAt] = useState(null);
  const count = labels.length;
  const plotW = Math.max(60, width - LEFT - RIGHT);
  const band = plotW / Math.max(1, count);
  const x = (i) => LEFT + band * (i + 0.5);

  let top = 0;
  const laid = panels.map((p) => {
    const y0 = top + TITLE;
    top = y0 + p.height + GAP;
    const all = p.series.flatMap((s) => s.values).filter((v) => v != null);
    const floor = p.floor ?? -Infinity;
    const ticks = niceTicks(Math.max(floor, Math.min(0, ...all)), Math.max(0, ...all), 3);
    const lo = ticks[0];
    const hi = ticks[ticks.length - 1];
    // Values under the floor sit on it; the tooltip still gives the real figure.
    const y = (v) => y0 + p.height * (1 - (Math.max(lo, v) - lo) / (hi - lo));
    return { ...p, y0, y, ticks };
  });
  const height = top - GAP + AXIS;
  // As many month labels as fit, always including the Januaries (which carry the year).
  const every = [1, 2, 3, 6, 12].find((k) => k * band >= (k === 1 ? 34 : 46)) || 12;
  const january = Math.max(0, short.findIndex((l) => l.startsWith("Jan")));

  const move = (e) => {
    const box = e.currentTarget.getBoundingClientRect();
    const i = Math.floor(((e.clientX - box.left) * (width / box.width) - LEFT) / band);
    setAt(i >= 0 && i < count ? i : null);
  };
  const onKey = (e) => {
    if (e.key === "ArrowRight") setAt((i) => Math.min(count - 1, (i ?? -1) + 1));
    else if (e.key === "ArrowLeft") setAt((i) => Math.max(0, (i ?? count) - 1));
    else if (e.key === "Escape") setAt(null);
    else return;
    e.preventDefault();
  };

  return (
    <div className="chart" ref={ref}>
      <svg
        width={width} height={height} viewBox={`0 0 ${width} ${height}`} role="img" aria-label={describe} tabIndex={0}
        onPointerMove={move} onPointerLeave={() => setAt(null)} onKeyDown={onKey} onBlur={() => setAt(null)}
      >
        {laid.map((p) => (
          <g key={p.title}>
            <text x={0} y={p.y0 - 16} className="chart-title">{p.title}</text>
            {p.ticks.map((t) => (
              <g key={t}>
                <line x1={LEFT} x2={width - RIGHT} y1={p.y(t)} y2={p.y(t)} className={t === 0 ? "chart-zero" : "chart-grid"} />
                <text x={LEFT - 8} y={p.y(t) + 3.5} textAnchor="end" className="chart-tick">{p.axisFormat(t)}</text>
              </g>
            ))}
            {at != null && <rect x={LEFT + band * at} y={p.y0} width={band} height={p.height} className="chart-hover" />}
            {p.kind === "bar"
              ? p.series[0].values.map((v, i) => {
                  if (!v) return null;
                  const w = Math.min(24, Math.max(2, band - 3));
                  const h = Math.abs(p.y(v) - p.y(0));
                  return (
                    <path
                      key={i} className={`chart-bar${i === partial ? " is-partial" : ""}`}
                      d={barPath(x(i) - w / 2, p.y(0), w, h, v < 0)}
                    />
                  );
                })
              : p.series.map((s, k) => (
                  <g key={s.name} className={`chart-s${k}`}>
                    <path className="chart-line" d={linePath(s.values, x, p.y)} />
                    <EndDot values={s.values} x={x} y={p.y} />
                    {at != null && s.values[at] != null && <circle cx={x(at)} cy={p.y(s.values[at])} r={4} className="chart-dot" />}
                  </g>
                ))}
          </g>
        ))}
        {short.map((l, i) => ((i - january) % every === 0) && (
          <text key={i} x={x(i)} y={height - 6} textAnchor="middle" className="chart-tick">{l}</text>
        ))}
      </svg>
      {at != null && (
        <div className="chart-tip" style={x(at) > width / 2 ? { right: width - x(at) + band / 2 + 6 } : { left: x(at) + band / 2 + 6 }}>
          <div className="chart-tip-head">{labels[at]}{at === partial ? " (so far)" : ""}</div>
          {panels.flatMap((p) => p.series.map((s, k) => (
            <div className="chart-tip-row" key={`${p.title}|${s.name}`}>
              <span className={`chart-key chart-s${p.kind === "bar" ? 0 : k}`} />
              <strong>{s.values[at] == null ? "—" : p.format(s.values[at])}</strong>
              <span>{p.series.length > 1 ? `${p.short || p.title}, ${s.name}` : p.short || p.title}</span>
            </div>
          )))}
        </div>
      )}
    </div>
  );
}

// Square at the baseline, rounded at the data end.
function barPath(left, base, w, h, down) {
  const r = Math.min(4, w / 2, h);
  const s = down ? 1 : -1;
  return `M${left},${base} v${s * (h - r)} q0,${s * r} ${r},${s * r} h${w - 2 * r} q${r},0 ${r},${-s * r} v${-s * (h - r)} z`;
}

// Breaks where there's no figure rather than joining across the gap.
function linePath(values, x, y) {
  let d = "";
  let pen = false;
  values.forEach((v, i) => {
    if (v == null) { pen = false; return; }
    d += `${pen ? "L" : "M"}${x(i).toFixed(1)},${y(v).toFixed(1)}`;
    pen = true;
  });
  return d;
}

function EndDot({ values, x, y }) {
  const i = values.findLastIndex((v) => v != null);
  return i < 0 ? null : <circle cx={x(i)} cy={y(values[i])} r={4} className="chart-dot" />;
}

export function YearLegend({ years }) {
  return (
    <div className="chart-legend">
      {years.map((y, k) => (
        <span key={y}><span className={`chart-key chart-s${k}`} />{y}</span>
      ))}
    </div>
  );
}

// A small run of columns for the medium cards: last 12 months, no axis.
export function MiniColumns({ months, value, format, caption }) {
  const max = Math.max(1, ...months.map((m) => value(m)));
  return (
    <div className="mini">
      <div className="mini-cols">
        {months.map((m) => (
          <span key={m.key} className={`mini-col${m.partial ? " is-partial" : ""}`} title={`${m.label}${m.partial ? " (so far)" : ""}: ${format(value(m))}`}>
            <span style={{ height: `${Math.max(value(m) > 0 ? 3 : 0, (Math.max(0, value(m)) / max) * 100)}%` }} />
          </span>
        ))}
      </div>
      <span className="stat-caption">{caption}</span>
    </div>
  );
}
