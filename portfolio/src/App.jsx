import Loading, { BusyLabel } from "./components/Loading.jsx";
import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { authErrorMessage, getStoredToken, verify, hasLedgerAccess, logout as doLogout } from "./auth.js";
import { api } from "./api.js";
import Header from "./components/Header.jsx";
import LoginScreen from "./components/LoginScreen.jsx";
import { applyAccentPreset } from "./accentPresets.js";
import SourceRecords from "./components/SourceRecords.jsx";
import MultiSelect from "./components/MultiSelect.jsx";
import ColumnPicker from "./components/ColumnPicker.jsx";
import ViewBar from "./components/ViewBar.jsx";
import { BulkDetail, BulkDialog, reopenMessage } from "./components/BulkReconcile.jsx";
import ReconcileDigest from "./components/ReconcileDigest.jsx";
import { ActiveDetail, isActiveValue } from "./components/IsActive.jsx";
import { downloadXlsx } from "./exportXlsx.js";
import CardBoard, { cleanLayout, defaultLayout } from "./components/CardBoard.jsx";
import ExportMenu from "./components/ExportMenu.jsx";
import { Field, FilterToggle } from "./components/Filters.jsx";
import { NotesButton, NotesDialog } from "./components/ProjectNotes.jsx";
import PrintReport from "./components/PrintReport.jsx";
import { buildHistory } from "./history.js";
import { LEDGER_VIEWS } from "./ledgerViews.js";
import {
  CATALOG_BY_KEY, COLUMN_CATALOG, COLUMN_TIPS, PERIOD_MONTHS, ago, defaultColumnSetup, exportColumns,
  flagNoBudget, isReportable, money, n, resolveColumns, totalsOf, uniqueValues,
} from "./columns.jsx";

const PROCORE_ORIGIN = "https://us02.procore.com";
// The full LEDGER app (same one as the Procore sidebar), opened standalone on a project.
const LEDGER_APP = "https://ledger-sidebar.pages.dev";

const DEFAULT_SORT = { key: "invoicing_remaining", dir: "desc" };
const DEFAULT_ACTIVE = ["Yes"];
const ACTIVE_OPTIONS = ["Yes", "No"];

export default function App() {
  const [authState, setAuthState] = useState("checking"); // checking | out | noaccess | in
  const [loginNotice, setLoginNotice] = useState(null);
  const [user, setUser] = useState(null);

  const [projects, setProjects] = useState([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(null);

  const [search, setSearch] = useState("");
  const [stageFilter, setStageFilter] = useState(() => new Set()); // empty = all stages
  const [fiscalFilter, setFiscalFilter] = useState(() => new Set()); // empty = all fiscal years
  const [typeFilter, setTypeFilter] = useState(() => new Set()); // empty = all project types
  // Procore's "Is Active" (2026-12-10). Opens on Yes; empty = both.
  const [activeFilter, setActiveFilter] = useState(() => new Set(DEFAULT_ACTIVE));
  const [fixedFilter, setFixedFilter] = useState(""); // "" | "yes" | "no"
  const [region, setRegion] = useState("");
  const [dept, setDept] = useState("");
  const [showAll, setShowAll] = useState(false);
  const [invoiceFilter, setInvoiceFilter] = useState(""); // "" | "open" | "done"
  const [sort, setSort] = useState(DEFAULT_SORT);
  // Period: "" = all time; "YYYY-MM" = that month's hours and invoicing.
  const [period, setPeriod] = useState("");
  // Seasonal decorations once the signed-in page (and its header) is up.
  useEffect(() => {
    if (authState !== "in") return;
    try { window.EinbauFestive?.init?.({ app: "LEDGER" }); } catch { /* decorations are optional */ }
  }, [authState]);
  const [periodFigures, setPeriodFigures] = useState(null);
  useEffect(() => {
    if (!period) { setPeriodFigures(null); return; }
    let stale = false;
    setPeriodFigures(null);
    api.monthFigures(period)
      .then((res) => { if (!stale) setPeriodFigures(res); })
      .catch((e) => { if (!stale) setError(`Couldn't load ${period}: ${e.message}`); });
    return () => { stale = true; };
  }, [period]);

  // Keep --header-h = the sticky page header's height (see .portfolio-scroll).
  useEffect(() => {
    const header = document.querySelector(".header");
    if (!header) return undefined;
    const set = () => document.documentElement.style.setProperty("--header-h", `${header.offsetHeight}px`);
    set();
    const observer = new ResizeObserver(set);
    observer.observe(header);
    return () => observer.disconnect();
  }, [authState]); // the header only exists once signed in

  // The cards and graphs above the list: this person's own arrangement, and the
  // month-by-month history the graphs draw.
  const [cardLayout, setCardLayout] = useState(defaultLayout);
  const cardSave = useRef(null);
  const [historyRows, setHistoryRows] = useState(null); // null | rows | { error }
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [printing, setPrinting] = useState(null); // null | "landscape" | "portrait"

  const [noteCounts, setNoteCounts] = useState({}); // project_id → how many notes
  const [canAddNotes, setCanAddNotes] = useState(false);
  const [notesFor, setNotesFor] = useState(null); // the project whose notes are open

  const [openId, setOpenId] = useState(null);
  const [refreshingId, setRefreshingId] = useState(null);
  const [countingIds, setCountingIds] = useState(() => new Set());

  // Bulk reconciliation (LEDGER admins only — the worker checks it too).
  const [isAdmin, setIsAdmin] = useState(false);
  const [isLedgerAdmin, setIsLedgerAdmin] = useState(false);
  const [canSourceRecords, setCanSourceRecords] = useState(false); // every LEDGER level (read-only)
  const [canPublishViews, setCanPublishViews] = useState(false); // admin or the publish_views tool
  // This person's column setup ({order, hidden}); null = the default.
  const [columnSetup, setColumnSetup] = useState(null);
  // Saved views (ViewBar). "My default" keeps the auto-saved column setup and
  // the department default; a picked view brings its own columns, filters, sort.
  const [personalViews, setPersonalViews] = useState([]);
  const [sharedViews, setSharedViews] = useState([]);
  const [activeView, setActiveView] = useState(""); // "" | "p:<id>" | "s:<id>" | "b:<key>" (LEDGER's own)
  const [viewBusy, setViewBusy] = useState(false);
  const defaultColumns = useRef(null); // the "My default" column setup
  const viewRestored = useRef(false);
  const [selected, setSelected] = useState(() => new Set());
  const [bulkOpen, setBulkOpen] = useState(false);
  const [notice, setNotice] = useState(null);
  const [reopeningId, setReopeningId] = useState(null);
  const [activeBusyId, setActiveBusyId] = useState(null); // Is Active cancel / set-active in progress

  function signIn(u) {
    setUser(u);
    // Personal LEDGER colour from HELM (My Account → Appearance), if set.
    applyAccentPreset(u?.themeAccent?.LEDGER || null);
    setAuthState(hasLedgerAccess(u) ? "in" : "noaccess");
  }

  const handleLogout = useCallback(() => {
    doLogout();
    // The next person to sign in gets their own department default.
    deptDefaulted.current = false;
    viewRestored.current = false;
    setActiveView("");
    setDept("");
    applyAccentPreset(null);
    setUser(null);
    setCardLayout(defaultLayout());
    setHistoryRows(null);
    setNotesFor(null);
    setNoteCounts({});
    setProjects([]);
    setAuthState("out");
  }, []);

  useEffect(() => {
    const token = getStoredToken();
    if (!token) {
      setAuthState("out");
      return;
    }
    verify(token).then((data) => {
      if (data.valid) return signIn(data.user);
      if (data.error === "blocked") setLoginNotice(authErrorMessage("blocked"));
      setAuthState("out");
    });
  }, []);

  const load = useCallback(() => {
    setLoading(true);
    setError(null);
    api
      .list()
      .then((data) => {
        setProjects(data.projects || []);
        setNoteCounts(data.noteCounts || {});
        setCanAddNotes(data.canAddNotes === true);
        // Bulk reconcile is a HELM tool permission (admins always have it).
        setIsAdmin(data.canBulkReconcile === true || (data.canBulkReconcile === undefined && data.isLedgerAdmin === true));
        setCanPublishViews(data.canPublishViews === true || (data.canPublishViews === undefined && data.isLedgerAdmin === true));
        setCanSourceRecords(data.canSourceRecords === true);
        setIsLedgerAdmin(data.isLedgerAdmin === true);
        defaultColumns.current = data.prefs?.portfolio_columns || null;
        setPersonalViews(Array.isArray(data.prefs?.portfolio_views) ? data.prefs.portfolio_views : []);
        setSharedViews(Array.isArray(data.sharedViews) ? data.sharedViews : []);
        if (!viewRestored.current) {
          viewRestored.current = true;
          setCardLayout(cleanLayout(data.prefs?.portfolio_cards));
          const last = typeof data.prefs?.portfolio_active_view === "string" ? data.prefs.portfolio_active_view : "";
          const found = last.startsWith("s:")
            ? (data.sharedViews || []).find((v) => `s:${v.id}` === last)
            : last.startsWith("p:")
            ? (data.prefs?.portfolio_views || []).find((v) => `p:${v.id}` === last)
            : last.startsWith("b:")
            ? LEDGER_VIEWS.find((v) => `b:${v.key}` === last)
            : null;
          if (found) {
            setActiveView(last);
            applyViewConfig(found.config);
          } else {
            setColumnSetup(defaultColumns.current);
          }
        }
      })
      .catch((e) => (e.unauthorized ? handleLogout() : setError(e.message)))
      .finally(() => setLoading(false));
    // The graphs fill in on their own; the page doesn't wait for them.
    api.history()
      .then((res) => setHistoryRows(res.rows || []))
      .catch((e) => !e.unauthorized && setHistoryRows((prev) => (Array.isArray(prev) ? prev : { error: e.message })));
  }, [handleLogout]);

  useEffect(() => {
    if (authState === "in") load();
  }, [authState, load]);

  const mergeProject = (project) =>
    project && setProjects((prev) => prev.map((p) => (p.project_id === project.project_id ? { ...p, ...project } : p)));

  // Money figures first (seconds), then the record recount (can take minutes
  // on a project with many billed commitments) — the row is usable meanwhile.
  async function refreshProject(id) {
    setRefreshingId(id);
    setError(null);
    try {
      mergeProject((await api.refreshProject(id)).project);
    } catch (e) {
      if (e.unauthorized) handleLogout();
      else setError(e.message);
      return;
    } finally {
      setRefreshingId(null);
    }
    setCountingIds((prev) => new Set(prev).add(id));
    try {
      mergeProject((await api.refreshCounts(id)).project);
    } catch (e) {
      if (e.unauthorized) handleLogout();
      else setError(e.message);
    } finally {
      setCountingIds((prev) => {
        const next = new Set(prev);
        next.delete(id);
        return next;
      });
    }
  }

  const stages = useMemo(() => uniqueValues(projects, "stage"), [projects]);
  const projectTypes = useMemo(() => {
    const shown = projects.filter((p) => showAll || isReportable(p));
    const values = uniqueValues(shown, "project_type");
    return shown.some((p) => !p.project_type) ? [...values, "(none)"] : values;
  }, [projects, showAll]);
  // Fiscal year options: the values on the projects shown, never a typed list.
  const fiscalYears = useMemo(() => {
    const shown = projects.filter((p) => showAll || isReportable(p));
    const values = uniqueValues(shown, "fiscal_year");
    return shown.some((p) => !p.fiscal_year) ? [...values, "(none)"] : values;
  }, [projects, showAll]);
  const regions = useMemo(() => uniqueValues(projects, "region"), [projects]);
  // Department options come from the projects actually shown (Ben, 2026-10-06):
  // never a hand-typed list, never a department that would filter to nothing.
  const depts = useMemo(
    () => uniqueValues(projects.filter((p) => showAll || isReportable(p)), "departments"),
    [projects, showAll]
  );
  // The signed-in person's Procore department (Einbau ID user.fields.department,
  // set in HELM). The page opens filtered to it — a default, not a restriction.
  const myDept = user?.fields?.department && !user.fields.department.missing ? user.fields.department.name : null;
  const myDeptOption = myDept ? depts.find((d) => d.trim().toLowerCase() === myDept.trim().toLowerCase()) || null : null;
  // Super Admins open on the whole company (Ben, 2026-11-05).
  const defaultDept = user?.jobRole === "superadmin" ? null : myDeptOption;
  const deptDefaulted = useRef(false);
  useEffect(() => {
    if (deptDefaulted.current || projects.length === 0) return;
    deptDefaulted.current = true;
    if (defaultDept) setDept(defaultDept);
  }, [projects, defaultDept]);
  // A picked department that no longer has shown projects is cleared.
  useEffect(() => {
    if (dept && !depts.includes(dept)) setDept("");
  }, [dept, depts]);

  // Every filter except "Show hidden", so the hidden count is only the
  // projects the checkbox would actually add (Ben, 2026-10-28: "Show 23
  // hidden" counted the whole company while the list showed one department).
  const matching = useMemo(() => {
    const q = search.trim().toLowerCase();
    const rows = period && periodFigures
      ? projects.map((p) => ({ ...p, _period: periodFigures.projects[p.project_id] || {} }))
      : projects;
    return rows
      // A picked month lists only projects with crew hours or invoicing in it.
      .filter((p) => !p._period || (p._period.hours || 0) > 0 || (p._period.invoiced || 0) !== 0)
      .filter((p) => {
        if (!invoiceFilter) return true;
        const done = n(p.pct_invoiced) != null && n(p.pct_invoiced) >= 100;
        return invoiceFilter === "done" ? done : !done;
      })
      .filter((p) => stageFilter.size === 0 || stageFilter.has(p.stage))
      .filter((p) => fiscalFilter.size === 0 || fiscalFilter.has(p.fiscal_year || "(none)"))
      .filter((p) => typeFilter.size === 0 || typeFilter.has(p.project_type || "(none)"))
      .filter((p) => activeFilter.size === 0 || activeFilter.has(isActiveValue(p)))
      .filter((p) => !fixedFilter || (fixedFilter === "yes") === !!p.fixed_cost)
      .filter((p) => !region || p.region === region)
      .filter((p) => !dept || String(p.departments || "").split(", ").includes(dept))
      .filter((p) => !q || `${p.name} ${p.project_number || ""}`.toLowerCase().includes(q));
  }, [projects, search, stageFilter, fiscalFilter, typeFilter, activeFilter, fixedFilter, region, dept, invoiceFilter, period, periodFigures]);

  const visible = useMemo(() => {
    const col = CATALOG_BY_KEY.get(sort.key);
    const valueOf = col?.sort || ((p) => n(p[sort.key]));
    return matching
      .filter((p) => showAll || isReportable(p))
      .sort((a, b) => {
        const va = valueOf(a);
        const vb = valueOf(b);
        if (va == null && vb == null) return 0;
        if (va == null) return 1; // blanks always last
        if (vb == null) return -1;
        const cmp = va < vb ? -1 : va > vb ? 1 : 0;
        return sort.dir === "asc" ? cmp : -cmp;
      });
  }, [matching, showAll, sort]);

  // Cards and graphs always match the projects currently shown (Ben, 2026-09-29).
  const totals = useMemo(() => totalsOf(visible), [visible]);
  const hist = useMemo(() => {
    if (!historyRows) return null;
    return Array.isArray(historyRows) ? buildHistory(historyRows, visible) : historyRows;
  }, [historyRows, visible]);
  const cardData = { totals, projects: visible, hist, period };

  function changeCards(next) {
    setCardLayout(next);
    clearTimeout(cardSave.current);
    cardSave.current = setTimeout(() => {
      api.savePrefs("portfolio_cards", next).catch((e) => setError(`Couldn't save your cards: ${e.message}`));
    }, 600);
  }

  const hiddenCount = matching.filter((p) => !isReportable(p)).length;
  const notLoaded = projects.filter((p) => !p.refreshed_at).length;

  // Opening a project refreshes it from Procore (Ben's ask 2026-09-25) —
  // skipped if it was refreshed in the last 2 minutes, to spare the rate limit.
  function toggleOpen(p) {
    if (openId === p.project_id) {
      setOpenId(null);
      return;
    }
    setOpenId(p.project_id);
    if (p.active === false) return; // an inactive project keeps its last snapshot
    const fresh = p.refreshed_at && p.counts_at && Date.now() - new Date(p.refreshed_at).getTime() < 2 * 60 * 1000;
    if (!fresh && refreshingId !== p.project_id && !countingIds.has(p.project_id)) refreshProject(p.project_id);
  }

  // Inactive projects can't be reconciled or queued — set them active first.
  // An already-reconciled project can be picked (to set it inactive); a
  // second reconciliation of it is skipped by the worker and reported.
  const canSelect = (p) => p.active !== false && !["queued", "running"].includes(p.bulk_status);
  const selectable = visible.filter(canSelect);
  const selectedProjects = projects.filter((p) => selected.has(p.project_id));
  const allSelected = selectable.length > 0 && selectable.every((p) => selected.has(p.project_id));
  const visibleColumns = resolveColumns(columnSetup);
  const colCount = visibleColumns.length + 1 + (isAdmin ? 1 : 0); // + notes, + checkboxes

  // Saved straight away; a failed save keeps the change on screen and says so.
  // On "My default" a column change saves straight away; inside a view it
  // stays on screen until the view is saved.
  function changeColumns(next) {
    setColumnSetup(next);
    if (activeView) return;
    defaultColumns.current = next;
    api.savePrefs("portfolio_columns", next).catch((e) => setError(`Couldn't save your columns: ${e.message}`));
  }

  // ---- Saved views ----
  const currentConfig = {
    columns: columnSetup || defaultColumnSetup(),
    filters: {
      stages: [...stageFilter].sort(), fiscal: [...fiscalFilter].sort(), types: [...typeFilter].sort(),
      active: [...activeFilter].sort(),
      fixed: fixedFilter, region, dept, invoice: invoiceFilter, showAll,
    },
    sort,
  };
  // A view is the list's columns and sort (Ben, 2026-12-22): picking one never
  // touches the filters, so the cards above don't change. Filters saved with a
  // view stay in it and are offered separately ("Use its filters").
  const normalizedView = (cfg) => JSON.stringify({ columns: cfg?.columns || defaultColumnSetup(), sort: cfg?.sort || DEFAULT_SORT });
  const normalizedFilters = (f = {}) => JSON.stringify({
    stages: [...(f.stages || [])].sort(), fiscal: [...(f.fiscal || [])].sort(), types: [...(f.types || [])].sort(),
    // Views saved before Is Active existed open on Yes, as before.
    active: [...(f.active || DEFAULT_ACTIVE)].sort(),
    fixed: f.fixed || "", region: f.region || "", dept: f.dept || "", invoice: f.invoice || "", showAll: !!f.showAll,
  });
  function applyViewConfig(cfg) {
    setColumnSetup(cfg?.columns || null);
    setSort(cfg?.sort || DEFAULT_SORT);
  }
  function applyFilters(f = {}) {
    setStageFilter(new Set(f.stages || []));
    setFiscalFilter(new Set(f.fiscal || []));
    setTypeFilter(new Set(f.types || []));
    setActiveFilter(new Set(f.active || DEFAULT_ACTIVE));
    setFixedFilter(f.fixed || "");
    setRegion(f.region || "");
    setDept(f.dept || "");
    setInvoiceFilter(f.invoice || "");
    setShowAll(!!f.showAll);
  }
  function clearFilters() {
    applyFilters({ dept: defaultDept || "" });
    setSearch("");
    setPeriod("");
  }
  const activeViewObj = activeView.startsWith("s:")
    ? sharedViews.find((v) => `s:${v.id}` === activeView)
    : activeView.startsWith("p:")
    ? personalViews.find((v) => `p:${v.id}` === activeView)
    : activeView.startsWith("b:")
    ? LEDGER_VIEWS.find((v) => `b:${v.key}` === activeView)
    : null;
  const viewDirty = !!activeViewObj && normalizedView(activeViewObj.config) !== normalizedView(currentConfig);
  const viewFilters = activeViewObj?.config?.filters;
  const viewFiltersDiffer = !!viewFilters && normalizedFilters(viewFilters) !== normalizedFilters(currentConfig.filters);

  // The filters in force, in words: the closed filter bar and the PDF.
  const inWords = (set) => [...set].join(", ");
  const applied = [
    search.trim() && ["Search", `“${search.trim()}”`],
    period && ["Period", PERIOD_MONTHS.find((m) => m.key === period)?.label],
    stageFilter.size && ["Stage", inWords(stageFilter)],
    fiscalFilter.size && ["Fiscal year", inWords(fiscalFilter)],
    typeFilter.size && ["Project type", inWords(typeFilter)],
    activeFilter.size === 1 && ["Is Active", inWords(activeFilter)],
    fixedFilter && ["Fixed cost", fixedFilter === "yes" ? "Yes" : "No"],
    region && ["Region", region],
    dept && ["Department", dept],
    invoiceFilter && ["Invoicing", invoiceFilter === "open" ? "Not fully invoiced" : "Fully invoiced"],
    showAll && ["Hidden projects", "Included"],
  ].filter(Boolean);

  const viewTitle = `${activeViewObj ? activeViewObj.name : "My default"}${viewDirty ? " (changed)" : ""}`;

  // Export to Excel: exactly the rows and columns on screen (filters, sort,
  // period, column choice), plus an "About" sheet recording what was applied.
  function exportExcel() {
    const cols = exportColumns(visibleColumns);
    const viewName = activeViewObj ? activeViewObj.name : "My view";
    const list = (set) => (set.size ? [...set].join(", ") : "All");
    const today = new Date().toLocaleDateString("en-CA");
    const about = [
      ["Exported", new Date().toLocaleString("en-CA", { dateStyle: "medium", timeStyle: "short" })],
      ["Exported by", user?.displayName || user?.username || ""],
      ["View", viewDirty ? `${viewName} (with unsaved changes)` : viewName],
      ["Projects", visible.length],
      ["Period", period ? `${PERIOD_MONTHS.find((m) => m.key === period)?.label}: Hours and Invoiced are that month only; everything else is to date` : "All time"],
      ["Search", search.trim() || "None"],
      ["Stage", list(stageFilter)],
      ["Fiscal year", list(fiscalFilter)],
      ["Project type", list(typeFilter)],
      ["Is Active", activeFilter.size === 1 ? [...activeFilter][0] : "All"],
      ["Fixed cost", fixedFilter === "yes" ? "Fixed cost only" : fixedFilter === "no" ? "Not fixed cost" : "All"],
      ["Region", region || "All"],
      ["Department", dept || "All"],
      ["Invoicing", invoiceFilter === "open" ? "Not fully invoiced" : invoiceFilter === "done" ? "Fully invoiced" : "All"],
      ["Hidden projects", showAll ? "Included" : "Not included"],
      ["Note", "Figures are as of each project's Updated time. Contract, invoicing and cost come from Procore's records; budget and commitments from the project's budget."],
    ];
    downloadXlsx(`LEDGER - ${viewName.replace(/[\\/:*?"<>|]/g, "-")} - ${today}.xlsx`, [
      { name: "Projects", columns: cols.map(({ label, fmt }) => ({ label, fmt })), rows: visible.map((p) => cols.map((c) => c.value(p))) },
      { name: "About", columns: [{ label: "Setting" }, { label: "Value" }], rows: about, widths: [18, 100], filter: false },
    ]);
  }

  function rememberActive(value) {
    api.savePrefs("portfolio_active_view", value).catch(() => {});
  }
  function selectView(value) {
    setActiveView(value);
    rememberActive(value);
    if (!value) {
      applyViewConfig({ columns: defaultColumns.current, sort: DEFAULT_SORT }); // your saved columns
      return;
    }
    const v = value.startsWith("b:")
      ? LEDGER_VIEWS.find((x) => `b:${x.key}` === value)
      : value.startsWith("s:")
      ? sharedViews.find((x) => `s:${x.id}` === value)
      : personalViews.find((x) => `p:${x.id}` === value);
    if (v) applyViewConfig(v.config);
  }
  async function savePersonal(list) {
    setPersonalViews(list);
    await api.savePrefs("portfolio_views", list);
  }
  async function viewAction(fn) {
    setViewBusy(true);
    setError(null);
    try {
      await fn();
    } catch (e) {
      if (e.unauthorized) handleLogout();
      else setError(`Couldn't save the view: ${e.message}`);
    } finally {
      setViewBusy(false);
    }
  }
  function saveView() {
    if (activeView.startsWith("b:")) return; // LEDGER's own views can't be changed
    viewAction(async () => {
      if (activeView.startsWith("s:")) {
        const v = activeViewObj;
        await api.saveSharedView({ id: v.id, name: v.name, config: currentConfig });
        setSharedViews((prev) => prev.map((x) => (x.id === v.id ? { ...x, config: currentConfig, updated_by: user?.username } : x)));
        setNotice(`Saved “${v.name}” for everyone.`);
      } else {
        await savePersonal(personalViews.map((x) => (`p:${x.id}` === activeView ? { ...x, config: currentConfig } : x)));
        setNotice("View saved.");
      }
    });
  }
  function saveAsNew() {
    const name = window.prompt("Name this view (only you will see it):", activeViewObj ? `${activeViewObj.name} (copy)` : "");
    if (!name || !name.trim()) return;
    viewAction(async () => {
      const id = crypto.randomUUID();
      await savePersonal([...personalViews, { id, name: name.trim().slice(0, 60), config: currentConfig }]);
      setActiveView(`p:${id}`);
      rememberActive(`p:${id}`);
      setNotice(`Saved “${name.trim()}” to your views.`);
    });
  }
  function shareAsNew() {
    const name = window.prompt("Name this standard view (everyone will see it):", "");
    if (!name || !name.trim()) return;
    viewAction(async () => {
      const res = await api.saveSharedView({ name: name.trim(), config: currentConfig });
      setSharedViews((prev) => [...prev, { id: res.id, name: res.name, config: currentConfig, updated_by: user?.username }]
        .sort((a, b) => a.name.toLowerCase().localeCompare(b.name.toLowerCase())));
      setActiveView(`s:${res.id}`);
      rememberActive(`s:${res.id}`);
      setNotice(`Published “${res.name}” as a standard view for everyone.`);
    });
  }
  function deleteView() {
    const v = activeViewObj;
    if (!v || activeView.startsWith("b:")) return;
    const shared = activeView.startsWith("s:");
    if (!window.confirm(shared ? `Delete the standard view “${v.name}” for everyone?` : `Delete your view “${v.name}”?`)) return;
    viewAction(async () => {
      if (shared) {
        await api.deleteSharedView(v.id);
        setSharedViews((prev) => prev.filter((x) => x.id !== v.id));
      } else {
        await savePersonal(personalViews.filter((x) => x.id !== v.id));
      }
      selectView("");
    });
  }

  function toggleSelected(id) {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  function toggleSelectAll() {
    setSelected(allSelected ? new Set() : new Set(selectable.map((p) => p.project_id)));
  }

  async function queueBulk({ disposition, notes, invoiceNumber, setInactive }) {
    const ids = selectedProjects.map((p) => p.project_id);
    const res = await api.bulkReconcile({ projectIds: ids, disposition, notes, invoiceNumber });
    const off = setInactive ? await api.setInactive(ids) : null;
    setBulkOpen(false);
    setSelected(new Set());
    setNotice(
      `Queued ${res.queued} project${res.queued === 1 ? "" : "s"} to reconcile` +
      (res.skipped ? ` (${res.skipped} skipped — already reconciled or queued)` : "") +
      (off ? `, and ${off.queued} to set inactive afterwards` : "") +
      ". They're worked through overnight, one at a time."
    );
    load();
  }

  async function queueInactive() {
    const ids = selectedProjects.map((p) => p.project_id);
    const unbilled = selectedProjects.reduce((s, p) => s + (n(p.unbilled_count) || 0), 0);
    const ok = window.confirm(
      `Set Is Active to No in Procore for ${ids.length} project${ids.length === 1 ? "" : "s"}?\n\n` +
      `This runs overnight. LEDGER takes a last snapshot of each project first and keeps it; ` +
      `the project then only shows with Is Active: No.` +
      (unbilled ? `\n\n${unbilled.toLocaleString()} record(s) on them are still Unbilled. To settle those first, use Mark reconciled… instead and tick "Then set Is Active to No".` : "")
    );
    if (!ok) return;
    setError(null);
    try {
      const res = await api.setInactive(ids);
      setSelected(new Set());
      setNotice(`Queued ${res.queued} project${res.queued === 1 ? "" : "s"} to set inactive overnight` + (res.skipped ? ` (${res.skipped} skipped — already inactive or queued)` : "") + ".");
      load();
    } catch (e) {
      if (e.unauthorized) handleLogout();
      else setError(e.message);
    }
  }

  async function changeActive(p, fn, confirmText, done) {
    if (confirmText && !window.confirm(confirmText)) return;
    setActiveBusyId(p.project_id);
    setError(null);
    try {
      await fn(p.project_id);
      setNotice(done);
      load();
    } catch (e) {
      if (e.unauthorized) handleLogout();
      else setError(e.message);
    } finally {
      setActiveBusyId(null);
    }
  }
  const cancelInactive = (p) =>
    changeActive(p, api.cancelSetInactive, null, `${p.name} won't be set inactive.`);
  const reactivate = (p) =>
    changeActive(
      p, api.setActive,
      `Set Is Active to Yes for ${p.name}?\n\nProcore lists it as active again straight away, and LEDGER refreshes it overnight.`,
      `${p.name} is active again in Procore.`
    );

  async function reopen(p) {
    if (!window.confirm(reopenMessage(p))) return;
    setReopeningId(p.project_id);
    setError(null);
    try {
      const res = await api.reopenProject(p.project_id);
      setNotice(res.cancelled ? `Cancelled the queued reconciliation for ${p.name}.` : `Reopened ${p.name} — ${res.reverted} record(s) back to Unbilled.`);
      load();
    } catch (e) {
      if (e.unauthorized) handleLogout();
      else setError(e.message);
    } finally {
      setReopeningId(null);
    }
  }

  function toggleSort(key) {
    setSort((s) => (s.key === key ? { key, dir: s.dir === "asc" ? "desc" : "asc" } : { key, dir: "desc" }));
  }

  if (authState === "checking") {
    return <div className="login-screen"><Loading /></div>;
  }
  if (authState === "out") return <LoginScreen onLoggedIn={signIn} notice={loginNotice} />;
  if (authState === "noaccess") {
    return (
      <>
        <Header user={user} onLogout={handleLogout} />
        <div className="container">
          <div className="card empty-state">
            You don't have access to LEDGER — ask your admin to grant it.
          </div>
        </div>
      </>
    );
  }

  return (
    <>
      <Header user={user} onLogout={handleLogout} />
      <div className="container container-wide">
        <div className="top-bar">
          <FilterToggle open={filtersOpen} onToggle={() => setFiltersOpen((v) => !v)} applied={applied} onClear={clearFilters} />
          <div className="top-actions">
            <ExportMenu disabled={loading || visible.length === 0 || !!printing} onExcel={exportExcel} onPdf={setPrinting} />
            <button className="btn btn-ghost btn-sm" onClick={load} disabled={loading}>{loading ? <BusyLabel fallback="Loading…" /> : "Reload"}</button>
          </div>
        </div>
        {filtersOpen && (
          <div className="card filter-panel" id="filter-panel">
            <input className="filter-search" placeholder="Search project name or number" aria-label="Search project name or number" value={search} onChange={(e) => setSearch(e.target.value)} />
            <div className="filter-grid">
              <Field label="Period" tip="Pick a month to see only its crew hours and invoicing, on projects that had either. Everything else stays to date.">
                <select value={period} onChange={(e) => setPeriod(e.target.value)} aria-label="Period">
                  <option value="">All time</option>
                  {PERIOD_MONTHS.map((m) => <option key={m.key} value={m.key}>{m.label}</option>)}
                </select>
              </Field>
              <Field label="Stage" tip="The project's stage in Procore. Pick as many as you like.">
                <MultiSelect label="Stage" allLabel="All stages" options={stages} selected={stageFilter} onChange={setStageFilter} />
              </Field>
              <Field label="Fiscal year" tip="The project's Fiscal Year field in Procore.">
                <MultiSelect label="Fiscal year" allLabel="All fiscal years" options={fiscalYears} selected={fiscalFilter} onChange={setFiscalFilter} />
              </Field>
              <Field label="Project type" tip="The project's type in Procore, like Service Call or Contract.">
                <MultiSelect label="Project type" allLabel="All project types" options={projectTypes} selected={typeFilter} onChange={setTypeFilter} />
              </Field>
              <Field label="Department" tip="The project's department in Procore. The page opens on your own department, if you have one.">
                <select value={dept} onChange={(e) => setDept(e.target.value)} aria-label="Department">
                  <option value="">All departments</option>
                  {depts.map((s) => <option key={s} value={s}>{s === myDeptOption ? `${s} (yours)` : s}</option>)}
                </select>
              </Field>
              <Field label="Region" tip="The project's region in Procore.">
                <select value={region} onChange={(e) => setRegion(e.target.value)} aria-label="Region">
                  <option value="">All regions</option>
                  {regions.map((s) => <option key={s}>{s}</option>)}
                </select>
              </Field>
              <Field label="Invoicing" tip="Whether the whole contract has been invoiced yet.">
                <select value={invoiceFilter} onChange={(e) => setInvoiceFilter(e.target.value)} aria-label="Invoicing">
                  <option value="">All</option>
                  <option value="open">Not fully invoiced</option>
                  <option value="done">Fully invoiced</option>
                </select>
              </Field>
              <Field label="Is Active" tip="The project's Is Active setting in Procore. Inactive projects keep their last figures.">
                <MultiSelect label="Is Active" allLabel="All" options={ACTIVE_OPTIONS} selected={activeFilter} onChange={setActiveFilter} />
              </Field>
              <Field label="Fixed cost" tip="The Fixed Cost Project checkbox on the project's Admin page in Procore.">
                <select value={fixedFilter} onChange={(e) => setFixedFilter(e.target.value)} aria-label="Fixed cost">
                  <option value="">All</option>
                  <option value="yes">Fixed cost only</option>
                  <option value="no">Not fixed cost</option>
                </select>
              </Field>
              <Field label="Hidden projects" tip="Projects without the Custom Reporting budget view, and projects LEDGER hasn't loaded yet. Left out unless you tick this.">
                <label className="filter-toggle">
                  <input type="checkbox" checked={showAll} onChange={(e) => setShowAll(e.target.checked)} /> Show {hiddenCount} hidden
                </label>
              </Field>
            </div>
          </div>
        )}

        {isLedgerAdmin && <ReconcileDigest onUnauthorized={handleLogout} />}
        <CardBoard layout={cardLayout} onChange={changeCards} data={cardData} />

        <ViewBar
          ledgerViews={LEDGER_VIEWS}
          personalViews={personalViews}
          sharedViews={sharedViews}
          value={activeView}
          onSelect={selectView}
          dirty={viewDirty}
          isAdmin={canPublishViews}
          busy={viewBusy}
          onSave={saveView}
          onSaveAsNew={saveAsNew}
          onShareAsNew={shareAsNew}
          onDelete={deleteView}
          onUseFilters={viewFiltersDiffer ? () => applyFilters(viewFilters) : null}
        >
          <ColumnPicker
            catalog={COLUMN_CATALOG}
            setup={columnSetup || defaultColumnSetup()}
            onChange={changeColumns}
            onReset={() => changeColumns(activeViewObj ? activeViewObj.config.columns : defaultColumnSetup())}
          />
        </ViewBar>

        <div className="freshness">
          {visible.length} project{visible.length === 1 ? "" : "s"} shown.
          {period && ` ${PERIOD_MONTHS.find((m) => m.key === period)?.label}: Hours and Invoiced are that month only; everything else is to date.`}
          {period && !periodFigures && " Loading the month…"}
          {notLoaded > 0 && ` ${notLoaded} project${notLoaded === 1 ? " hasn't" : "s haven't"} been loaded yet.`}{" "}
          <details>
            <summary>About these figures</summary>
            Contract, invoicing and cost come from Procore's records; budget and commitments from the project's budget (Custom
            Reporting View). Budgeted % is the budget's own Budgeted Margin. Everything is as of the "Updated" time; open a project for a
            live refresh. Hover a column heading for what it means.
          </details>
        </div>

        {error && <div className="banner-error">{error}</div>}
        {notice && (
          <div className="banner-ok">
            {notice}
            <button type="button" className="banner-close" onClick={() => setNotice(null)} aria-label="Dismiss">✕</button>
          </div>
        )}

        {isAdmin && selected.size > 0 && (
          <div className="selection-bar">
            <span>
              <strong>{selected.size}</strong> project{selected.size === 1 ? "" : "s"} selected ·{" "}
              {selectedProjects.reduce((s, p) => s + (n(p.unbilled_count) || 0), 0).toLocaleString()} unbilled records
            </span>
            <button className="btn btn-accent btn-sm" onClick={() => setBulkOpen(true)}>Mark reconciled…</button>
            <button className="btn btn-ghost btn-sm" onClick={queueInactive}>Set Is Active to No…</button>
            <button className="btn btn-ghost btn-sm" onClick={() => setSelected(new Set())}>Clear</button>
          </div>
        )}
        {bulkOpen && (
          <BulkDialog projects={selectedProjects} onCancel={() => setBulkOpen(false)} onConfirm={queueBulk} />
        )}

        <div className="table-wrap portfolio-scroll">
          <table className="table portfolio-table">
            <thead>
              <tr>
                {isAdmin && (
                  <th className="cell-select">
                    <input type="checkbox" aria-label="Select all shown projects" checked={allSelected} onChange={toggleSelectAll} />
                  </th>
                )}
                {visibleColumns.map((c) => (
                  <th key={c.key} className={c.key === "name" ? "cell-name" : c.num ? "num" : ""} title={COLUMN_TIPS[c.key]} aria-sort={sort.key === c.key ? (sort.dir === "asc" ? "ascending" : "descending") : "none"}>
                    <button type="button" className="th-sort" onClick={() => toggleSort(c.key)}>
                      {c.label}{sort.key === c.key ? (sort.dir === "asc" ? " ▲" : " ▼") : ""}
                    </button>
                  </th>
                ))}
                <th className="cell-notes"><span className="sr-only">Notes</span></th>
              </tr>
            </thead>
            <tbody>
              {visible.map((p) => {
                const noBudget = p.budget_status === "no_budget";
                const isOpen = openId === p.project_id;
                return [
                  <tr key={p.project_id} className={`row-click${isOpen ? " row-open" : ""}`} onClick={() => toggleOpen(p)}>
                    {isAdmin && (
                      <td className="cell-select" onClick={(e) => e.stopPropagation()}>
                        <input
                          type="checkbox"
                          aria-label={`Select ${p.name}`}
                          disabled={!canSelect(p)}
                          title={
                            p.active === false ? "Inactive — set Is Active to Yes first"
                              : !canSelect(p) ? "Reconciliation queued — wait for it, or cancel it first" : undefined
                          }
                          checked={selected.has(p.project_id)}
                          onChange={() => toggleSelected(p.project_id)}
                        />
                      </td>
                    )}
                    {visibleColumns.map((c) => <Fragment key={c.key}>{c.cell(p, { isAdmin, isLedgerAdmin })}</Fragment>)}
                    <td className="cell-notes" onClick={(e) => e.stopPropagation()}>
                      <NotesButton project={p} count={noteCounts[p.project_id] || 0} onOpen={() => setNotesFor(p)} />
                    </td>
                  </tr>,
                  isOpen && (
                    <tr key={`${p.project_id}-detail`} className="detail-row">
                      <td colSpan={colCount}>
                        <div className="detail">
                          <BulkDetail project={p} isAdmin={isAdmin} onReopen={reopen} busy={reopeningId === p.project_id} />
                          <ActiveDetail project={p} isAdmin={isAdmin} busy={activeBusyId === p.project_id} onCancel={cancelInactive} onReactivate={reactivate} />
                          <dl className="detail-grid">
                            <dt>Direct costs</dt><dd>{money(p.direct_costs)}</dd>
                            <dt>+ Subcontractor invoices</dt><dd>{money(p.sub_invoices)}</dd>
                            <dt className="detail-total">= Cost to date</dt><dd className="detail-total">{money(p.jtd_cost)}</dd>
                            <dt>Committed costs</dt><dd>{money(p.committed_costs)}</dd>
                            <dt>Revised budget</dt><dd>{money(p.revised_budget)}</dd>
                          </dl>
                          <dl className="detail-grid">
                            <dt>Unbilled records</dt><dd>{p.unbilled_count ?? "—"}</dd>
                            <dt>Billed records</dt><dd>{p.billed_count ?? "—"}</dd>
                            <dt>Budgeted records</dt><dd>{p.budgeted_count ?? "—"}</dd>
                            <dt>Written off records</dt><dd>{p.written_off_count ?? "—"}</dd>
                          </dl>
                          <div className="cell-sub">
                            Records are T&amp;M tickets, direct costs and commitments; one partly billed counts in more than one column.
                            {countingIds.has(p.project_id)
                              ? " Recounting from Procore… (a minute or two on big projects)"
                              : p.counts_at ? ` Counted ${ago(p.counts_at)}.` : " Not counted yet."}
                          </div>
                          {noBudget && flagNoBudget(p) && (
                            <div className="detail-note">
                              This project's budget has no revised budget amount, so budgeted margin isn't meaningful yet.
                            </div>
                          )}
                          {p.refresh_error && <div className="detail-note detail-error">{p.refresh_error}</div>}
                          {canSourceRecords && <SourceRecords projectId={p.project_id} onUnauthorized={handleLogout} showBudgetGap={isLedgerAdmin} />}
                          <div className="detail-actions">
                            <button
                              className="btn btn-ghost btn-sm"
                              disabled={refreshingId === p.project_id || countingIds.has(p.project_id)}
                              onClick={(e) => { e.stopPropagation(); refreshProject(p.project_id); }}
                            >
                              {refreshingId === p.project_id ? <BusyLabel fallback="Refreshing…" /> : "Refresh from Procore"}
                            </button>
                            <a className="btn btn-accent btn-sm" href={`${LEDGER_APP}/?project_id=${p.project_id}`} target="_blank" rel="noreferrer">
                              Open in LEDGER ↗
                            </a>
                            <a className="btn btn-ghost btn-sm" href={`${PROCORE_ORIGIN}/${p.project_id}/project/home`} target="_blank" rel="noreferrer">
                              Open in Procore ↗
                            </a>
                            <span className="cell-sub">Updated {ago(p.refreshed_at)}</span>
                          </div>
                        </div>
                      </td>
                    </tr>
                  ),
                ];
              })}
              {loading && projects.length === 0 && <Loading />}
              {!loading && visible.length === 0 && (
                <tr><td colSpan={colCount} className="empty-state">No projects match these filters.</td></tr>
              )}
            </tbody>
          </table>
        </div>
      </div>
      {notesFor && (
        <NotesDialog
          project={notesFor} canAdd={canAddNotes} onUnauthorized={handleLogout} onClose={() => setNotesFor(null)}
          onCount={(count) => setNoteCounts((prev) => ({ ...prev, [notesFor.project_id]: count }))}
        />
      )}
      {printing && (
        <PrintReport
          orientation={printing}
          title={`LEDGER - ${(activeViewObj?.name || "My default").replace(/[\\/:*?"<>|]/g, "-")} - ${new Date().toLocaleDateString("en-CA")}`}
          viewName={viewTitle}
          applied={applied}
          layout={cardLayout}
          data={cardData}
          projects={visible}
          columns={visibleColumns}
          sortLabel={`${CATALOG_BY_KEY.get(sort.key)?.label || "Project"}, ${sort.dir === "asc" ? "low to high" : "high to low"}`}
          cellContext={{ isAdmin: false, isLedgerAdmin: false }}
          onDone={() => setPrinting(null)}
        />
      )}
    </>
  );
}
