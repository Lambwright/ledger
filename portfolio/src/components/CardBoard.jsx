import { useEffect, useRef, useState } from "react";
import { CARDS, CARD_BY_ID } from "./cards.jsx";

// The cards and graphs above the project list (Ben, 2026-12-22). Each person
// arranges their own: drag to reorder, pick a size, add or remove. `more` is
// the part folded behind "More insights". Saved per Einbau ID (portfolio_cards).
//
// Layout: { more: bool, top: [{ id, size, opts }], extra: [...] }

const SIZE_NAMES = { S: "Small", M: "Medium", L: "Large" };

export const defaultLayout = () => ({
  more: false,
  top: [
    { id: "margin", size: "M" }, { id: "records", size: "M" },
    ...["costs", "invoiced", "hours", "contract", "remaining", "commitments"].map((id) => ({ id, size: "S" })),
  ],
  extra: [{ id: "trend", size: "M" }, { id: "cadence", size: "M" }, { id: "clients", size: "L" }],
});

// A saved layout, minus anything this version doesn't know.
export function cleanLayout(saved) {
  if (!saved || !Array.isArray(saved.top) || !Array.isArray(saved.extra)) return defaultLayout();
  const seen = new Set();
  const clean = (list) => list.filter((it) => {
    const card = CARD_BY_ID.get(it?.id);
    if (!card || seen.has(it.id)) return false;
    seen.add(it.id);
    return true;
  }).map((it) => ({
    id: it.id,
    size: CARD_BY_ID.get(it.id).sizes.includes(it.size) ? it.size : CARD_BY_ID.get(it.id).sizes[0],
    ...(it.opts && typeof it.opts === "object" ? { opts: it.opts } : {}),
  }));
  return { more: saved.more === true, top: clean(saved.top), extra: clean(saved.extra) };
}

export function Card({ item, data, setOpts, size = item.size, children, className = "", onOpen, ...rest }) {
  const card = CARD_BY_ID.get(item.id);
  const title = data.period && card.monthTitle ? card.monthTitle : card.title;
  const Body = card.Body;
  return (
    <section
      className={`stat board-card size-${size}${size !== "S" ? " stat-hero" : ""}${onOpen && !card.chart ? " is-clickable" : ""} ${className}`}
      aria-label={title}
      onClick={onOpen && !card.chart ? onOpen : undefined}
      {...rest}
    >
      <div className="board-card-head">
        <span className="stat-label">{title}</span>
        {onOpen && (
          <button type="button" className="icon-btn no-print" onClick={(e) => { e.stopPropagation(); onOpen(); }} aria-label={`Open ${title} in detail`} title="Open in detail">⤢</button>
        )}
      </div>
      {children}
      <Body {...data} size={size} opts={item.opts || {}} setOpts={setOpts} />
    </section>
  );
}

export default function CardBoard({ layout, onChange, data }) {
  const [editing, setEditing] = useState(false);
  const [openCard, setOpenCard] = useState(null);
  const [dragging, setDragging] = useState(null);
  const [over, setOver] = useState(null); // { id | null, zone, after }

  const change = (fn) => {
    const next = { ...layout, top: [...layout.top], extra: [...layout.extra] };
    fn(next);
    onChange(next);
  };
  const zoneOf = (id) => (layout.top.some((x) => x.id === id) ? "top" : "extra");
  const update = (id, patch) => change((next) => {
    const zone = zoneOf(id);
    next[zone] = next[zone].map((x) => (x.id === id ? { ...x, ...patch } : x));
  });
  const setOptsFor = (item) => (patch) => update(item.id, { opts: { ...item.opts, ...patch } });
  const step = (id, delta) => change((next) => {
    const list = next[zoneOf(id)];
    const i = list.findIndex((x) => x.id === id);
    if (list[i + delta]) [list[i], list[i + delta]] = [list[i + delta], list[i]];
  });
  const moveTo = (id, zone, targetId, after) => change((next) => {
    if (id === targetId) return;
    const from = zoneOf(id);
    const [item] = next[from].splice(next[from].findIndex((x) => x.id === id), 1);
    const at = targetId ? next[zone].findIndex((x) => x.id === targetId) + (after ? 1 : 0) : next[zone].length;
    next[zone].splice(at, 0, item);
  });
  const remove = (id) => change((next) => { const z = zoneOf(id); next[z] = next[z].filter((x) => x.id !== id); });
  const add = (id) => change((next) => { next.extra.push({ id, size: CARD_BY_ID.get(id).sizes[0] }); });

  const shown = new Set([...layout.top, ...layout.extra].map((x) => x.id));
  const unused = CARDS.filter((c) => !shown.has(c.id));
  const showExtra = editing || layout.more;

  const isAfter = (e) => {
    const box = e.currentTarget.getBoundingClientRect();
    return e.clientX > box.left + box.width / 2;
  };
  // Everything comes from the drop itself, so a quick flick lands too.
  const drop = (e, zoneName, targetId, after) => {
    e.preventDefault();
    e.stopPropagation();
    const id = e.dataTransfer.getData("text/plain");
    if (shown.has(id)) moveTo(id, zoneName, targetId, after);
    setDragging(null);
    setOver(null);
  };

  const zone = (name) => (
    <div
      className={`board${editing ? " is-editing" : ""}`}
      onDragOver={editing ? (e) => { e.preventDefault(); e.dataTransfer.dropEffect = "move"; if (e.target === e.currentTarget) setOver({ id: null, zone: name }); } : undefined}
      onDrop={editing ? (e) => drop(e, name, null, false) : undefined}
    >
      {layout[name].map((item, i) => {
        const card = CARD_BY_ID.get(item.id);
        const biggest = card.sizes[card.sizes.length - 1];
        const mark = over?.id === item.id && dragging !== item.id ? (over.after ? " drop-after" : " drop-before") : "";
        return (
          <Card
            key={item.id} item={item} data={data} setOpts={setOptsFor(item)}
            className={`${editing ? "is-editable" : ""}${dragging === item.id ? " is-dragging" : ""}${mark}`}
            onOpen={!editing && item.size !== biggest ? () => setOpenCard(item.id) : undefined}
            {...(editing ? {
              draggable: true,
              onDragStart: (e) => { e.dataTransfer.effectAllowed = "move"; e.dataTransfer.setData("text/plain", item.id); setTimeout(() => setDragging(item.id), 0); }, // after the browser has picked the card up
              onDragEnd: () => { setDragging(null); setOver(null); },
              onDragOver: (e) => {
                e.preventDefault();
                const after = isAfter(e);
                if (over?.id !== item.id || over.after !== after) setOver({ id: item.id, zone: name, after });
              },
              onDrop: (e) => drop(e, name, item.id, isAfter(e)),
            } : {})}
          >
            {editing && (
              <div className="card-edit">
                <span className="choice" role="group" aria-label={`Size of ${card.title}`}>
                  {card.sizes.map((s) => (
                    <button key={s} type="button" aria-pressed={item.size === s} title={SIZE_NAMES[s]} aria-label={SIZE_NAMES[s]} onClick={() => update(item.id, { size: s })}>{s}</button>
                  ))}
                </span>
                <button type="button" className="icon-btn" onClick={() => step(item.id, -1)} disabled={i === 0} aria-label={`Move ${card.title} earlier`} title="Move earlier">←</button>
                <button type="button" className="icon-btn" onClick={() => step(item.id, 1)} disabled={i === layout[name].length - 1} aria-label={`Move ${card.title} later`} title="Move later">→</button>
                <button
                  type="button" className="icon-btn" onClick={() => moveTo(item.id, name === "top" ? "extra" : "top", null)}
                  aria-label={name === "top" ? `Move ${card.title} to More insights` : `Move ${card.title} to the top`}
                  title={name === "top" ? "Move to More insights" : "Move to the top"}
                >{name === "top" ? "↓" : "↑"}</button>
                <button type="button" className="icon-btn" onClick={() => remove(item.id)} aria-label={`Remove ${card.title}`} title="Remove">✕</button>
              </div>
            )}
          </Card>
        );
      })}
      {editing && layout[name].length === 0 && <p className="board-empty">Drag a card here.</p>}
    </div>
  );

  const opened = openCard && [...layout.top, ...layout.extra].find((x) => x.id === openCard);
  return (
    <div className="board-wrap">
      {editing && (
        <div className="board-edit-bar">
          <span>Drag cards to rearrange them, or use the arrows. Changes save as you go, for you only.</span>
          <button type="button" className="btn btn-ghost btn-sm" onClick={() => onChange(defaultLayout())}>Reset to default</button>
          <button type="button" className="btn btn-accent btn-sm" onClick={() => setEditing(false)}>Done</button>
        </div>
      )}
      {zone("top")}
      {editing && <div className="board-divider">More insights: folded away until opened</div>}
      {showExtra && zone("extra")}
      {editing && unused.length > 0 && (
        <div className="board-unused">
          <span className="stat-caption">Add a card:</span>
          {unused.map((c) => <button key={c.id} type="button" className="btn btn-ghost btn-sm" onClick={() => add(c.id)}>+ {c.title}</button>)}
        </div>
      )}
      {!editing && (
        <div className="board-foot">
          {layout.extra.length > 0 && (
            <button type="button" className="btn btn-ghost btn-sm" aria-expanded={layout.more} onClick={() => change((next) => { next.more = !layout.more; })}>
              {layout.more ? "Fewer insights ▴" : "More insights ▾"}
            </button>
          )}
          <button type="button" className="link-btn" onClick={() => setEditing(true)}>Customize cards</button>
        </div>
      )}
      {opened && <CardDialog item={opened} data={data} setOpts={setOptsFor(opened)} onClose={() => setOpenCard(null)} />}
    </div>
  );
}

// A card at its largest size, over the page, without changing the layout.
function CardDialog({ item, data, setOpts, onClose }) {
  const ref = useRef(null);
  const card = CARD_BY_ID.get(item.id);
  useEffect(() => {
    const before = document.activeElement;
    ref.current?.focus();
    const onKey = (e) => e.key === "Escape" && onClose();
    document.addEventListener("keydown", onKey);
    return () => { document.removeEventListener("keydown", onKey); before?.focus?.(); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  return (
    <div className="modal-backdrop" onClick={(e) => e.target === e.currentTarget && onClose()}>
      <div className="modal card-modal" role="dialog" aria-modal="true" aria-label={card.title} tabIndex={-1} ref={ref}>
        <button type="button" className="icon-btn card-modal-close" onClick={onClose} aria-label="Close">✕</button>
        <Card item={item} data={data} setOpts={setOpts} size={card.sizes[card.sizes.length - 1]} />
      </div>
    </div>
  );
}
