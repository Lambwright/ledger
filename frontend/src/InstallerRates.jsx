import { useState } from 'react';
import { listProjectPeople } from './api';

// Installer-specific rates (Ben, 2026-12-04) — Project Settings.
// A person here is matched to T&M ticket lines by their Procore Directory id
// (a ticket's party.id IS the project Directory person id). Their own rate
// beats the project/company rate AND a one-off override in Configure.
// Per diem stays project-level only.
//
// `value` is the saved list [{partyId, name, regular, overtime, double_time}].
// Workers on this project's tickets are listed too, blank until given a rate;
// the server drops anyone left with no rates on save.

const TYPES = [['regular', 'Regular'], ['overtime', 'Overtime'], ['double_time', 'Double Time']];

function ticketWorkers(tickets) {
  const byId = new Map();
  for (const t of tickets || []) {
    for (const l of [...(t.unbilledLines || []), ...(t.billedLines || []), ...(t.writtenOffLines || []), ...(t.budgetedLines || [])]) {
      if (l.partyId && !byId.has(l.partyId)) byId.set(l.partyId, l.workerName || '');
    }
  }
  return byId;
}

export default function InstallerRates({ value, onChange, tickets, projectId, fallbackRates }) {
  const [people, setPeople] = useState(null);
  const [loadingPeople, setLoadingPeople] = useState(false);
  const [peopleError, setPeopleError] = useState(null);
  const [adding, setAdding] = useState(false);
  const [query, setQuery] = useState('');

  const saved = value || [];
  const savedIds = new Set(saved.map(p => p.partyId));
  const onTickets = ticketWorkers(tickets);
  const rows = [
    ...saved,
    ...[...onTickets.entries()]
      .filter(([id]) => !savedIds.has(id))
      .map(([partyId, name]) => ({ partyId, name, regular: '', overtime: '', double_time: '' }))
  ].sort((a, b) => (a.name || '').localeCompare(b.name || ''));

  function setRate(row, tt, v) {
    const next = savedIds.has(row.partyId)
      ? saved.map(p => (p.partyId === row.partyId ? { ...p, [tt]: v } : p))
      : [...saved, { ...row, [tt]: v }];
    onChange(next);
  }

  function remove(row) {
    onChange(saved.filter(p => p.partyId !== row.partyId));
  }

  async function startAdding() {
    setAdding(true);
    if (people || loadingPeople) return;
    setLoadingPeople(true);
    setPeopleError(null);
    try {
      const res = await listProjectPeople({ projectId });
      setPeople(res.people || []);
    } catch (e) {
      setPeopleError(e.message);
    } finally {
      setLoadingPeople(false);
    }
  }

  function add(person) {
    if (!savedIds.has(person.partyId)) {
      onChange([...saved, { partyId: person.partyId, name: person.name, regular: '', overtime: '', double_time: '' }]);
    }
    setQuery('');
    setAdding(false);
  }

  const shownIds = new Set(rows.map(r => r.partyId));
  const q = query.trim().toLowerCase();
  const matches = (people || [])
    .filter(p => !shownIds.has(p.partyId) && (!q || p.name.toLowerCase().includes(q)))
    .slice(0, 8);

  const placeholder = tt => {
    const v = fallbackRates?.[tt];
    return v != null && v !== '' ? Number(v).toFixed(2) : 'project';
  };

  // A collapsed card by default (Ben, 2026-12-04) — the list gets long.
  const setCount = saved.filter(p => TYPES.some(([tt]) => p[tt] !== '' && p[tt] != null)).length;

  return (
    <details className="settings-card">
      <summary>
        <span className="settings-section-header">Installer rates ($/hr)</span>
        <span className="rate-override-default">
          {setCount === 0 ? ' · none set' : ` · ${setCount} ${setCount === 1 ? 'person' : 'people'} set`}
        </span>
      </summary>
    <div className="installer-rates">
      <div className="settings-hint">
        A person's own rate beats the project rate and any one-off override on an invoice. Blank = project rate.
      </div>
      {rows.length === 0 && <div className="settings-hint">No one on this project's T&amp;M tickets yet.</div>}
      {rows.map(row => {
        const hasAny = TYPES.some(([tt]) => row[tt] !== '' && row[tt] != null);
        const removable = hasAny || (savedIds.has(row.partyId) && !onTickets.has(row.partyId));
        return (
          <div key={row.partyId} className="installer-row">
            <div className="installer-name">
              <span>{row.name || `Person ${row.partyId}`}</span>
              {!onTickets.has(row.partyId) && <span className="rate-override-default"> · not on a ticket yet</span>}
              {removable && (
                <button type="button" className="link-btn installer-remove" onClick={() => remove(row)}>
                  {onTickets.has(row.partyId) ? 'clear' : 'remove'}
                </button>
              )}
            </div>
            <div className="rate-overrides-row">
              {TYPES.map(([tt, label]) => (
                <label key={tt} className="rate-override-field">
                  <span>{label}</span>
                  <input
                    type="number" min="0" step="0.01"
                    placeholder={placeholder(tt)}
                    value={row[tt] ?? ''}
                    onChange={e => setRate(row, tt, e.target.value)}
                  />
                </label>
              ))}
            </div>
          </div>
        );
      })}

      {!adding ? (
        <button type="button" className="nav-btn installer-add" onClick={startAdding}>+ Add someone from the Directory</button>
      ) : (
        <div className="installer-search">
          <input
            type="search"
            autoFocus
            placeholder={loadingPeople ? 'Loading the Directory…' : 'Search by name'}
            value={query}
            onChange={e => setQuery(e.target.value)}
            disabled={loadingPeople}
          />
          {peopleError && <div className="settings-hint warn-text">{peopleError}</div>}
          {people && (
            <div className="installer-matches">
              {matches.length === 0 && <div className="settings-hint">No match in this project's Directory.</div>}
              {matches.map(p => (
                <button type="button" key={p.partyId} className="installer-match" onClick={() => add(p)}>
                  {p.name}{p.isEmployee ? '' : <span className="rate-override-default"> · not an employee</span>}
                </button>
              ))}
            </div>
          )}
          <button type="button" className="link-btn" onClick={() => { setAdding(false); setQuery(''); }}>cancel</button>
        </div>
      )}
    </div>
    </details>
  );
}
