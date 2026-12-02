import { useState, useEffect, useLayoutEffect, useRef, useCallback, useMemo, Component } from "react";
import {
  LayoutGrid, Circle, ArrowUpRight, ArrowRight, ArrowDownRight,
  Plus, Check, X, Printer, Download, RotateCw, ListChecks, AlertTriangle, LogOut, Users,
  ChevronUp, ChevronDown, BookUser, CalendarDays, MessageSquareText, FlaskConical, Search,
  ShieldCheck, Clock, Archive, Trash2, Settings,
} from "lucide-react";
import mapboxgl from "mapbox-gl";
import "mapbox-gl/dist/mapbox-gl.css";
import * as db from "./db.js";
import { formatMoney, parseMoneyInput } from "./format.js";
import { navigate } from "./router.js";
import { resolveCommentCommit } from "./commentCell.js";
// Auth operations (session/password), unlike Postgres reads/writes, go straight
// through the Supabase client rather than db.js — same split App.jsx already uses
// for signIn/signOut/getSession.
import { supabase } from "./supabaseClient";

mapboxgl.accessToken = import.meta.env.VITE_MAPBOX_TOKEN;

const ACCENT = "#92D050";

// Mirrors the preset keys in exportPdf.js — only label/short/suffix live here.
const EXPORT_PRESETS_UI = [
  { key: "compact",  label: "Email (compact)",  short: "Email",    suffix: "compact"  },
  { key: "standard", label: "Standard",         short: "Standard", suffix: "standard" },
  { key: "hires",    label: "High resolution",  short: "Hi-Res",   suffix: "hires"    },
];

// RAG stays a traffic-light system because the colour *is* the data.
// Green is the brand #92D050; amber/red remain for at-risk / off-track so the read is instant.
const RAG = {
  green: { dot: ACCENT, bg: "#EAF6DA", fg: "#4F7A1F", label: "On track" },
  amber: { dot: "#F59E0B", bg: "#FEF3E2", fg: "#B45309", label: "At risk" },
  red:   { dot: "#EF4444", bg: "#FDECEC", fg: "#C81E1E", label: "Off track" },
};
const RAG_ORDER = ["green", "amber", "red"];
const TREND = { up: ArrowUpRight, flat: ArrowRight, down: ArrowDownRight };
const TREND_ORDER = ["up", "flat", "down"];
const TREND_COLOR = { up: "#4F7A1F", flat: "#6B7280", down: "#EF4444" };

const CODES = { P: "Pending", C: "Completed", IP: "In progress", A: "In abeyance", R: "In review", V: "Void", PA: "Pending approval" };
const CODE_KEYS = Object.keys(CODES);

// Program / Budget / Risk all reuse the same green-amber-red light — only the
// dimension they're attached to differs, so one cycling helper covers all three.
function cycleHealth(value) {
  return RAG_ORDER[(RAG_ORDER.indexOf(value) + 1) % 3];
}
function LightDot({ value, onClick, title }) {
  const rag = RAG[value] ?? RAG.green;
  return (
    <button onClick={onClick} title={`${title} — ${rag.label}`} className="grid h-5 w-5 place-items-center rounded-full mx-auto" style={{ background: rag.bg }}>
      <Circle size={9} fill={rag.dot} stroke="none" />
    </button>
  );
}

// Swaps an item with its neighbour by id — used by every reorderable list
// (key risks, program phases; milestones/decisions wrap this with a server save).
function moveItem(arr, id, dir) {
  const idx = arr.findIndex((x) => x.id === id);
  const target = idx + dir;
  if (idx === -1 || target < 0 || target >= arr.length) return arr;
  const copy = [...arr];
  [copy[idx], copy[target]] = [copy[target], copy[idx]];
  return copy;
}
function ReorderButtons({ onUp, onDown, canUp, canDown }) {
  return (
    <span className="flex flex-col shrink-0">
      <button onClick={onUp} disabled={!canUp} title="Move up"
        className="text-gray-300 hover:text-gray-600 disabled:opacity-30 disabled:hover:text-gray-300 leading-none"><ChevronUp size={12} /></button>
      <button onClick={onDown} disabled={!canDown} title="Move down"
        className="text-gray-300 hover:text-gray-600 disabled:opacity-30 disabled:hover:text-gray-300 leading-none"><ChevronDown size={12} /></button>
    </span>
  );
}

// Single source of truth for which design stages exist and what order they run in,
// per contract type — add a new contract type here and both the dropdown and the
// stepper pick it up automatically.
const CONTRACT_STAGES = {
  construct_only: ["CD", "DD", "T", "IFT", "IFC"],
  design_construct: ["CD", "T", "DD", "IFC"],
};
const CONTRACT_TYPE_LABELS = { construct_only: "Construct Only", design_construct: "Design & Construct" };
const DESIGN_LABELS = { CD: "Concept Design", DD: "Detailed Design", T: "Tender", IFT: "Issued for Tender", IFC: "Issued for Construction" };
// Projects created before contract types existed have no contractType set — fall
// back to the original (construct-only) sequence so their design status still resolves.
function stagesFor(contractType) {
  return CONTRACT_STAGES[contractType] ?? CONTRACT_STAGES.construct_only;
}
function DesignBadge({ value, stages, onChange }) {
  return (
    <select value={value ?? ""} onChange={(e) => onChange(e.target.value === "" ? null : e.target.value)}
      title={value ? DESIGN_LABELS[value] ?? value : "Not set"}
      className="xb-head rounded bg-gray-100 text-gray-600 px-1.5 py-0.5 text-xs outline-none">
      <option value="">—</option>
      {stages.map((stage) => <option key={stage} value={stage}>{stage}</option>)}
    </select>
  );
}

const CSS = `
.xb-root{font-family:'Segoe UI Light','Segoe UI',system-ui,-apple-system,Roboto,sans-serif;font-weight:300}
.xb-root input,.xb-root textarea,.xb-root select,.xb-root button{font-family:inherit;font-weight:inherit;color:inherit}
.xb-head{font-family:'Segoe UI Semibold','Segoe UI',system-ui,sans-serif;font-weight:600}
.xb-accent{background:${ACCENT};color:#000}
.xb-accent:hover{background:#83BC46}
.xb-navactive{background:#F1F8E6 !important;border-color:${ACCENT} !important;color:#3F6B16 !important}
.xb-root input::placeholder,.xb-root textarea::placeholder{color:#cbd5e1}
@media print {
  @page { size: A4 portrait; margin: 14mm; }
  body { margin: 0 !important; }
  body, .xb-root { background: #fff !important; min-height: 0 !important; }
}
`;

export default function ProgramReviewDashboard({ session, onSignOut, programId, isAdmin: isAppAdmin, authProvider }) {
  const [programs, setPrograms] = useState(null);
  const [state, setState] = useState(null);
  const [view, setView] = useState("overview");
  // Which sub-screen is showing for whichever project `view` currently points at.
  // Only meaningful when view is a project id — Overview/Team/Contacts don't have
  // sub-tabs, so this is additive to the existing view model rather than a
  // replacement for it.
  const [projectTab, setProjectTab] = useState("overview");
  // Project ids confirmed (this session) to already have a sample_settings row —
  // lifted up here rather than living in SamplesView because SamplesView fully
  // remounts on every Overview<->Samples tab switch, and this must survive that so
  // a rapid switch can't re-trigger seedSampleDefaults for a project already known
  // to be seeded. Naturally per-project (Set keyed by id), so switching to a
  // different project just checks that project's own — absent-until-checked — entry;
  // nothing needs explicit clearing.
  const [seededProjects, setSeededProjects] = useState(() => new Set());
  // projectId -> in-flight seed Promise, so a genuinely concurrent call (e.g. two
  // tabs open on the same project) joins the one already running instead of firing
  // a second RPC. Not React state — nothing here should trigger a re-render.
  const seedInFlight = useRef(new Map()).current;
  const ensureSampleSeed = useCallback(async (projectId) => {
    if (seededProjects.has(projectId)) return;
    if (seedInFlight.has(projectId)) return seedInFlight.get(projectId);
    const promise = db.seedSampleDefaults(projectId)
      .then(() => setSeededProjects((s) => new Set(s).add(projectId)))
      .finally(() => seedInFlight.delete(projectId));
    seedInFlight.set(projectId, promise);
    return promise;
  }, [seededProjects, seedInFlight]);

  // Archived (active=false) projects live outside `state` entirely — loadProgramData
  // only ever returns active ones now — so this is its own small, independent list,
  // loaded alongside state and re-queried after any archive/restore.
  const [archivedProjects, setArchivedProjects] = useState([]);
  const [showAddProject, setShowAddProject] = useState(false);
  // Set right after a successful add so Overview can scroll to / flash the new
  // row, then cleared a couple seconds later — purely a transient UI cue, not
  // part of the persisted project shape.
  const [highlightProjectId, setHighlightProjectId] = useState(null);
  const [showChangePassword, setShowChangePassword] = useState(false);
  const [notice, setNotice] = useState("");
  const [loadError, setLoadError] = useState("");
  const schedule = useRef(db.createPatchDebouncer(400)).current;
  const reportRef = useRef(null);
  const [exporting, setExporting] = useState(false);
  const [exportPreset, setExportPreset] = useState(
    () => localStorage.getItem("xb-export-preset") ?? "compact"
  );
  const [exportMenuOpen, setExportMenuOpen] = useState(false);

  useEffect(() => {
    if (!exportMenuOpen) return;
    const close = () => setExportMenuOpen(false);
    window.addEventListener("click", close);
    return () => window.removeEventListener("click", close);
  }, [exportMenuOpen]);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const ids = await db.loadProgramIdsForUser(session.user.id);
        if (!cancelled) setPrograms(ids);
      } catch (e) {
        if (!cancelled) setLoadError(e.message || "Couldn't load your programs.");
      }
    })();
    return () => { cancelled = true; };
  }, [session.user.id]);

  useEffect(() => {
    if (!programId) return;
    let cancelled = false;
    setState(null);
    setLoadError("");
    (async () => {
      try {
        const data = await db.loadProgramData(programId);
        if (!cancelled) setState(data);
      } catch (e) {
        if (!cancelled) setLoadError(e.message || "Couldn't load this program.");
      }
    })();
    return () => { cancelled = true; };
  }, [programId]);

  useEffect(() => {
    if (!programId) return;
    let cancelled = false;
    db.fetchArchivedProjects(programId)
      .then((rows) => { if (!cancelled) setArchivedProjects(rows); })
      .catch(() => { /* non-fatal — the Archived toggle just stays hidden/empty */ });
    return () => { cancelled = true; };
  }, [programId]);

  useEffect(() => {
    if (!notice) return;
    const t = setTimeout(() => setNotice(""), 6000);
    return () => clearTimeout(t);
  }, [notice]);

  if (programs && programs.length === 0) return <NoProgramScreen onSignOut={onSignOut} />;
  if (loadError) return <div className="p-8 text-sm text-red-500">{loadError}</div>;
  if (!state) return <div className="p-8 text-gray-400 text-sm">Loading dashboard…</div>;

  const notify = (msg) => setNotice(msg);
  const reload = async () => {
    try { setState(await db.loadProgramData(programId)); } catch (e) { notify(e.message); }
  };

  // A-1: comment columns are program-scoped (not per-project, unlike actions
  // themselves), so their CRUD lives here rather than inside ProjectView.
  const setCommentColumns = (updater) => setState((s) => ({ ...s, actionCommentColumns: updater(s.actionCommentColumns) }));
  const addCommentColumn = async (label) => {
    const trimmed = label.trim();
    if (!trimmed) return;
    try {
      const key = trimmed.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 40) || `column_${Date.now()}`;
      const col = await db.insertActionCommentColumn(programId, { key, label: trimmed, sort: state.actionCommentColumns.length });
      setCommentColumns((cols) => [...cols, col]);
    } catch (e) { notify(e.message); }
  };
  const setCommentColumn = (id, patch) => {
    setCommentColumns((cols) => cols.map((c) => (c.id === id ? { ...c, ...patch } : c)));
    db.updateActionCommentColumn(id, patch).catch((e) => { notify(e.message); reload(); });
  };
  const moveCommentColumn = (id, dir) => {
    const list = state.actionCommentColumns;
    const idx = list.findIndex((c) => c.id === id);
    const targetIdx = idx + dir;
    if (idx === -1 || targetIdx < 0 || targetIdx >= list.length) return;
    const a = list[idx], b = list[targetIdx];
    setCommentColumns(() => moveItem(list, id, dir));
    db.updateActionCommentColumn(a.id, { sort: targetIdx }).catch((e) => { notify(e.message); reload(); });
    db.updateActionCommentColumn(b.id, { sort: idx }).catch((e) => { notify(e.message); reload(); });
  };

  const refreshArchived = async () => {
    try { setArchivedProjects(await db.fetchArchivedProjects(programId)); } catch (e) { notify(e.message); }
  };

  // Both just flip `active` and re-fetch both lists — loadProgramData's own
  // active=true filter is what makes an archived project vanish from the main
  // dashboard/nav/PDF export, and what puts a restored one back in its original
  // sort position, without either list needing to be hand-edited locally.
  const archiveProject = async (projectId) => {
    try {
      await db.setProjectActive(projectId, false);
      await Promise.all([reload(), refreshArchived()]);
    } catch (e) { notify(e.message); }
  };
  const restoreProject = async (projectId) => {
    try {
      await db.setProjectActive(projectId, true);
      await Promise.all([reload(), refreshArchived()]);
    } catch (e) { notify(e.message); }
  };

  // Thrown errors (duplicate name, permission) are left to propagate so the
  // dialog itself can show them inline without closing — unlike every other
  // write path here, this one deliberately doesn't catch-and-notify.
  const addProject = async ({ name, startDate, pcDate }) => {
    const newProject = await db.createProject(programId, { name, startDate, pcDate });
    setState((s) => ({ ...s, projects: [...s.projects, newProject] }));
    setShowAddProject(false);
    setHighlightProjectId(newProject.id);
    setTimeout(() => setHighlightProjectId((id) => (id === newProject.id ? null : id)), 2500);
  };

  const setProgram = (patch) => {
    setState((s) => ({ ...s, program: { ...s.program, ...patch } }));
    schedule(`program:${programId}`, patch, (merged) => {
      db.upsertProgram(programId, merged).catch((e) => { notify(e.message); reload(); });
    });
  };
  const setSLW = (patch) => {
    setState((s) => ({ ...s, sinceLastWeek: { ...s.sinceLastWeek, ...patch } }));
    schedule(`slw:${programId}`, patch, (merged) => {
      db.upsertSinceLastWeek(programId, merged).catch((e) => { notify(e.message); reload(); });
    });
  };
  const setPriority = (i, v) => {
    setState((s) => { const pr = [...s.priorities]; pr[i] = v; return { ...s, priorities: pr }; });
    schedule(`priority:${programId}:${i}`, { body: v }, (merged) => {
      db.upsertPriority(programId, i, merged.body).catch((e) => { notify(e.message); reload(); });
    });
  };
  const setProject = (id, patch) => {
    setState((s) => ({ ...s, projects: s.projects.map((p) => (p.id === id ? { ...p, ...patch } : p)) }));
    schedule(`project:${id}`, patch, (merged) => {
      db.upsertProject(id, merged).catch((e) => { notify(e.message); reload(); });
    });
  };

  // contacts is a single shared list (not per-project), so these live at the
  // program-dashboard level too, same shape as setProject/addAction/removeAction.
  const setContact = (id, patch) => {
    setState((s) => ({ ...s, contacts: s.contacts.map((c) => (c.id === id ? { ...c, ...patch } : c)) }));
    schedule(`contact:${id}`, patch, (merged) => {
      db.updateContact(id, merged).catch((e) => { notify(e.message); reload(); });
    });
  };
  const addContact = async (fields) => {
    const row = await db.insertContact(fields); // let callers catch/report failure themselves
    setState((s) => ({ ...s, contacts: [...s.contacts, row] }));
    return row;
  };
  const removeContact = async (id) => {
    schedule.cancel(`contact:${id}`);
    setState((s) => ({ ...s, contacts: s.contacts.filter((c) => c.id !== id) }));
    try { await db.deleteContact(id); } catch (e) { notify(e.message); reload(); }
  };

  // Client PM is a discrete pick/unassign action (not continuous typing like most
  // project fields), so these write immediately rather than going through
  // schedule()'s debounce — same immediacy as archiveProject/restoreProject.
  const setClientPm = async (projectId, contact) => {
    setState((s) => ({ ...s, projects: s.projects.map((p) => (p.id === projectId ? { ...p, clientPm: contact } : p)) }));
    try { await db.setProjectContact(projectId, contact.id); } catch (e) { notify(e.message); reload(); }
  };
  const removeClientPm = async (projectId) => {
    setState((s) => ({ ...s, projects: s.projects.map((p) => (p.id === projectId ? { ...p, clientPm: null } : p)) }));
    try { await db.removeProjectContact(projectId); } catch (e) { notify(e.message); reload(); }
  };

  const pickLogo = async (which, file) => {
    try {
      const url = await db.uploadLogo(programId, which, file);
      setState((s) => ({ ...s, program: { ...s.program, logos: { ...s.program.logos, [which]: url } } }));
    } catch (e) { notify(e.message); }
  };
  const clearLogoSlot = async (which) => {
    try {
      await db.clearLogo(programId, which);
      setState((s) => ({ ...s, program: { ...s.program, logos: { ...s.program.logos, [which]: "" } } }));
    } catch (e) { notify(e.message); }
  };

  const active = state.projects.find((p) => p.id === view);
  const openCount = (p) => p.actions.filter((a) => !a.closed).length;
  const isLead = programs?.find((pr) => pr.id === programId)?.role === "lead";

  const rollWeek = async () => {
    if (!window.confirm("Roll to next week? Open actions carry forward, closed actions drop off, and the revision increments.")) return;
    try {
      await db.rollProgramWeek(programId);
      await reload();
    } catch (e) { notify(e.message); }
  };

  // Preload the static map image so it's in the browser cache before print fires —
  // otherwise the <img> in PrintReport renders blank when window.print() is called.
  const handleSnapshot = () => {
    const located = state.projects.filter((p) => Number.isFinite(p.lat) && Number.isFinite(p.lng));
    const url = buildStaticMapUrl(located);
    if (!url) { window.print(); return; }
    const img = new window.Image();
    img.onload = () => window.print();
    img.onerror = () => window.print(); // print anyway if the API call fails
    img.src = url;
  };

  const selectExportPreset = (key) => {
    setExportPreset(key);
    setExportMenuOpen(false);
    localStorage.setItem("xb-export-preset", key);
  };

  const handleExport = async () => {
    if (!reportRef.current || exporting) return;
    setExporting(true);
    try {
      const weekEnding = state.program.weekEnding || new Date().toISOString().slice(0, 10);
      const { exportPdf, EXPORT_PRESETS } = await import("./exportPdf.js");
      const preset = EXPORT_PRESETS[exportPreset] ?? EXPORT_PRESETS.compact;
      const ui = EXPORT_PRESETS_UI.find((p) => p.key === exportPreset) ?? EXPORT_PRESETS_UI[0];
      await exportPdf(reportRef.current, `WDRC-Program-${weekEnding}-${ui.suffix}.pdf`, preset);
    } catch (e) {
      notify(`Export failed: ${e.message}`);
    } finally {
      setExporting(false);
    }
  };

  return (
    <div className="xb-root min-h-screen bg-gray-100 text-black">
      <style>{CSS}</style>

      <div className="print:hidden">
        {/* Top bar */}
        <header className="sticky top-0 z-10 bg-black text-white">
          <div className="flex items-center gap-4 px-5 py-3">
            <div className="flex items-center gap-2.5">
              <button onClick={() => navigate("/")} title="Back to your programs"
                className="grid h-7 w-7 place-items-center rounded xb-accent xb-head text-sm">XB</button>
              <input value={state.program.name} onChange={(e) => setProgram({ name: e.target.value })}
                className="xb-head bg-transparent text-[15px] text-white outline-none focus:bg-gray-800 rounded px-1.5 py-0.5 w-52" />
              {programs && programs.length > 1 && (
                <select value={programId} onChange={(e) => { setView("overview"); navigate(`/program/${e.target.value}`); }}
                  className="bg-gray-800 text-white text-xs rounded px-1.5 py-1 outline-none">
                  {programs.map((pr) => <option key={pr.id} value={pr.id}>{pr.name}</option>)}
                </select>
              )}
            </div>

            {/* Logos */}
            <div className="hidden md:flex items-center gap-2 rounded bg-white px-2 py-1">
              <LogoSlot src={state.program.logos.consultant} label="XBURO" onPick={(f) => pickLogo("consultant", f)} onClear={() => clearLogoSlot("consultant")} />
              <span className="h-5 w-px bg-gray-200" />
              <LogoSlot src={state.program.logos.client} label="WDRC" onPick={(f) => pickLogo("client", f)} onClear={() => clearLogoSlot("client")} />
            </div>

            <div className="ml-auto flex items-center gap-2 text-xs text-gray-300">
              <span className="hidden sm:inline">Week ending</span>
              <input type="date" value={state.program.weekEnding || ""} onChange={(e) => setProgram({ weekEnding: e.target.value })}
                className="bg-gray-800 rounded px-2 py-1 w-32 outline-none focus:ring-1 text-white" style={{ outlineColor: ACCENT, colorScheme: "dark" }} />
              <span className="rounded bg-gray-800 px-2 py-1">Rev {state.program.rev}</span>
            </div>
            <div className="flex items-center gap-2">
              {/* Box-synced programs (program.syncType set) get their projects from the
                  sync job, not manual entry — hide the button entirely rather than show
                  it disabled, since a lead there has no path to make it do anything. */}
              {isLead && !state.program.syncType && (
                <button onClick={() => setShowAddProject(true)} className="xb-head flex items-center gap-1.5 rounded border border-white/30 hover:bg-white/10 px-3 py-1.5 text-xs transition-colors">
                  <Plus size={13} /> Add project
                </button>
              )}
              <button onClick={rollWeek} className="xb-head flex items-center gap-1.5 rounded border border-white/30 hover:bg-white/10 px-3 py-1.5 text-xs transition-colors">
                <RotateCw size={13} /> Roll to next week
              </button>
              <button onClick={handleSnapshot} className="xb-head xb-accent flex items-center gap-1.5 rounded px-3 py-1.5 text-xs transition-colors">
                <Printer size={13} /> Snapshot
              </button>
              {/* Export split-button */}
              <div className="relative flex items-center">
                <button onClick={handleExport} disabled={exporting}
                  className="xb-head flex items-center gap-1.5 rounded-l border-y border-l border-white/30 hover:bg-white/10 px-3 py-1.5 text-xs transition-colors disabled:opacity-50">
                  {exporting
                    ? <span className="h-3 w-3 rounded-full border border-white border-t-transparent animate-spin" />
                    : <Download size={13} />}
                  {exporting
                    ? "Exporting…"
                    : `Export · ${(EXPORT_PRESETS_UI.find((p) => p.key === exportPreset) ?? EXPORT_PRESETS_UI[0]).short}`}
                </button>
                <button
                  onClick={(e) => { e.stopPropagation(); setExportMenuOpen((o) => !o); }}
                  disabled={exporting}
                  className="xb-head flex items-center rounded-r border border-white/30 hover:bg-white/10 px-1.5 py-1.5 text-xs transition-colors disabled:opacity-50">
                  <ChevronDown size={11} />
                </button>
                {exportMenuOpen && (
                  <div className="absolute right-0 top-full mt-1 z-20 rounded shadow-lg text-xs overflow-hidden"
                    style={{ background: "#111827", border: "1px solid rgba(255,255,255,0.15)", minWidth: 168 }}>
                    {EXPORT_PRESETS_UI.map(({ key, label }) => (
                      <button key={key} onClick={() => selectExportPreset(key)}
                        className="xb-head flex items-center justify-between w-full text-left px-3 py-2 hover:bg-white/10 gap-3"
                        style={{ color: key === exportPreset ? "#fff" : "#9CA3AF" }}>
                        {label}
                        {key === exportPreset && <Check size={11} />}
                      </button>
                    ))}
                  </div>
                )}
              </div>
              {authProvider === "email" && (
                <button onClick={() => setShowChangePassword(true)} className="xb-head flex items-center gap-1.5 rounded border border-white/30 hover:bg-white/10 px-3 py-1.5 text-xs transition-colors">
                  Change password
                </button>
              )}
              <button onClick={onSignOut} className="xb-head flex items-center gap-1.5 rounded border border-white/30 hover:bg-white/10 px-3 py-1.5 text-xs transition-colors">
                <LogOut size={13} /> Sign out
              </button>
            </div>
          </div>
        </header>

        {notice && (
          <div className="flex items-center justify-between gap-3 bg-red-50 text-red-700 text-xs px-4 py-2 border-b border-red-100">
            <span>{notice}</span>
            <button onClick={() => setNotice("")} className="text-red-400 hover:text-red-600"><X size={12} /></button>
          </div>
        )}

        <div className="flex">
          {/* Left rail */}
          <nav className="shrink-0 border-r border-gray-200 bg-white" style={{ width: 232 }}>
            <button onClick={() => setView("overview")}
              className={`flex w-full items-center gap-2.5 px-4 py-3 text-sm text-left border-l-2 ${view === "overview" ? "xb-navactive xb-head" : "border-transparent text-gray-600 hover:bg-gray-50"}`}>
              <LayoutGrid size={16} /> Overview
            </button>
            <div className="xb-head px-4 pt-4 pb-1 text-[11px] uppercase tracking-wide text-gray-400">Projects</div>
            {state.projects.map((p) => (
              <div key={p.id}>
                <button onClick={() => { setView(p.id); setProjectTab("overview"); }}
                  className={`flex w-full items-center gap-2.5 px-4 py-2.5 text-sm text-left border-l-2 ${view === p.id ? "xb-navactive xb-head" : "border-transparent text-gray-600 hover:bg-gray-50"}`}>
                  <Circle size={9} fill={RAG[p.health].dot} stroke="none" />
                  <span className="flex-1 min-w-0">
                    <span className="block truncate">{p.name || "Untitled"}</span>
                    {p.projectNumber && <span className="block truncate text-[10px] text-gray-500">{p.projectNumber}</span>}
                  </span>
                  {openCount(p) > 0 && <span className="rounded-full bg-gray-100 text-gray-500 text-[10px] px-1.5 py-0.5">{openCount(p)}</span>}
                </button>
                {/* Sub-tabs only render for whichever project is currently active —
                    every other project stays a single collapsed nav button. */}
                {view === p.id && (
                  <div className="pb-1">
                    <button onClick={() => setProjectTab("overview")}
                      className={`flex w-full items-center gap-2 pl-9 pr-4 py-1.5 text-xs text-left border-l-2 ${projectTab === "overview" ? "xb-navactive xb-head" : "border-transparent text-gray-500 hover:bg-gray-50"}`}>
                      Overview
                    </button>
                    <button onClick={() => setProjectTab("samples")}
                      className={`flex w-full items-center gap-2 pl-9 pr-4 py-1.5 text-xs text-left border-l-2 ${projectTab === "samples" ? "xb-navactive xb-head" : "border-transparent text-gray-500 hover:bg-gray-50"}`}>
                      <FlaskConical size={13} /> Samples
                    </button>
                  </div>
                )}
              </div>
            ))}
            <div className="border-t border-gray-100 mt-2" />
            <button onClick={() => setView("team")}
              className={`flex w-full items-center gap-2.5 px-4 py-3 text-sm text-left border-l-2 ${view === "team" ? "xb-navactive xb-head" : "border-transparent text-gray-600 hover:bg-gray-50"}`}>
              <Users size={16} /> Team
            </button>
            <button onClick={() => setView("contacts")}
              className={`flex w-full items-center gap-2.5 px-4 py-3 text-sm text-left border-l-2 ${view === "contacts" ? "xb-navactive xb-head" : "border-transparent text-gray-600 hover:bg-gray-50"}`}>
              <BookUser size={16} /> Contacts
            </button>
          </nav>

          <main className="flex-1 min-w-0 p-6">
            {view === "overview"
              ? <Overview state={state} setProgram={setProgram} setSLW={setSLW} setPriority={setPriority} setProject={setProject} setView={setView} openCount={openCount} isLead={isLead} notify={notify}
                  archivedProjects={archivedProjects} restoreProject={restoreProject} highlightProjectId={highlightProjectId} />
              : view === "team"
              ? <TeamView state={state} programId={programId} currentUserId={session.user.id} notify={notify} isAppAdmin={isAppAdmin} />
              : view === "contacts"
              ? <ContactsView contacts={state.contacts} setContact={setContact} addContact={addContact} removeContact={removeContact} notify={notify} />
              : active && (
                <ProjectErrorBoundary key={`${active.id}:${projectTab}`}>
                  {projectTab === "samples"
                    ? <SamplesView p={active} notify={notify} schedule={schedule} seededProjects={seededProjects} markSeeded={setSeededProjects} ensureSampleSeed={ensureSampleSeed} />
                    : <ProjectView p={active} program={state.program} contacts={state.contacts} addContact={addContact} setProject={setProject} schedule={schedule} notify={notify} reload={reload}
                        isLead={isLead} archiveProject={archiveProject} setClientPm={setClientPm} removeClientPm={removeClientPm}
                        isAppAdmin={isAppAdmin} commentColumns={state.actionCommentColumns} currentUserEmail={session.user.email}
                        addCommentColumn={addCommentColumn} setCommentColumn={setCommentColumn} moveCommentColumn={moveCommentColumn}
                        listArchivedActions={() => db.listArchivedActions(programId)} />}
                </ProjectErrorBoundary>
              )}
          </main>
        </div>
      </div>

      <PrintReport state={state} openCount={openCount} reportRef={reportRef} />

      {showAddProject && (
        <AddProjectDialog onCancel={() => setShowAddProject(false)} onAdd={addProject} />
      )}
      {showChangePassword && (
        <ChangePasswordDialog onCancel={() => setShowChangePassword(false)} onDone={() => setShowChangePassword(false)} />
      )}
    </div>
  );
}

function NoProgramScreen({ onSignOut }) {
  return (
    <div className="min-h-screen grid place-items-center bg-white text-center p-6">
      <div>
        <p className="text-sm text-gray-600">You're not part of any program yet.</p>
        <p className="text-xs text-gray-400 mt-1">Ask your program lead to add you, then reload this page.</p>
        <button onClick={onSignOut} className="mt-4 text-xs text-gray-400 underline">Sign out</button>
      </div>
    </div>
  );
}

/* ---------- logo upload ---------- */
function LogoSlot({ src, label, onPick, onClear }) {
  const ref = useRef();
  const pick = (e) => {
    const f = e.target.files?.[0]; if (!f) return;
    onPick(f);
    e.target.value = "";
  };
  return (
    <div className="relative group">
      <input ref={ref} type="file" accept="image/*" className="hidden" onChange={pick} />
      <button onClick={() => ref.current?.click()} title={`Set ${label} logo`}
        className="flex items-center justify-center h-7 min-w-[3rem] px-1">
        {src
          ? <img src={src} alt={label} className="h-6 max-w-[88px] object-contain" />
          : <span className="text-[11px] text-gray-400 border border-dashed border-gray-300 rounded px-1.5 py-0.5">+ {label}</span>}
      </button>
      {src && (
        <button onClick={onClear} title="Remove"
          className="absolute -top-1.5 -right-1.5 hidden group-hover:grid place-items-center h-3.5 w-3.5 rounded-full bg-black text-white">
          <X size={9} />
        </button>
      )}
    </div>
  );
}

/* ---------- editable primitives ---------- */
function Inp({ value, onChange, placeholder, className = "", center }) {
  return <input value={value} onChange={(e) => onChange(e.target.value)} placeholder={placeholder}
    className={`bg-transparent outline-none rounded px-1 -mx-1 focus:bg-gray-100 ${center ? "text-center" : ""} ${className}`} />;
}
// Auto-growing replacement for Inp where a value is prose rather than a short label —
// same visual classes as Inp (so a single-line value renders at exactly the same
// height: both inherit font-size/line-height via Tailwind's font:inherit preflight,
// and neither has any padding/border beyond Inp's own px-1), plus resize-none/
// overflow-hidden/w-full/break-words so it grows instead of clipping or scrolling.
// Height is recalculated on mount, on every value change (via a layout effect, so
// the resize lands before paint — no visible jump), and on the textarea's own width
// changing (ResizeObserver, not a window resize listener, since these sit in a CSS
// grid whose column tracks can change width when a sibling wraps, not just on
// viewport resize).
// onBlur/onKeyDown (A-1): optional passthrough for a caller that needs its own
// commit timing (e.g. CommentCell commits on blur/Ctrl+Enter, not per keystroke
// like every other AutoText caller) — both no-op by default, so every existing
// caller is unaffected.
function AutoText({ value, onChange, placeholder, className = "", submitOnEnter = false, onBlur, onKeyDown }) {
  const ref = useRef(null);

  const resize = () => {
    const el = ref.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${el.scrollHeight}px`;
  };

  useLayoutEffect(resize, [value]);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const ro = new ResizeObserver(resize);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const handleKeyDown = (e) => {
    if (e.key === "Escape") e.target.blur();
    else if (e.key === "Enter" && submitOnEnter && !e.shiftKey) { e.preventDefault(); e.target.blur(); }
    // Shift+Enter always falls through to the textarea's own default newline insertion.
    onKeyDown?.(e);
  };

  return (
    <textarea ref={ref} rows={1} value={value} onChange={(e) => onChange(e.target.value)} onKeyDown={handleKeyDown} onBlur={onBlur}
      placeholder={placeholder}
      className={`bg-transparent outline-none rounded px-1 -mx-1 focus:bg-gray-100 resize-none overflow-hidden w-full break-words ${className}`} />
  );
}
// Free-text budget entry — accepts shorthand ("3.95m", "840k") via parseMoneyInput,
// but always stores/redisplays the parsed raw number, never a formatted string.
// Shows the compact formatted figure ($34m) when not focused, but switches to the
// full raw number while editing — still accepts typed shorthand ("34m"/"840k") since
// that goes through the same parseMoneyInput as the committed value does.
function MoneyInput({ value, onCommit, placeholder, className = "" }) {
  const [focused, setFocused] = useState(false);
  const display = (v) => (v == null ? "" : formatMoney(v).replace(/^\$/, ""));
  const [draft, setDraft] = useState(display(value));

  useEffect(() => {
    if (!focused) setDraft(display(value));
  }, [value, focused]);

  return (
    <input type="text" inputMode="decimal" value={draft} placeholder={placeholder}
      onChange={(e) => setDraft(e.target.value)}
      onFocus={() => { setFocused(true); setDraft(value == null ? "" : String(value)); }}
      onBlur={() => {
        setFocused(false);
        const parsed = parseMoneyInput(draft);
        onCommit(parsed);
        setDraft(display(parsed));
      }}
      className={`bg-transparent outline-none rounded px-1 -mx-1 focus:bg-gray-100 ${className}`} />
  );
}

// TBC-aware budget input used at the two MoneyInput sites (overview table + Budget card).
// Owns draft state so toggle visibility reacts to the live text field, not just persisted value.
// When allowTbc is false it renders identically to the original $ + MoneyInput pair.
function BudgetInput({ value, budgetTbc, allowTbc, onCommit, onToggleTbc, inputClassName = "" }) {
  const [focused, setFocused] = useState(false);
  const fmt = (v) => (v == null ? "" : formatMoney(v).replace(/^\$/, ""));
  const [draft, setDraft] = useState(fmt(value));

  useEffect(() => {
    if (!focused) setDraft(fmt(value));
  }, [value, focused]);

  // Toggle only visible when there is no live value — a number and TBC are mutually exclusive.
  const showToggle = allowTbc && draft.trim() === "";

  if (allowTbc && budgetTbc) {
    return (
      <span className="flex items-center gap-1">
        <span className="xb-head">TBC</span>
        <button onClick={() => onToggleTbc(false)} title="Enter amount"
          className="shrink-0 rounded px-1 py-0.5 text-[10px] leading-none bg-gray-200 text-gray-700">TBC</button>
      </span>
    );
  }

  return (
    <span className="flex items-center gap-1">
      <span className="text-gray-400">$</span>
      <input type="text" inputMode="decimal" value={draft} placeholder="amount"
        onChange={(e) => setDraft(e.target.value)}
        onFocus={() => { setFocused(true); setDraft(value == null ? "" : String(value)); }}
        onBlur={() => {
          setFocused(false);
          const parsed = parseMoneyInput(draft);
          onCommit(parsed);
          setDraft(fmt(parsed));
        }}
        className={`bg-transparent outline-none rounded px-1 -mx-1 focus:bg-gray-100 ${inputClassName}`} />
      {showToggle && (
        <button onClick={() => onToggleTbc(true)} title="Mark as TBC"
          className="shrink-0 rounded px-1 py-0.5 text-[10px] leading-none text-gray-300 hover:text-gray-500">TBC</button>
      )}
    </span>
  );
}

/* ---------- overview ---------- */
function Overview({ state, setProgram, setSLW, setPriority, setProject, setView, openCount, isLead, notify, archivedProjects, restoreProject, highlightProjectId }) {
  const { projects } = state;
  const totalBudget = projects.reduce((sum, p) => sum + (Number(p.budgetAmount) || 0), 0);
  const tbcCount = projects.filter((p) => p.budgetTbc).length;
  const atRisk = projects.filter((p) => p.health === "amber").length;
  const issues = projects.filter((p) => p.health === "red").length;
  const [showArchived, setShowArchived] = useState(false);
  const rowRefs = useRef(new Map()).current;
  // Scrolls to and briefly highlights a just-added project's row — highlightProjectId
  // is cleared by the parent a couple seconds later, which fades the row back out.
  useEffect(() => {
    if (!highlightProjectId) return;
    rowRefs.get(highlightProjectId)?.scrollIntoView({ behavior: "smooth", block: "center" });
  }, [highlightProjectId]);

  return (
    <div className="max-w-5xl">
      <div className="flex items-center justify-between">
        <h1 className="xb-head text-2xl tracking-tight">Overview</h1>
        {archivedProjects.length > 0 && (
          <button onClick={() => setShowArchived((v) => !v)} className="text-xs text-gray-400 hover:text-gray-600 underline">
            Archived ({archivedProjects.length})
          </button>
        )}
      </div>

      {showArchived && (
        <div className="mt-3 rounded-lg border border-gray-200 bg-white">
          <div className="xb-head px-4 py-2 text-[11px] uppercase tracking-wide text-gray-400 border-b border-gray-100">Archived projects</div>
          {archivedProjects.map((p) => (
            <div key={p.id} className="flex items-center justify-between gap-3 border-t border-gray-50 px-4 py-2 text-sm first:border-t-0">
              <span className="text-gray-600">{p.name || "Untitled"}</span>
              {isLead && (
                <button onClick={() => restoreProject(p.id)}
                  className="xb-head shrink-0 rounded border border-gray-200 px-2.5 py-1 text-xs text-gray-600 hover:bg-gray-50">
                  Restore
                </button>
              )}
            </div>
          ))}
        </div>
      )}

      <div className="mt-5 grid grid-cols-2 sm:grid-cols-4 gap-3">
        <KpiCard label="Total projects" value={projects.length} />
        <KpiCard label="Program budget" value={tbcCount > 0 ? `${formatMoney(totalBudget)} (${tbcCount} TBC)` : formatMoney(totalBudget)} />
        <KpiCard label="At risk" value={atRisk} color="#B45309" />
        <KpiCard label="Issues" value={issues} color="#C81E1E" />
      </div>

      {isLead && (
        <SharePanel programId={state.program.id} program={state.program} setProgram={setProgram} notify={notify} />
      )}

      <div className="mt-5 rounded-lg border border-gray-200 bg-white p-4">
        <div className="xb-head text-[11px] uppercase tracking-wide text-gray-400 mb-2">Since last week</div>
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 text-sm">
          <label className="flex items-start gap-2"><Check size={14} style={{ color: ACCENT }} className="mt-0.5 shrink-0" /><AutoText value={state.sinceLastWeek.met} onChange={(v) => setSLW({ met: v })} placeholder="milestones met this week" className="flex-1 min-w-0" submitOnEnter={false} /></label>
          <label className="flex items-start gap-2"><ArrowRight size={14} className="text-amber-500 mt-0.5 shrink-0" /><AutoText value={state.sinceLastWeek.slipped} onChange={(v) => setSLW({ slipped: v })} placeholder="slipped" className="flex-1 min-w-0" submitOnEnter={false} /></label>
          <label className="flex items-start gap-2"><AlertTriangle size={14} className="text-red-500 mt-0.5 shrink-0" /><AutoText value={state.sinceLastWeek.risks} onChange={(v) => setSLW({ risks: v })} placeholder="new red risks" className="flex-1 min-w-0" submitOnEnter={false} /></label>
        </div>
      </div>

      <div className="mt-5 overflow-hidden rounded-lg border border-gray-200 bg-white">
        <div className="xb-head grid grid-cols-12 gap-2 bg-black px-4 py-2.5 text-[11px] uppercase tracking-wide text-gray-300">
          <div className="col-span-3">Project / phase</div>
          <div className="col-span-2">Budget</div>
          <div className="col-span-1 text-center">Design Status</div>
          <div className="col-span-1 text-center">Program</div>
          <div className="col-span-1 text-center">Budget</div>
          <div className="col-span-1 text-center">Risk</div>
          <div className="col-span-2">Next key milestone</div>
          <div className="col-span-1 text-center">Open Actions</div>
        </div>
        {projects.map((p) => (
          <div key={p.id} ref={(el) => { if (el) rowRefs.set(p.id, el); else rowRefs.delete(p.id); }}
            className={`grid grid-cols-12 gap-2 items-start border-t border-gray-100 px-4 py-3 text-sm hover:bg-gray-50 transition-colors duration-700 ${p.id === highlightProjectId ? "bg-[#EAF6DA]" : ""}`}>
            <button className="col-span-3 text-left" onClick={() => setView(p.id)}>
              <div className="xb-head text-black">{p.name || "Untitled"}</div>
              <div className="text-xs text-gray-400">{p.phase || "—"}</div>
            </button>
            <div className="col-span-2 text-xs text-gray-600">
              <BudgetInput
                value={p.budgetAmount} budgetTbc={p.budgetTbc} allowTbc={state.program.allowTbcValue}
                onCommit={(v) => setProject(p.id, { budgetAmount: v })}
                onToggleTbc={(on) => setProject(p.id, on ? { budgetTbc: true, budgetAmount: null } : { budgetTbc: false })}
                inputClassName="w-full"
              />
            </div>
            <div className="col-span-1 text-center"><DesignBadge value={p.designStatus} stages={stagesFor(p.contractType)} onChange={(v) => setProject(p.id, { designStatus: v })} /></div>
            <div className="col-span-1"><LightDot value={p.health} title="Program" onClick={() => setProject(p.id, { health: cycleHealth(p.health) })} /></div>
            <div className="col-span-1"><LightDot value={p.budgetHealth} title="Budget" onClick={() => setProject(p.id, { budgetHealth: cycleHealth(p.budgetHealth) })} /></div>
            <div className="col-span-1"><LightDot value={p.riskHealth} title="Risk" onClick={() => setProject(p.id, { riskHealth: cycleHealth(p.riskHealth) })} /></div>
            <div className="col-span-2 min-w-0 text-xs text-gray-600">
              <AutoText value={p.nextMilestone} onChange={(v) => setProject(p.id, { nextMilestone: v })} placeholder="milestone" submitOnEnter={false} />
              <Inp value={p.nextDate} onChange={(v) => setProject(p.id, { nextDate: v })} placeholder="DD Mon" className="w-full text-gray-400" />
            </div>
            <div className="col-span-1 text-center text-gray-500">{openCount(p)}</div>
          </div>
        ))}
        <div className="grid grid-cols-12 gap-2 items-center border-t-2 border-gray-200 bg-gray-50 px-4 py-2.5 text-sm">
          <div className="col-span-3 xb-head text-gray-600">Program total</div>
          <div className="col-span-2 xb-head text-black">{tbcCount > 0 ? `${formatMoney(totalBudget)} (${tbcCount} TBC)` : formatMoney(totalBudget)}</div>
          <div className="col-span-7" />
        </div>
      </div>

      <ProgramTimeline projects={projects} />
      <ProjectMap projects={projects} setView={setView} />

      <div className="mt-6 rounded-lg border border-gray-200 bg-white p-4">
        <div className="xb-head flex items-center gap-2 text-[11px] uppercase tracking-wide text-gray-400 mb-3"><ListChecks size={14} /> This week's agreed priorities</div>
        <ol className="space-y-1.5">
          {state.priorities.map((pr, i) => (
            <li key={i} className="flex items-start gap-3 text-sm">
              <span className="xb-head" style={{ color: "#4F7A1F" }}>{i + 1}.</span>
              <AutoText value={pr} onChange={(v) => setPriority(i, v)} placeholder="project · action · owner · by when" className="flex-1 min-w-0" submitOnEnter={false} />
            </li>
          ))}
        </ol>
      </div>
    </div>
  );
}

function KpiCard({ label, value, color }) {
  return (
    <div className="rounded-lg border border-gray-200 bg-white p-3">
      <div className="xb-head text-[10px] uppercase tracking-wide text-gray-400 mb-1">{label}</div>
      <div className="xb-head text-2xl" style={color ? { color } : undefined}>{value}</div>
    </div>
  );
}

/* ---------- public share panel (lead-only) ---------- */
// Derives enabled/token from the live `program` object (held in ProgramReviewDashboard's
// long-lived state) rather than mirroring them into local state — local state would
// reseed from stale props every time this panel remounts (e.g. navigating away to a
// project and back unmounts Overview, and the share state would silently revert).
function SharePanel({ programId, program, setProgram, notify }) {
  const { shareEnabled: enabled, shareToken: token } = program;
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);

  const toggle = async () => {
    setBusy(true);
    try {
      const result = await db.setProgramShare(programId, !enabled);
      setProgram({ shareEnabled: result.shareEnabled, shareToken: result.shareToken });
    } catch (e) { notify(e.message); } finally { setBusy(false); }
  };

  const regenerate = async () => {
    if (!window.confirm("Regenerate the share link? The old link will stop working immediately.")) return;
    setBusy(true);
    try {
      const newToken = await db.rotateProgramShareToken(programId);
      setProgram({ shareToken: newToken });
    } catch (e) { notify(e.message); } finally { setBusy(false); }
  };

  const link = token ? `${window.location.origin}/share/${token}` : "";
  const copyLink = () => {
    navigator.clipboard?.writeText(link);
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  };

  return (
    <div className="mt-5 rounded-lg border border-gray-200 bg-white p-4">
      <div className="flex items-center justify-between flex-wrap gap-2">
        <div className="xb-head text-[11px] uppercase tracking-wide text-gray-400">Share</div>
        <button onClick={toggle} disabled={busy} className="xb-head rounded px-3 py-1 text-xs disabled:opacity-50"
          style={enabled ? { background: ACCENT, color: "#000" } : { background: "#F3F4F6", color: "#6B7280" }}>
          {enabled ? "Sharing on" : "Sharing off"}
        </button>
      </div>
      {enabled && token && (
        <div className="mt-3">
          <p className="text-xs text-gray-400 mb-1.5">Anyone with this link can view a read-only summary — no sign-in needed.</p>
          <div className="flex items-center gap-2 flex-wrap">
            <input readOnly value={link} onFocus={(e) => e.target.select()}
              className="flex-1 min-w-[220px] rounded border border-gray-200 bg-gray-50 px-2 py-1.5 text-xs text-gray-600 outline-none" />
            <button onClick={copyLink} className="xb-head rounded border border-gray-200 px-2.5 py-1.5 text-xs text-gray-600 hover:bg-gray-50">
              {copied ? "Copied" : "Copy"}
            </button>
            <button onClick={regenerate} disabled={busy} className="xb-head rounded border border-gray-200 px-2.5 py-1.5 text-xs text-gray-600 hover:bg-gray-50 disabled:opacity-50">
              Regenerate link
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

/* ---------- program timeline (home page) ---------- */
// Phases are free-order and can overlap, so colour is assigned by position within
// each project's own phase list (stable as long as that project's order doesn't
// change) rather than by a fixed phase name — there's no fixed set of names anymore.
const PHASE_PALETTE = ["#3B82F6", "#F59E0B", ACCENT, "#9CA3AF", "#A855F7", "#EC4899", "#14B8A6", "#F97316"];
const TODAY_COLOR = "#DC2626";

// ~4-6 evenly spaced month-year ticks across the axis span, for the date ruler.
function buildAxisTicks(min, max, count = 5) {
  const ticks = [];
  for (let i = 0; i < count; i++) {
    const t = min + ((max - min) * i) / (count - 1);
    ticks.push({ pct: (i / (count - 1)) * 100, label: new Date(t).toLocaleDateString(undefined, { month: "short", year: "2-digit" }) });
  }
  return ticks;
}

// A tick centered (translateX(-50%)) on its own left:X% position runs off the edge
// once X is 0 or 100 — the first/last labels straddle the container boundary and, in
// the PDF export, get cropped by html2canvas rather than just visually overflowing.
// Anchor the two end ticks to their inside edge instead of centering them.
function tickAnchorTransform(i, count) {
  if (i === 0) return "translateX(0)";
  if (i === count - 1) return "translateX(-100%)";
  return "translateX(-50%)";
}

// Greedy interval partitioning: assigns each phase the lowest-numbered lane whose
// last-placed phase already ended, so overlapping phases land in different lanes
// (stacked) and non-overlapping ones share a lane — this is what lets the timeline
// draw phases that overlap in time instead of assuming they're sequential.
function layoutPhaseLanes(phases) {
  const sorted = [...phases].sort((a, b) => a.s - b.s);
  const laneEnds = [];
  const placed = sorted.map((ph) => {
    let lane = laneEnds.findIndex((end) => end <= ph.s);
    if (lane === -1) { lane = laneEnds.length; laneEnds.push(ph.e); }
    else laneEnds[lane] = ph.e;
    return { ...ph, lane };
  });
  return { placed, laneCount: Math.max(1, laneEnds.length) };
}

const LANE_HEIGHT = 18;
const LANE_GAP = 3;

function ProgramTimeline({ projects }) {
  const allDates = [];
  for (const p of projects) {
    for (const ph of p.phases ?? []) {
      const s = parseISODate(ph.start);
      const e = parseISODate(ph.end);
      if (s != null) allDates.push(s);
      if (e != null) allDates.push(e);
    }
  }

  return (
    <div className="mt-5 rounded-lg border border-gray-200 bg-white p-4">
      <div className="flex items-center justify-between mb-3 flex-wrap gap-2">
        <span className="xb-head text-[11px] uppercase tracking-wide text-gray-400">Program timeline</span>
      </div>

      {allDates.length === 0 ? (
        <p className="text-xs text-gray-300">Set phase dates on each project to see them plotted here.</p>
      ) : (
        (() => {
          const min = Math.min(...allDates), max = Math.max(...allDates);
          const span = max - min || 1;
          const todayPct = clampPct((Date.now() - min) / span);
          const ticks = buildAxisTicks(min, max);
          // One shared legend (name -> colour, first occurrence wins) instead of labelling
          // every individual bar — built from the same phases that actually get drawn.
          const legend = new Map();
          for (const p of projects) {
            (p.phases ?? []).forEach((ph, idx) => {
              const s = parseISODate(ph.start), e = parseISODate(ph.end);
              if (s == null || e == null || e <= s) return;
              const name = ph.name || "Untitled";
              if (!legend.has(name)) legend.set(name, PHASE_PALETTE[idx % PHASE_PALETTE.length]);
            });
          }
          return (
            <div>
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1 mb-3 text-[11px] text-gray-500">
                {Array.from(legend, ([name, color]) => (
                  <span key={name} className="flex items-center gap-1.5"><span className="h-2 w-2 rounded-sm shrink-0" style={{ background: color }} /> {name}</span>
                ))}
              </div>
              <div className="relative mt-5">
              <div className="absolute pointer-events-none" style={{ left: `calc(9rem + (100% - 9rem) * ${todayPct / 100})`, top: -18, bottom: 0 }}>
                <span className="xb-head absolute top-0 -translate-x-1/2 rounded px-1.5 py-0.5 text-[10px] text-white whitespace-nowrap" style={{ background: TODAY_COLOR }}>Today</span>
                <div className="absolute bottom-0 w-px -translate-x-1/2" style={{ top: 18, background: TODAY_COLOR }} />
              </div>
              <div className="grid gap-y-2.5 items-center" style={{ gridTemplateColumns: "9rem 1fr" }}>
                <div />
                <div className="relative h-4 text-[10px] text-gray-400">
                  {ticks.map((t, i) => (
                    <span key={i} className="absolute -translate-x-1/2 whitespace-nowrap" style={{ left: `${t.pct}%` }}>{t.label}</span>
                  ))}
                </div>
                {projects.map((p) => {
                  const valid = (p.phases ?? [])
                    .map((ph, idx) => ({ idx, name: ph.name, startRaw: ph.start, endRaw: ph.end, s: parseISODate(ph.start), e: parseISODate(ph.end) }))
                    .filter((ph) => ph.s != null && ph.e != null && ph.e > ph.s);
                  const { placed, laneCount } = layoutPhaseLanes(valid);
                  const rowHeight = laneCount * LANE_HEIGHT + (laneCount - 1) * LANE_GAP;
                  return (
                    <FragmentRow key={p.id} name={p.name || "Untitled"}>
                      <div className="relative rounded bg-gray-50" style={{ height: rowHeight }}>
                        {placed.map((ph) => {
                          const left = clampPct((ph.s - min) / span);
                          const width = clampPct((ph.e - min) / span) - left;
                          return (
                            <div key={ph.idx} title={`${ph.name || "Phase"}: ${formatDateLabel(ph.startRaw)} – ${formatDateLabel(ph.endRaw)}`}
                              className="absolute rounded-sm"
                              style={{ left: `${left}%`, width: `${width}%`, top: ph.lane * (LANE_HEIGHT + LANE_GAP), height: LANE_HEIGHT, background: PHASE_PALETTE[ph.idx % PHASE_PALETTE.length] }} />
                          );
                        })}
                      </div>
                    </FragmentRow>
                  );
                })}
              </div>
              </div>
            </div>
          );
        })()
      )}
    </div>
  );
}
function FragmentRow({ name, children }) {
  return (
    <>
      <div className="text-xs text-gray-600 truncate pr-2">{name}</div>
      {children}
    </>
  );
}

/* ---------- project map (home page) ---------- */
function buildMapPopup(p, setView) {
  const node = document.createElement("div");
  node.style.fontFamily = "'Segoe UI Light','Segoe UI',system-ui,sans-serif";
  node.style.minWidth = "150px";

  const title = document.createElement("div");
  title.textContent = p.name || "Untitled";
  title.style.fontFamily = "'Segoe UI Semibold','Segoe UI',system-ui,sans-serif";
  title.style.fontWeight = "600";
  title.style.fontSize = "13px";
  title.style.marginBottom = "6px";
  node.appendChild(title);

  const lights = document.createElement("div");
  lights.style.display = "flex";
  lights.style.gap = "8px";
  lights.style.marginBottom = "8px";
  [["Program", p.health], ["Budget", p.budgetHealth], ["Risk", p.riskHealth]].forEach(([label, value]) => {
    const item = document.createElement("span");
    item.title = `${label} — ${RAG[value].label}`;
    item.style.display = "inline-flex";
    item.style.alignItems = "center";
    item.style.gap = "4px";
    item.style.fontSize = "10px";
    item.style.color = "#6B7280";
    const dot = document.createElement("span");
    dot.style.width = "8px";
    dot.style.height = "8px";
    dot.style.borderRadius = "50%";
    dot.style.display = "inline-block";
    dot.style.background = RAG[value].dot;
    item.appendChild(dot);
    item.appendChild(document.createTextNode(label));
    lights.appendChild(item);
  });
  node.appendChild(lights);

  const btn = document.createElement("button");
  btn.textContent = "Open project";
  btn.style.background = ACCENT;
  btn.style.color = "#000";
  btn.style.fontFamily = "'Segoe UI Semibold','Segoe UI',system-ui,sans-serif";
  btn.style.fontWeight = "600";
  btn.style.fontSize = "12px";
  btn.style.padding = "4px 10px";
  btn.style.borderRadius = "4px";
  btn.style.border = "none";
  btn.style.cursor = "pointer";
  btn.onclick = () => setView(p.id);
  node.appendChild(btn);

  return node;
}

const AU_CENTER = [133.7751, -25.2744]; // shared with LocationField's geocoding proximity bias

function ProjectMap({ projects, setView }) {
  const mapRef = useRef(null);
  const markersRef = useRef([]);
  const located = projects.filter((p) => Number.isFinite(p.lat) && Number.isFinite(p.lng));
  const signature = located.map((p) => `${p.id}:${p.lat}:${p.lng}:${p.health}:${p.budgetHealth}:${p.riskHealth}:${p.name}`).join("|");

  // Stable ref callback (empty deps) so React doesn't tear the map down and
  // recreate it on every re-render — only when the container actually mounts/unmounts.
  const initMap = useCallback((node) => {
    if (node) {
      if (mapRef.current) return;
      mapRef.current = new mapboxgl.Map({
        container: node,
        style: "mapbox://styles/mapbox/light-v11",
        center: AU_CENTER, // camera is repositioned by the marker effect below once data is in
        zoom: 3,
      });
    } else if (mapRef.current) {
      mapRef.current.remove();
      mapRef.current = null;
    }
  }, []);

  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;

    // Group projects sitting on (near enough) the same spot — ~4 decimal places is
    // roughly 30m — so their markers can fan out instead of stacking on top of each other.
    const groups = new Map();
    located.forEach((p) => {
      const key = `${p.lat.toFixed(4)}:${p.lng.toFixed(4)}`;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(p);
    });
    const fanRadius = 14;

    markersRef.current.forEach((m) => m.remove());
    markersRef.current = located.map((p) => {
      const group = groups.get(`${p.lat.toFixed(4)}:${p.lng.toFixed(4)}`);
      let offset = [0, 0];
      if (group.length > 1) {
        const angle = (2 * Math.PI * group.indexOf(p)) / group.length;
        offset = [Math.round(fanRadius * Math.cos(angle)), Math.round(fanRadius * Math.sin(angle))];
      }

      const el = document.createElement("div");
      el.style.width = "16px";
      el.style.height = "16px";
      el.style.borderRadius = "50%";
      el.style.border = "2px solid #fff";
      el.style.boxShadow = "0 1px 3px rgba(0,0,0,0.35)";
      el.style.background = RAG[p.health].dot;
      el.style.cursor = "pointer";
      const popup = new mapboxgl.Popup({ offset: 14, maxWidth: "220px" }).setDOMContent(buildMapPopup(p, setView));
      return new mapboxgl.Marker({ element: el, offset }).setLngLat([p.lng, p.lat]).setPopup(popup).addTo(map);
    });

    if (located.length === 1) {
      map.jumpTo({ center: [located[0].lng, located[0].lat], zoom: 12 });
    } else if (located.length > 1) {
      const bounds = new mapboxgl.LngLatBounds();
      located.forEach((p) => bounds.extend([p.lng, p.lat]));
      map.fitBounds(bounds, { padding: 40, maxZoom: 14 });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [signature]);

  return (
    <div className="mt-5 rounded-lg border border-gray-200 bg-white p-4">
      <div className="xb-head text-[11px] uppercase tracking-wide text-gray-400 mb-2">Project locations</div>
      {!mapboxgl.accessToken ? (
        <p className="text-xs text-gray-300">Set VITE_MAPBOX_TOKEN to enable the map.</p>
      ) : located.length === 0 ? (
        <p className="text-xs text-gray-300">Add coordinates on the project pages to see them mapped here.</p>
      ) : (
        <div ref={initMap} className="rounded-lg overflow-hidden" style={{ height: 280 }} />
      )}
    </div>
  );
}

// Builds a Mapbox Static Images API URL for the print report — one coloured pin per
// located project. Using `auto` bounds for multiple pins, specific zoom for one.
function buildStaticMapUrl(located) {
  const token = mapboxgl.accessToken;
  if (!token || located.length === 0) return null;
  const pins = located
    .map((p) => `pin-s+${(RAG[p.health]?.dot ?? "#9CA3AF").slice(1)}(${p.lng.toFixed(5)},${p.lat.toFixed(5)})`)
    .join(",");
  const viewport =
    located.length === 1
      ? `${located[0].lng.toFixed(5)},${located[0].lat.toFixed(5)},13,0`
      : "auto";
  return `https://api.mapbox.com/styles/v1/mapbox/light-v11/static/${pins}/${viewport}/800x400@2x?access_token=${token}&padding=60`;
}

/* ---------- location (address search, project page) ---------- */
// Mapbox Geocoding API — same public token as the map above, biased to Australia so
// local addresses rank first. Stores lat/lng (source of truth for markers) + the chosen
// place name; raw coordinates are never shown to the user.
function LocationField({ lat, lng, address, onChange }) {
  const hasLocation = Number.isFinite(lat) && Number.isFinite(lng);
  const [editing, setEditing] = useState(!hasLocation);
  const [query, setQuery] = useState("");
  const [suggestions, setSuggestions] = useState([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [open, setOpen] = useState(false);

  useEffect(() => {
    if (!editing || query.trim().length < 3) { setSuggestions([]); setOpen(false); return; }
    let cancelled = false;
    const t = setTimeout(() => {
      setLoading(true);
      setError("");
      const url = `https://api.mapbox.com/geocoding/v5/mapbox.places/${encodeURIComponent(query)}.json`
        + `?access_token=${mapboxgl.accessToken}&country=AU&proximity=${AU_CENTER[0]},${AU_CENTER[1]}&limit=5`;
      fetch(url)
        .then((res) => { if (!res.ok) throw new Error("Search failed"); return res.json(); })
        .then((data) => { if (!cancelled) { setSuggestions(data.features ?? []); setOpen(true); } })
        .catch(() => { if (!cancelled) { setError("Couldn't search right now."); setSuggestions([]); setOpen(true); } })
        .finally(() => { if (!cancelled) setLoading(false); });
    }, 300);
    return () => { cancelled = true; clearTimeout(t); };
  }, [query, editing]);

  const pick = (feature) => {
    const [flng, flat] = feature.center;
    onChange({ lat: flat, lng: flng, address: feature.place_name });
    setEditing(false);
    setQuery("");
    setSuggestions([]);
    setOpen(false);
  };

  const clear = () => {
    onChange({ lat: null, lng: null, address: null });
    setEditing(true);
    setQuery("");
  };

  if (!mapboxgl.accessToken) {
    return <p className="text-xs text-gray-300">Set VITE_MAPBOX_TOKEN to enable address search.</p>;
  }

  if (!editing) {
    return (
      <div className="flex items-center gap-1.5 text-xs">
        <span className="flex-1 truncate text-gray-700">{address || "Location set"}</span>
        <button onClick={() => setEditing(true)} className="text-gray-400 hover:text-black shrink-0">Change</button>
        <button onClick={clear} title="Clear location" className="text-gray-300 hover:text-red-500 shrink-0"><X size={13} /></button>
      </div>
    );
  }

  return (
    <div className="relative">
      <div className="flex items-center gap-1.5">
        <input type="text" value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search address…"
          onFocus={() => suggestions.length > 0 && setOpen(true)}
          onBlur={() => setTimeout(() => setOpen(false), 150)}
          className="w-full rounded border border-gray-200 px-1.5 py-1 text-xs outline-none" />
        {hasLocation && (
          <button onClick={() => { setEditing(false); setQuery(""); }} title="Cancel" className="text-gray-300 hover:text-gray-600 shrink-0"><X size={13} /></button>
        )}
      </div>
      {open && (
        <div className="absolute z-10 mt-1 w-full rounded border border-gray-200 bg-white shadow-lg text-xs max-h-48 overflow-auto">
          {loading && <div className="px-2 py-1.5 text-gray-400">Searching…</div>}
          {!loading && error && <div className="px-2 py-1.5 text-red-500">{error}</div>}
          {!loading && !error && suggestions.length === 0 && <div className="px-2 py-1.5 text-gray-300">No matches.</div>}
          {!loading && suggestions.map((f) => (
            <button key={f.id} onMouseDown={(e) => e.preventDefault()} onClick={() => pick(f)}
              className="block w-full text-left px-2 py-1.5 hover:bg-gray-50 truncate">{f.place_name}</button>
          ))}
        </div>
      )}
    </div>
  );
}

/* ---------- project error boundary ---------- */
class ProjectErrorBoundary extends Component {
  constructor(props) { super(props); this.state = { error: null }; }
  static getDerivedStateFromError(e) { return { error: e }; }
  render() {
    if (this.state.error) {
      return (
        <div className="flex flex-col items-center justify-center h-64 gap-3 text-sm text-gray-500">
          <AlertTriangle size={24} className="text-red-400" />
          <p className="font-medium text-gray-700">Could not render this project view.</p>
          <p className="text-xs text-gray-400">{this.state.error.message}</p>
          <button onClick={() => this.setState({ error: null })}
            className="mt-1 px-3 py-1 rounded border border-gray-300 text-xs hover:bg-gray-50">
            Try again
          </button>
        </div>
      );
    }
    return this.props.children;
  }
}

/* ---------- project view ---------- */
// Archiving is destructive enough to want named, labelled buttons (not a generic
// window.confirm OK/Cancel) — the one new dialog pattern in this task, kept small
// and self-contained rather than a general-purpose modal system.
function ArchiveConfirmDialog({ projectName, onCancel, onConfirm }) {
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/30 px-4">
      <div className="w-full max-w-sm rounded-lg bg-white p-5 shadow-xl">
        <p className="text-sm text-gray-700">
          Archive <span className="xb-head text-black">{projectName || "this project"}</span>? It will be hidden
          from the dashboard, program review and PDF exports. Its actions, registers and samples are kept, and it
          can be restored at any time.
        </p>
        <div className="mt-4 flex justify-end gap-2">
          <button onClick={onCancel} className="rounded border border-gray-200 px-3 py-1.5 text-sm text-gray-600 hover:bg-gray-50">
            Cancel
          </button>
          <button onClick={onConfirm} className="xb-head rounded px-3 py-1.5 text-sm text-black" style={{ background: ACCENT }}>
            Archive
          </button>
        </div>
      </div>
    </div>
  );
}

// Reuses LabeledInput/LabeledDate (defined further down, used by the sample item
// drawer) for its fields rather than inventing another input style, and the same
// white/black/#92D050 fixed-dialog shell as ArchiveConfirmDialog above.
function AddProjectDialog({ onCancel, onAdd }) {
  const [name, setName] = useState("");
  const [startDate, setStartDate] = useState("");
  const [pcDate, setPcDate] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  const handleAdd = async () => {
    if (saving) return;
    setSaving(true);
    setError("");
    try {
      await onAdd({ name, startDate: startDate || null, pcDate: pcDate || null });
      // onAdd closes the dialog on success — nothing left to do here.
    } catch (e) {
      setError(e.message);
      setSaving(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/30 px-4">
      <div className="w-full max-w-sm rounded-lg bg-white p-5 shadow-xl">
        <div className="xb-head text-sm text-black mb-3">Add project</div>
        <div className="space-y-3">
          <LabeledInput label="Project name" value={name} onChange={setName} />
          <div className="grid grid-cols-2 gap-2">
            <LabeledDate label="Start date (optional)" value={startDate} onChange={(v) => setStartDate(v ?? "")} />
            <LabeledDate label="PC date (optional)" value={pcDate} onChange={(v) => setPcDate(v ?? "")} />
          </div>
          <p className="text-[11px] text-gray-400">
            The program's standard phases will be added with blank dates. Everything else can be edited on the project once created.
          </p>
          {error && <p className="text-xs text-red-500">{error}</p>}
        </div>
        <div className="mt-4 flex justify-end gap-2">
          <button onClick={onCancel} disabled={saving}
            className="rounded border border-gray-200 px-3 py-1.5 text-sm text-gray-600 hover:bg-gray-50 disabled:opacity-50">
            Cancel
          </button>
          <button onClick={handleAdd} disabled={saving}
            className="xb-head rounded px-3 py-1.5 text-sm text-black disabled:opacity-50" style={{ background: ACCENT }}>
            {saving ? "Adding…" : "Add project"}
          </button>
        </div>
      </div>
    </div>
  );
}

const MIN_PASSWORD_LEN = 12;

// Voluntary password change for an already-signed-in email/password user — same
// fields/validation/submit as App.jsx's blocking SetPasswordScreen (first-time
// temporary-password flow), but as a non-blocking dialog here since the user
// already has full access and isn't being forced into anything.
function ChangePasswordDialog({ onCancel, onDone }) {
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const submit = async (e) => {
    e.preventDefault();
    setError("");
    if (password.length < MIN_PASSWORD_LEN) { setError(`Password must be at least ${MIN_PASSWORD_LEN} characters.`); return; }
    if (password !== confirm) { setError("Passwords don't match."); return; }
    setBusy(true);
    try {
      const { error: updErr } = await supabase.auth.updateUser({ password });
      if (updErr) {
        setError(/reauthenticat/i.test(updErr.message)
          ? "Please sign out and sign in again, then try changing your password."
          : updErr.message);
        return;
      }
      await db.clearMyPasswordFlag();
      onDone();
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/30 px-4">
      <form onSubmit={submit} className="w-full max-w-sm rounded-lg bg-white p-5 shadow-xl">
        <div className="xb-head text-sm text-black mb-3">Change password</div>
        <label className="block">
          <div className="text-[10px] text-gray-400 mb-0.5">New password</div>
          <input type="password" value={password} onChange={(e) => setPassword(e.target.value)} required
            className="w-full rounded border border-gray-200 px-2 py-1.5 text-sm outline-none focus:ring-1" style={{ outlineColor: ACCENT }} />
        </label>
        <label className="block mt-2">
          <div className="text-[10px] text-gray-400 mb-0.5">Confirm password</div>
          <input type="password" value={confirm} onChange={(e) => setConfirm(e.target.value)} required
            className="w-full rounded border border-gray-200 px-2 py-1.5 text-sm outline-none focus:ring-1" style={{ outlineColor: ACCENT }} />
        </label>
        <p className="mt-1 text-[11px] text-gray-400">At least {MIN_PASSWORD_LEN} characters.</p>
        {error && <p className="mt-2 text-xs text-red-500">{error}</p>}
        <div className="mt-4 flex justify-end gap-2">
          <button type="button" onClick={onCancel} disabled={busy}
            className="rounded border border-gray-200 px-3 py-1.5 text-sm text-gray-600 hover:bg-gray-50 disabled:opacity-50">
            Cancel
          </button>
          <button type="submit" disabled={busy} className="xb-head rounded px-3 py-1.5 text-sm text-black disabled:opacity-50" style={{ background: ACCENT }}>
            {busy ? "Saving…" : "Change password"}
          </button>
        </div>
      </form>
    </div>
  );
}

function ProjectView({ p, program, contacts, addContact, setProject, schedule, notify, reload, isLead, archiveProject, setClientPm, removeClientPm, isAppAdmin, commentColumns, currentUserEmail, addCommentColumn, setCommentColumn, moveCommentColumn, listArchivedActions }) {
  const [showArchiveConfirm, setShowArchiveConfirm] = useState(false);
  const Tr = TREND[p.trend] ?? TREND.flat, rag = RAG[p.health] ?? RAG.green;

  const setAction = (id, patch) => {
    setProject(p.id, { actions: p.actions.map((a) => (a.id === id ? { ...a, ...patch } : a)) });
    schedule(`action:${id}`, patch, (merged) => {
      db.updateAction(id, merged).catch((e) => { notify(e.message); reload(); });
    });
  };
  const addAction = async () => {
    try {
      const row = await db.insertAction(p.id);
      setProject(p.id, { actions: [...p.actions, row] });
    } catch (e) { notify(e.message); }
  };
  const removeAction = async (id) => {
    schedule.cancel(`action:${id}`);
    setProject(p.id, { actions: p.actions.filter((a) => a.id !== id) });
    try { await db.deleteAction(id); } catch (e) { notify(e.message); reload(); }
  };

  // A-1: not debounced and not scheduled through `schedule` — a comment commits
  // once (on blur/Ctrl+Enter, already change-gated by CommentCell), never per
  // keystroke, so there's no pending-write race to coalesce or cancel.
  const addComment = async (actionId, columnId, body, authorName) => {
    try {
      const comment = await db.addActionComment(actionId, columnId, body, authorName);
      setProject(p.id, {
        actions: p.actions.map((a) => (a.id === actionId ? { ...a, comments: { ...a.comments, [columnId]: comment } } : a)),
      });
    } catch (e) {
      notify(e.message);
      throw e; // rethrown so CommentCell knows not to treat the draft as committed
    }
  };
  const removeComment = async (commentId, deleterName) => {
    try {
      await db.softDeleteActionComment(commentId, deleterName);
      await reload(); // simplest correct way to fall back to the prior entry without reimplementing history selection client-side
    } catch (e) { notify(e.message); }
  };

  const setRow = (key, id, patch) => {
    setProject(p.id, { [key]: p[key].map((r) => (r.id === id ? { ...r, ...patch } : r)) });
    schedule(`${key}:${id}`, patch, (merged) => {
      db.updateRegisterItem(id, merged).catch((e) => { notify(e.message); reload(); });
    });
  };
  const addRow = async (key) => {
    try {
      const row = await db.insertRegisterItem(p.id, key === "milestones" ? "milestone" : "decision", p[key].length);
      setProject(p.id, { [key]: [...p[key], row] });
    } catch (e) { notify(e.message); }
  };
  const moveRow = (key, id, dir) => {
    const list = p[key];
    const idx = list.findIndex((r) => r.id === id);
    const targetIdx = idx + dir;
    if (idx === -1 || targetIdx < 0 || targetIdx >= list.length) return;
    const a = list[idx], b = list[targetIdx];
    setProject(p.id, { [key]: moveItem(list, id, dir) });
    // `sort` isn't carried in the in-memory shape, but swapping the two rows'
    // sort values to their new positions is enough to persist the new order.
    db.updateRegisterItem(a.id, { sort: targetIdx }).catch((e) => { notify(e.message); reload(); });
    db.updateRegisterItem(b.id, { sort: idx }).catch((e) => { notify(e.message); reload(); });
  };
  const removeRow = async (key, id) => {
    schedule.cancel(`${key}:${id}`);
    setProject(p.id, { [key]: p[key].filter((r) => r.id !== id) });
    try { await db.deleteRegisterItem(id); } catch (e) { notify(e.message); reload(); }
  };

  const groups = [
    { key: "new", label: "New this week", color: "#4F7A1F", rows: p.actions.filter((a) => !a.closed && a.status === "new") },
    { key: "carried", label: "Carried over", color: "#B45309", rows: p.actions.filter((a) => !a.closed && a.status === "carried") },
    { key: "closed", label: "Closed this week", color: "#9CA3AF", rows: p.actions.filter((a) => a.closed) },
  ];
  // A-1: leads/admins only. Existing 4 sections get fixed widths; each active
  // comment column gets a fixed width too — a variable column count can't
  // live in a fixed-fraction grid-cols-12, so this switches to an explicit
  // column template, wrapped in a horizontally-scrolling container.
  const [showManageColumns, setShowManageColumns] = useState(false);
  const [showArchive, setShowArchive] = useState(false);
  const canManageComments = isLead || isAppAdmin;
  const activeColumns = (commentColumns ?? []).filter((c) => !c.archived);
  const gridTemplate = `minmax(280px,1fr) 140px 120px 110px ${activeColumns.map(() => "220px").join(" ")}`;

  return (
    <div className="max-w-5xl">
      <div className="flex flex-wrap items-start gap-3">
        <AutoText value={p.name} onChange={(v) => setProject(p.id, { name: v })} placeholder="Project name" className="xb-head text-2xl tracking-tight min-w-0" submitOnEnter={true} />
        <Inp value={p.phase} onChange={(v) => setProject(p.id, { phase: v })} placeholder="current phase" className="w-32 text-sm" />
        {isLead && (
          <button onClick={() => setShowArchiveConfirm(true)}
            className="ml-auto rounded border border-gray-200 px-2.5 py-1 text-xs text-gray-500 hover:border-red-200 hover:text-red-600 hover:bg-red-50">
            Archive project
          </button>
        )}
      </div>
      <Inp value={p.projectNumber} onChange={(v) => setProject(p.id, { projectNumber: v })} placeholder="Project number" className="mt-1 block w-48 text-sm" />

      {showArchiveConfirm && (
        <ArchiveConfirmDialog projectName={p.name} onCancel={() => setShowArchiveConfirm(false)}
          onConfirm={async () => { setShowArchiveConfirm(false); await archiveProject(p.id); }} />
      )}

      <div className="mt-5 grid grid-cols-2 lg:grid-cols-4 gap-3">
        <Card label="Overall Health">
          <button onClick={() => setProject(p.id, { health: RAG_ORDER[(RAG_ORDER.indexOf(p.health) + 1) % 3] })}
            className="xb-head rounded px-2.5 py-1 text-sm" style={{ background: rag.bg, color: rag.fg }}>{rag.label}</button>
        </Card>
        <Card label="Trend vs last week">
          <button onClick={() => setProject(p.id, { trend: TREND_ORDER[(TREND_ORDER.indexOf(p.trend) + 1) % 3] })}
            className="xb-head flex items-center gap-1.5 text-sm" style={{ color: TREND_COLOR[p.trend] }}>
            <Tr size={18} /> {p.trend === "up" ? "Improving" : p.trend === "flat" ? "Holding" : "Slipping"}
          </button>
        </Card>
        <Card label="Program Status"><AutoText value={p.variance} onChange={(v) => setProject(p.id, { variance: v })} placeholder="On program / N wks" className="xb-head text-sm" submitOnEnter={false} /></Card>
        <Card label="Next milestone">
          <div className="text-sm">
            <AutoText value={p.nextMilestone} onChange={(v) => setProject(p.id, { nextMilestone: v })} placeholder="item" className="xb-head" submitOnEnter={false} />
            <Inp value={p.nextDate} onChange={(v) => setProject(p.id, { nextDate: v })} placeholder="DD Mon" className="text-xs text-gray-500 w-full" />
          </div>
        </Card>
      </div>

      <div className="mt-3 grid grid-cols-1 lg:grid-cols-4 gap-3">
        <Card label="Design status">
          <select value={p.contractType ?? ""} onChange={(e) => {
              const contractType = e.target.value || null;
              // Keep the current stage if it's still valid under the new contract type's
              // sequence (several codes are shared between types); only clear it if not.
              const designStatus = stagesFor(contractType).includes(p.designStatus) ? p.designStatus : null;
              setProject(p.id, { contractType, designStatus });
            }}
            className="mb-2 w-full rounded border border-gray-200 bg-white px-1.5 py-1 text-xs text-gray-600 outline-none">
            <option value="">Select contract type…</option>
            {Object.keys(CONTRACT_STAGES).map((key) => <option key={key} value={key}>{CONTRACT_TYPE_LABELS[key]}</option>)}
          </select>
          <DesignStepper value={p.designStatus} stages={stagesFor(p.contractType)} onChange={(v) => setProject(p.id, { designStatus: v })} />
        </Card>
        <Card label="Budget">
          <div className="flex items-center gap-2 text-sm">
            <BudgetInput
              value={p.budgetAmount} budgetTbc={p.budgetTbc} allowTbc={program.allowTbcValue}
              onCommit={(v) => setProject(p.id, { budgetAmount: v })}
              onToggleTbc={(on) => setProject(p.id, on ? { budgetTbc: true, budgetAmount: null } : { budgetTbc: false })}
              inputClassName="xb-head w-32"
            />
            <LightDot value={p.budgetHealth} title="Budget" onClick={() => setProject(p.id, { budgetHealth: cycleHealth(p.budgetHealth) })} />
          </div>
        </Card>
        <Card label="Location">
          <LocationField lat={p.lat} lng={p.lng} address={p.address} onChange={(loc) => setProject(p.id, loc)} />
        </Card>
        <Card label="Client PM">
          <ClientPmField
            contact={p.clientPm} contacts={contacts}
            onAssign={(c) => setClientPm(p.id, c)}
            onUnassign={() => removeClientPm(p.id)}
            onCreateContact={addContact}
          />
          {p.clientPm?.organisation && <div className="mt-0.5 text-xs text-gray-400 truncate">{p.clientPm.organisation}</div>}
        </Card>
      </div>

      <ConstructionTimeline p={p} setProject={setProject} />
      <PhaseEditor p={p} setProject={setProject} />

      <KeyRisksBlock p={p} setProject={setProject} />

      <ApprovalsBlock p={p} setProject={setProject} />

      <section className="mt-6">
        <div className="flex items-center justify-between mb-2">
          <h2 className="xb-head text-sm text-gray-700 flex items-center gap-2"><ListChecks size={15} /> Actions &amp; decisions</h2>
          <div className="flex items-center gap-2">
            {canManageComments && (
              <>
                <button onClick={() => setShowArchive(true)} className="flex items-center gap-1 rounded border border-gray-200 px-2 py-1 text-xs text-gray-600 hover:bg-gray-50"><Archive size={13} /> Archived actions</button>
                <button onClick={() => setShowManageColumns(true)} className="flex items-center gap-1 rounded border border-gray-200 px-2 py-1 text-xs text-gray-600 hover:bg-gray-50"><Settings size={13} /> Manage comment columns</button>
              </>
            )}
            <button onClick={addAction} className="flex items-center gap-1 rounded border border-gray-200 px-2 py-1 text-xs text-gray-600 hover:bg-gray-50"><Plus size={13} /> Add action</button>
          </div>
        </div>
        <div className="overflow-x-auto rounded-lg border border-gray-200 bg-white">
          <div style={{ minWidth: "fit-content" }}>
            <div className="xb-head grid gap-2 bg-gray-50 px-3 py-2 text-[11px] uppercase tracking-wide text-gray-400 border-b border-gray-100" style={{ gridTemplateColumns: gridTemplate }}>
              <div>Action / decision</div><div>Owner</div><div>Due</div><div className="text-right pr-1">Status</div>
              {activeColumns.map((c) => <div key={c.id} className="truncate">{c.label}</div>)}
            </div>
            {groups.map((g) => (
              <div key={g.key}>
                <div className="xb-head px-3 py-1.5 text-[11px] bg-gray-50/60" style={{ color: g.color }}>{g.label} · {g.rows.length}</div>
                {g.rows.length === 0 && <div className="px-3 py-2 text-xs text-gray-300">—</div>}
                {g.rows.map((a) => (
                  <ActionRow key={a.id} a={a} contacts={contacts} addContact={addContact} setAction={setAction} removeAction={removeAction}
                    commentColumns={activeColumns} gridTemplate={gridTemplate} canManageComments={canManageComments}
                    currentUserEmail={currentUserEmail} addComment={addComment} removeComment={removeComment} />
                ))}
              </div>
            ))}
          </div>
        </div>
        <p className="mt-1.5 text-xs text-gray-400">Open actions carry forward on "Roll to next week"; closed ones drop off.</p>
      </section>
      {showManageColumns && (
        <ManageCommentColumnsDialog columns={commentColumns ?? []} onAdd={addCommentColumn} onChange={setCommentColumn} onMove={moveCommentColumn} onClose={() => setShowManageColumns(false)} />
      )}
      {showArchive && <ArchivedActionsDialog load={listArchivedActions} onClose={() => setShowArchive(false)} />}

      <div className="mt-6 grid grid-cols-1 lg:grid-cols-2 gap-4">
        <CodeList title="Milestones" rows={p.milestones} dateInputType="date" onChange={(id, patch) => setRow("milestones", id, patch)} onAdd={() => addRow("milestones")} onRemove={(id) => removeRow("milestones", id)} onMove={(id, dir) => moveRow("milestones", id, dir)} />
        <CodeList title="Key decisions" rows={p.decisions} onChange={(id, patch) => setRow("decisions", id, patch)} onAdd={() => addRow("decisions")} onRemove={(id) => removeRow("decisions", id)} onMove={(id, dir) => moveRow("decisions", id, dir)} />
      </div>
    </div>
  );
}

/* ---------- action register row: owner assignment, due date, external note ---------- */
// One action row plus its optional expanded external-note panel. Pulled out of the
// register's .map() into its own component so noteOpen (and OwnerField's/DueField's
// own open state) can be real per-row useState — hooks can't safely live inside a
// bare .map() callback since the number of rows varies render to render.
function ActionRow({ a, contacts, addContact, setAction, removeAction, commentColumns, gridTemplate, canManageComments, currentUserEmail, addComment, removeComment }) {
  const [noteOpen, setNoteOpen] = useState(false);
  const assignedContact = a.assigneeId ? contacts.find((c) => c.id === a.assigneeId) : null;
  const isExternalAssignee = assignedContact?.isExternal === true;

  return (
    <div className="border-t border-gray-50 group">
      <div className="grid gap-2 items-start px-3 py-2 text-sm" style={{ gridTemplateColumns: gridTemplate }}>
        <div className={`min-w-0 ${a.closed ? "line-through text-gray-400" : ""}`}>
          <AutoText value={a.text} onChange={(v) => setAction(a.id, { text: v })} placeholder="describe action or decision" submitOnEnter={false} />
        </div>
        <div className="text-gray-600">
          <OwnerField
            value={a.owner} assigneeId={a.assigneeId} contacts={contacts}
            onOwnerChange={(v) => setAction(a.id, { owner: v })}
            onAssign={(c) => setAction(a.id, { assigneeId: c.id, owner: c.name })}
            onUnassign={() => setAction(a.id, { assigneeId: null })}
            onCreateContact={addContact}
          />
        </div>
        <div className="text-gray-600">
          <DueField due={a.due} dueDate={a.dueDate}
            onDueChange={(v) => setAction(a.id, { due: v })}
            onDueDateChange={(v) => setAction(a.id, { dueDate: v })} />
        </div>
        <div className="flex items-center justify-end gap-1">
          {isExternalAssignee && (
            <button onClick={() => setNoteOpen((v) => !v)} title="External note"
              className="rounded p-1" style={noteOpen || a.externalNote ? { color: "#B45309", background: "#FEF3E2" } : { color: "#cbd5e1" }}>
              <MessageSquareText size={14} />
            </button>
          )}
          <button onClick={() => setAction(a.id, { closed: !a.closed })} title={a.closed ? "Reopen" : "Mark closed"}
            className="rounded p-1" style={a.closed ? { color: "#4F7A1F", background: "#EAF6DA" } : { color: "#cbd5e1" }}><Check size={14} /></button>
          <button onClick={() => removeAction(a.id)} title="Remove" className="rounded p-1 text-gray-300 hover:text-red-500 hover:bg-red-50 opacity-0 group-hover:opacity-100"><X size={14} /></button>
        </div>
        {commentColumns.map((col) => (
          <CommentCell key={col.id} action={a} column={col} canManage={canManageComments}
            currentUserEmail={currentUserEmail} addComment={addComment} removeComment={removeComment} />
        ))}
      </div>
      {isExternalAssignee && noteOpen && (
        <div className="mx-3 mb-2 rounded border p-2.5 text-xs" style={{ borderColor: "#FDE9C8", background: "#FFFBF3" }}>
          <div className="xb-head text-[10px] uppercase tracking-wide mb-1.5" style={{ color: "#B45309" }}>
            External note — this is what {assignedContact?.name || "this contact"} sees outside XBURO
          </div>
          <div className="mb-1.5">
            <div className="text-[10px] uppercase tracking-wide text-gray-400">Action (internal — for reference while you paraphrase)</div>
            <p className="text-gray-500 mt-0.5">{a.text || "—"}</p>
          </div>
          <textarea value={a.externalNote} onChange={(e) => setAction(a.id, { externalNote: e.target.value })}
            placeholder="Plain, external-facing wording for the reminder email…" rows={2}
            className="w-full rounded border border-gray-200 bg-white px-2 py-1.5 text-xs outline-none focus:ring-1" style={{ outlineColor: ACCENT }} />
        </div>
      )}
    </div>
  );
}

// DD Mon YYYY HH:mm — distinct from formatDateLabel (day+month only, used for
// milestone/phase dates elsewhere), since a comment's timestamp also needs the
// year and time-of-day to disambiguate history entries from different days.
function formatCommentTimestamp(iso) {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return d.toLocaleString(undefined, { day: "2-digit", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" });
}

/* ---------- A-1: comment columns (current value + history) ---------- */

// Local draft, committed on blur/Ctrl+Enter only if it actually changed —
// deliberately NOT wired into the 400ms per-keystroke debouncer every other
// field on this row uses (see ProjectView.addComment).
function CommentCell({ action, column, canManage, currentUserEmail, addComment, removeComment }) {
  const current = action.comments[column.id];
  const [draft, setDraft] = useState(current?.body ?? "");
  const [saving, setSaving] = useState(false);
  const [showHistory, setShowHistory] = useState(false);
  const committedRef = useRef(current?.body ?? "");

  // Pick up another user's newer comment (arriving via reload) as long as we
  // don't have an unsaved edit of our own sitting in the box.
  useEffect(() => {
    if (draft === committedRef.current) {
      committedRef.current = current?.body ?? "";
      setDraft(current?.body ?? "");
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [current?.body]);

  async function commit() {
    const { shouldCommit, trimmed } = resolveCommentCommit(draft, committedRef.current);
    if (!shouldCommit) { if (!draft.trim()) setDraft(committedRef.current); return; }
    setSaving(true);
    try {
      await addComment(action.id, column.id, trimmed, currentUserEmail);
      committedRef.current = trimmed;
    } catch {
      // addComment already surfaced the error via notify(); keep the draft so nothing typed is lost.
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="min-w-0">
      <AutoText value={draft} onChange={setDraft} placeholder="Add comment…" submitOnEnter={false}
        onBlur={commit} onKeyDown={(e) => { if ((e.ctrlKey || e.metaKey) && e.key === "Enter") { e.preventDefault(); e.target.blur(); } }} />
      <div className="mt-0.5 flex items-center gap-1 text-[10px] text-gray-400">
        <span className="truncate">{saving ? "Saving…" : current ? `${current.authorName} · ${formatCommentTimestamp(current.createdAt)}` : ""}</span>
        <button onClick={() => setShowHistory(true)} title="Comment history" className="ml-auto shrink-0 text-gray-300 hover:text-gray-600"><Clock size={11} /></button>
      </div>
      {showHistory && (
        <CommentHistoryPopover actionId={action.id} columnId={column.id} canManage={canManage} currentUserEmail={currentUserEmail} removeComment={removeComment} onClose={() => setShowHistory(false)} />
      )}
    </div>
  );
}

function CommentHistoryPopover({ actionId, columnId, canManage, currentUserEmail, removeComment, onClose }) {
  const [entries, setEntries] = useState(null); // null = loading
  const [error, setError] = useState("");

  const load = () => {
    db.listActionCommentHistory(actionId, columnId).then(setEntries).catch((e) => setError(e.message));
  };
  useEffect(load, [actionId, columnId]);

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/20 px-4" onClick={onClose}>
      <div className="w-full max-w-md rounded-lg bg-white p-4 shadow-xl max-h-[70vh] overflow-y-auto" onClick={(e) => e.stopPropagation()}>
        <div className="mb-2 flex items-center justify-between">
          <span className="xb-head text-sm text-black">Comment history</span>
          <button onClick={onClose} className="text-gray-400 hover:text-gray-700"><X size={16} /></button>
        </div>
        {error && <p className="text-xs text-red-500">{error}</p>}
        {entries === null ? (
          <p className="text-xs text-gray-400">Loading…</p>
        ) : entries.length === 0 ? (
          <p className="text-xs text-gray-300">No history yet.</p>
        ) : (
          <div className="space-y-2">
            {entries.map((entry) => (
              <div key={entry.id} className="rounded border border-gray-100 p-2 text-xs">
                <div className="mb-1 flex items-center justify-between text-gray-400">
                  <span>{entry.authorName} · {formatCommentTimestamp(entry.createdAt)}</span>
                  {canManage && !entry.deletedAt && (
                    <button onClick={async () => { await removeComment(entry.id, currentUserEmail); load(); }} title="Remove" className="text-gray-300 hover:text-red-500"><Trash2 size={12} /></button>
                  )}
                </div>
                {entry.deletedAt ? (
                  <p className="italic text-gray-400">Comment removed by {entry.deletedByName || "an admin"}</p>
                ) : (
                  <p className="whitespace-pre-wrap text-gray-700">{entry.body}</p>
                )}
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

// Leads/admins only: add, rename, reorder, archive, and set visible_to/editable_by
// for a program's comment columns. Archived columns hide from the Actions table
// but keep their history (never deleted).
function ManageCommentColumnsDialog({ columns, onAdd, onChange, onMove, onClose }) {
  const [newLabel, setNewLabel] = useState("");
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/30 px-4">
      <div className="w-full max-w-lg rounded-lg bg-white p-5 shadow-xl max-h-[80vh] overflow-y-auto">
        <div className="mb-3 flex items-center justify-between">
          <span className="xb-head text-sm text-black">Manage comment columns</span>
          <button onClick={onClose} className="text-gray-400 hover:text-gray-700"><X size={16} /></button>
        </div>
        <div className="space-y-2">
          {columns.map((c, i) => (
            <div key={c.id} className="rounded border border-gray-200 p-2">
              <div className="flex items-center gap-2">
                <Inp value={c.label} onChange={(v) => onChange(c.id, { label: v })} placeholder="Column label" className="flex-1 text-sm" />
                <ReorderButtons onUp={() => onMove(c.id, -1)} onDown={() => onMove(c.id, 1)} canUp={i > 0} canDown={i < columns.length - 1} />
                <button onClick={() => onChange(c.id, { archived: !c.archived })} title={c.archived ? "Unarchive" : "Archive"}
                  className={`rounded px-2 py-1 text-xs ${c.archived ? "text-gray-400" : "text-gray-600"} border border-gray-200 hover:bg-gray-50`}>
                  {c.archived ? "Archived" : "Archive"}
                </button>
              </div>
              <div className="mt-1.5 flex gap-3 text-[11px] text-gray-500">
                <label className="flex items-center gap-1">Visible to
                  <select value={c.visibleTo} onChange={(e) => onChange(c.id, { visibleTo: e.target.value })} className="rounded border border-gray-200 bg-white px-1 py-0.5 text-[11px] outline-none">
                    <option value="internal">Internal</option>
                    <option value="everyone">Everyone</option>
                  </select>
                </label>
                <label className="flex items-center gap-1">Editable by
                  <select value={c.editableBy} onChange={(e) => onChange(c.id, { editableBy: e.target.value })} className="rounded border border-gray-200 bg-white px-1 py-0.5 text-[11px] outline-none">
                    <option value="internal">Internal</option>
                    <option value="external">External</option>
                    <option value="everyone">Everyone</option>
                  </select>
                </label>
              </div>
            </div>
          ))}
          <div className="flex items-center gap-2">
            <Inp value={newLabel} onChange={setNewLabel} placeholder="New column label (e.g. Client comments)" className="flex-1 rounded border border-gray-200 px-2 py-1 text-sm" />
            <button onClick={() => { onAdd(newLabel); setNewLabel(""); }} disabled={!newLabel.trim()}
              className="flex items-center gap-1 rounded border border-gray-200 px-2 py-1 text-xs text-gray-600 hover:bg-gray-50 disabled:opacity-40"><Plus size={13} /> Add</button>
          </div>
        </div>
      </div>
    </div>
  );
}

// Leads/admins only: read-only browse of hard-deleted actions (manual deletes
// and roll_program_week's weekly closed-action purge), each with its full
// comment history as it stood at deletion time.
function ArchivedActionsDialog({ load, onClose }) {
  const [rows, setRows] = useState(null);
  const [error, setError] = useState("");
  const [query, setQuery] = useState("");
  useEffect(() => { load().then(setRows).catch((e) => setError(e.message)); }, [load]);

  const filtered = (rows ?? []).filter((r) => !query.trim() || (r.action.body ?? "").toLowerCase().includes(query.trim().toLowerCase()));

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/30 px-4">
      <div className="w-full max-w-2xl rounded-lg bg-white p-5 shadow-xl max-h-[80vh] overflow-y-auto">
        <div className="mb-3 flex items-center justify-between">
          <span className="xb-head text-sm text-black">Archived actions</span>
          <button onClick={onClose} className="text-gray-400 hover:text-gray-700"><X size={16} /></button>
        </div>
        <input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search archived actions…"
          className="mb-3 w-full rounded border border-gray-200 px-2 py-1 text-sm outline-none" />
        {error && <p className="text-xs text-red-500">{error}</p>}
        {rows === null ? (
          <p className="text-xs text-gray-400">Loading…</p>
        ) : filtered.length === 0 ? (
          <p className="text-xs text-gray-300">No archived actions{query ? " match that search" : ""}.</p>
        ) : (
          <div className="space-y-2">
            {filtered.map((r) => (
              <div key={r.id} className="rounded border border-gray-200 p-2.5 text-xs">
                <div className="flex items-center justify-between text-gray-400">
                  <span>Archived {formatCommentTimestamp(r.archivedAt)} · {r.archivedReason}</span>
                  <span>{ACTION_STATUS_LABELS[r.action.status] ?? r.action.status}</span>
                </div>
                <p className="mt-1 text-sm text-gray-700">{r.action.body || "—"}</p>
                <p className="text-gray-400">{r.action.owner}{r.action.due ? ` · ${r.action.due}` : ""}</p>
                {r.comments.length > 0 && (
                  <div className="mt-1.5 space-y-1 border-t border-gray-100 pt-1.5">
                    {r.comments.map((c) => (
                      <div key={c.id} className="text-gray-500">
                        <span className="text-gray-400">{c.author_name} · {formatCommentTimestamp(c.created_at)}:</span> {c.deleted_at ? <em>removed</em> : c.body}
                      </div>
                    ))}
                  </div>
                )}
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

// Combobox for actions.owner: a free-text field (legacy/unlinked names keep working
// exactly as before) with a contacts dropdown layered on top, shell modeled on
// LocationField's search-and-pick pattern. Picking a contact sets assigneeId and
// overwrites owner with the contact's name in one update; picking "Unassigned" only
// clears assigneeId — owner text is left exactly as it was, per spec.
function OwnerField({ value, assigneeId, contacts, onOwnerChange, onAssign, onUnassign, onCreateContact }) {
  const [open, setOpen] = useState(false);
  const [adding, setAdding] = useState(false);

  const query = value.trim().toLowerCase();
  const matches = query
    ? contacts.filter((c) => c.name.toLowerCase().includes(query) || (c.organisation ?? "").toLowerCase().includes(query))
    : contacts;

  const close = () => { setOpen(false); setAdding(false); };

  return (
    // onBlur (via relatedTarget) rather than LocationField's setTimeout trick: this
    // dropdown can itself contain a focusable sub-form (add-new-contact), so closing
    // has to check whether focus moved *within* the component, not just "did the
    // input lose focus."
    <div className="relative" onBlur={(e) => { if (!e.currentTarget.contains(e.relatedTarget)) close(); }}>
      <input value={value} onChange={(e) => onOwnerChange(e.target.value)} onFocus={() => setOpen(true)} placeholder="owner"
        className="w-full bg-transparent outline-none rounded px-1 -mx-1 focus:bg-gray-100" />
      {open && (
        <div className="absolute z-10 mt-1 w-56 rounded border border-gray-200 bg-white shadow-lg text-xs max-h-56 overflow-auto">
          {adding ? (
            <AddContactMiniForm onCancel={() => setAdding(false)}
              onCreate={async (fields) => { const c = await onCreateContact(fields); onAssign(c); close(); }} />
          ) : (
            <>
              {matches.map((c) => (
                <button key={c.id} type="button" onClick={() => { onAssign(c); close(); }}
                  className="flex w-full items-center justify-between px-2 py-1.5 text-left hover:bg-gray-50">
                  <span className="truncate">{c.name}</span>
                  {c.organisation && <span className="text-gray-400 truncate ml-2 shrink-0">{c.organisation}</span>}
                </button>
              ))}
              {matches.length === 0 && <div className="px-2 py-1.5 text-gray-400">No matching contacts.</div>}
              <button type="button" onClick={() => setAdding(true)}
                className="flex w-full items-center gap-1 px-2 py-1.5 text-left text-gray-600 hover:bg-gray-50 border-t border-gray-100">
                <Plus size={12} /> Add new contact
              </button>
              {assigneeId && (
                <button type="button" onClick={() => { onUnassign(); close(); }}
                  className="w-full px-2 py-1.5 text-left text-gray-400 hover:bg-gray-50 border-t border-gray-100">
                  — Unassigned —
                </button>
              )}
            </>
          )}
        </div>
      )}
    </div>
  );
}

function AddContactMiniForm({ onCancel, onCreate, showOrganisation = false }) {
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [organisation, setOrganisation] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");

  const submit = async (e) => {
    e.preventDefault();
    setBusy(true);
    setErr("");
    try {
      await onCreate({
        name: name.trim(), email: email.trim() || null,
        organisation: showOrganisation ? (organisation.trim() || null) : null,
        isExternal: true, receivesReminders: false,
      });
      // success: the caller assigns + closes this form, which unmounts us — nothing left to do.
    } catch (e) {
      setErr(e.message);
      setBusy(false);
    }
  };

  return (
    <form onSubmit={submit} className="p-2 space-y-1.5">
      <input autoFocus value={name} onChange={(e) => setName(e.target.value)} placeholder="Name" required
        className="w-full rounded border border-gray-200 px-1.5 py-1 outline-none" />
      <input value={email} onChange={(e) => setEmail(e.target.value)} type="email" placeholder="Email (optional)"
        className="w-full rounded border border-gray-200 px-1.5 py-1 outline-none" />
      {showOrganisation && (
        <input value={organisation} onChange={(e) => setOrganisation(e.target.value)} placeholder="Organisation (optional)"
          className="w-full rounded border border-gray-200 px-1.5 py-1 outline-none" />
      )}
      {err && <p className="text-red-500">{err}</p>}
      <div className="flex items-center gap-2 pt-0.5">
        <button type="submit" disabled={busy || !name.trim()} className="xb-head rounded px-2 py-1 text-black disabled:opacity-50" style={{ background: ACCENT }}>
          {busy ? "Adding…" : "Add & assign"}
        </button>
        <button type="button" onClick={onCancel} className="text-gray-400 hover:text-gray-600">Cancel</button>
      </div>
    </form>
  );
}

// Client PM picker — copies OwnerField's combobox pattern (same dropdown markup,
// same onBlur/relatedTarget close trick, same "Add new contact"/"— Unassigned —"
// rows) rather than calling OwnerField itself: OwnerField's value/onOwnerChange
// exist to keep a parallel free-text column in sync with the picked contact, which
// a pure FK assignment like this has no equivalent of. query is local/throwaway —
// nothing is persisted until a contact is actually picked.
function ClientPmField({ contact, contacts, onAssign, onUnassign, onCreateContact }) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [adding, setAdding] = useState(false);

  const q = query.trim().toLowerCase();
  const matches = q
    ? contacts.filter((c) => c.name.toLowerCase().includes(q) || (c.organisation ?? "").toLowerCase().includes(q))
    : contacts;

  const close = () => { setOpen(false); setAdding(false); setQuery(""); };

  return (
    <div className="relative" onBlur={(e) => { if (!e.currentTarget.contains(e.relatedTarget)) close(); }}>
      <input value={open ? query : (contact?.name ?? "")} onChange={(e) => setQuery(e.target.value)}
        onFocus={() => setOpen(true)} placeholder="Unassigned"
        className="w-full bg-transparent outline-none rounded px-1 -mx-1 focus:bg-gray-100" />
      {open && (
        <div className="absolute z-10 mt-1 w-56 rounded border border-gray-200 bg-white shadow-lg text-xs max-h-56 overflow-auto">
          {adding ? (
            <AddContactMiniForm showOrganisation onCancel={() => setAdding(false)}
              onCreate={async (fields) => { const c = await onCreateContact(fields); onAssign(c); close(); }} />
          ) : (
            <>
              {matches.map((c) => (
                <button key={c.id} type="button" onClick={() => { onAssign(c); close(); }}
                  className="flex w-full items-center justify-between px-2 py-1.5 text-left hover:bg-gray-50">
                  <span className="truncate">{c.name}</span>
                  {c.organisation && <span className="text-gray-400 truncate ml-2 shrink-0">{c.organisation}</span>}
                </button>
              ))}
              {matches.length === 0 && <div className="px-2 py-1.5 text-gray-400">No matching contacts.</div>}
              <button type="button" onClick={() => setAdding(true)}
                className="flex w-full items-center gap-1 px-2 py-1.5 text-left text-gray-600 hover:bg-gray-50 border-t border-gray-100">
                <Plus size={12} /> Add new contact
              </button>
              {contact && (
                <button type="button" onClick={() => { onUnassign(); close(); }}
                  className="w-full px-2 py-1.5 text-left text-gray-400 hover:bg-gray-50 border-t border-gray-100">
                  — Unassigned —
                </button>
              )}
            </>
          )}
        </div>
      )}
    </div>
  );
}

// due (free text — "TBC" etc.) stays directly editable exactly as before; due_date is
// an additive picker next to it. formatDateLabel/parseISODate are declared later in
// this file as plain function declarations, which are hoisted, so calling them here
// (textually earlier) is safe.
function DueField({ due, dueDate, onDueChange, onDueDateChange }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="relative" onBlur={(e) => { if (!e.currentTarget.contains(e.relatedTarget)) setOpen(false); }}>
      <div className="flex items-center gap-1">
        <Inp value={due} onChange={onDueChange} placeholder="DD Mon" className="flex-1 min-w-0" />
        <button type="button" onClick={() => setOpen((v) => !v)} title="Pick a date" className="shrink-0 text-gray-300 hover:text-gray-600">
          <CalendarDays size={13} />
        </button>
      </div>
      {dueDate && <div className="text-[10px] text-gray-400 mt-0.5 truncate">{formatDateLabel(dueDate)}</div>}
      {open && (
        <div className="absolute z-10 mt-1 right-0 rounded border border-gray-200 bg-white shadow-lg p-2 text-xs">
          <input type="date" value={dueDate ?? ""} onChange={(e) => onDueDateChange(e.target.value || null)} className="outline-none" />
          {dueDate && <button type="button" onClick={() => onDueDateChange(null)} className="block mt-1 text-gray-400 hover:text-red-500">Clear date</button>}
        </div>
      )}
    </div>
  );
}

/* ---------- team admin ---------- */
function TeamView({ state, programId, currentUserId, notify, isAppAdmin }) {
  const [members, setMembers] = useState(null);
  const [loadErr, setLoadErr] = useState("");
  const [newEmail, setNewEmail] = useState("");
  const [newRole, setNewRole] = useState("pm");
  const [busy, setBusy] = useState(false);
  const [addErr, setAddErr] = useState("");

  const refreshMembers = async () => {
    try {
      setMembers(await db.listProgramMembers(programId));
    } catch (e) {
      setLoadErr(e.message);
    }
  };

  useEffect(() => {
    setMembers(null);
    setLoadErr("");
    refreshMembers();
  }, [programId]);

  if (loadErr) return <div className="max-w-3xl text-sm text-red-500">{loadErr}</div>;
  if (!members) return <div className="text-gray-400 text-sm">Loading team…</div>;

  const isLead = members.find((m) => m.user_id === currentUserId)?.role === "lead";

  const addMember = async (e) => {
    e.preventDefault();
    setBusy(true);
    setAddErr("");
    try {
      await db.addProgramMember(programId, newEmail.trim(), newRole);
      setNewEmail("");
      await refreshMembers();
    } catch (e) {
      setAddErr(e.message);
    } finally {
      setBusy(false);
    }
  };

  const removeMember = async (userId) => {
    if (!window.confirm("Remove this person from the program?")) return;
    try {
      await db.removeProgramMember(programId, userId);
      await refreshMembers();
    } catch (e) { notify(e.message); }
  };

  return (
    <div className="max-w-3xl">
      <h1 className="xb-head text-2xl tracking-tight">Team</h1>
      <p className="text-sm text-gray-500 mt-0.5">Who can see this program, and who can edit each project.</p>

      <div className="mt-5 overflow-hidden rounded-lg border border-gray-200 bg-white">
        <div className="xb-head grid grid-cols-12 gap-2 bg-gray-50 px-3 py-2 text-[11px] uppercase tracking-wide text-gray-400 border-b border-gray-100">
          <div className="col-span-7">Email</div><div className="col-span-3">Role</div><div className="col-span-2 text-right pr-1">{isLead ? "Remove" : ""}</div>
        </div>
        {members.map((m) => (
          <div key={m.user_id} className="grid grid-cols-12 gap-2 items-center px-3 py-2 text-sm border-t border-gray-50">
            <div className="col-span-7">{m.email}{m.user_id === currentUserId && <span className="text-gray-400"> (you)</span>}</div>
            <div className="col-span-3 capitalize text-gray-600">{m.role}</div>
            <div className="col-span-2 text-right">
              {isLead && (
                <button onClick={() => removeMember(m.user_id)} title="Remove" className="rounded p-1 text-gray-300 hover:text-red-500 hover:bg-red-50"><X size={14} /></button>
              )}
            </div>
          </div>
        ))}
        {members.length === 0 && <div className="px-3 py-2 text-xs text-gray-300">No members yet.</div>}
      </div>

      {isLead && (
        <form onSubmit={addMember} className="mt-4 rounded-lg border border-gray-200 bg-white p-4 flex items-end gap-3 flex-wrap">
          <div className="flex-1 min-w-[200px]">
            <div className="xb-head text-[10px] uppercase tracking-wide text-gray-400 mb-1.5">Add by email</div>
            <input value={newEmail} onChange={(e) => setNewEmail(e.target.value)} type="email" required placeholder="name@company.com"
              className="w-full rounded border border-gray-200 px-2 py-1.5 text-sm outline-none focus:ring-1" style={{ outlineColor: ACCENT }} />
          </div>
          <div>
            <div className="xb-head text-[10px] uppercase tracking-wide text-gray-400 mb-1.5">Role</div>
            <select value={newRole} onChange={(e) => setNewRole(e.target.value)}
              className="rounded border border-gray-200 bg-white px-2 py-1.5 text-sm outline-none">
              <option value="pm">PM</option>
              <option value="lead">Lead</option>
            </select>
          </div>
          <button type="submit" disabled={busy || !newEmail} className="xb-head rounded px-3 py-1.5 text-sm text-black disabled:opacity-50" style={{ background: ACCENT }}>
            {busy ? "Adding…" : "Add"}
          </button>
          {addErr && <p className="w-full text-xs text-red-500 mt-1">{addErr}</p>}
        </form>
      )}

      <div className="mt-6">
        <div className="xb-head text-[11px] uppercase tracking-wide text-gray-400 mb-2">Project editors</div>
        <p className="text-xs text-gray-400 mb-3">
          Anyone added here can edit that project — being a program member alone only lets them view it. Program
          leads can edit every project regardless, and any existing editor of a project can grant or revoke others
          on it. Editors are picked from program members with an account — a contact without a login can't be made
          an editor here.
        </p>
        <div className="overflow-hidden rounded-lg border border-gray-200 bg-white">
          {state.projects.map((p) => (
            <ProjectEditorsBlock key={p.id} project={p} isLead={isLead} members={members} currentUserId={currentUserId} notify={notify} isAppAdmin={isAppAdmin} />
          ))}
          {state.projects.length === 0 && <div className="px-3 py-2 text-xs text-gray-300">No projects.</div>}
        </div>
      </div>
    </div>
  );
}

// isLead OR an existing editor of *this* project can grant/revoke on it — matches
// can_edit_project() (0006/0010), not just program-lead status. The list itself stays
// visible to anyone who can see the Team tab at all (list_project_editors only
// requires program membership) — only the add/remove controls are gated, and only as
// a UX nicety: the real gate is the RPCs' own can_edit_project() check, so a rejected
// write (e.g. a stale isLead/editor read) is handled the same way a load error is,
// not assumed to succeed.
function ProjectEditorsBlock({ project, isLead, members, currentUserId, notify, isAppAdmin }) {
  const [editors, setEditors] = useState(null);
  const [loadErr, setLoadErr] = useState("");
  const [selectedUserId, setSelectedUserId] = useState("");
  const [discipline, setDiscipline] = useState("");
  const [allocationPct, setAllocationPct] = useState("");
  const [busy, setBusy] = useState(false);
  const [addErr, setAddErr] = useState("");

  const refresh = async () => {
    try {
      setEditors(await db.listProjectEditors(project.id));
    } catch (e) {
      setLoadErr(e.message);
    }
  };

  useEffect(() => {
    setEditors(null);
    setLoadErr("");
    refresh();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [project.id]);

  const canManage = isLead || (editors ?? []).some((ed) => ed.user_id === currentUserId);

  // Grantable = program members (accounts) not already an editor here. A contact
  // without a login never appears — this picker only ever draws from `members`
  // (list_program_members, which joins auth.users), so there's no control to
  // silently fail or disable; the pool is just correct by construction.
  const grantable = useMemo(() => {
    const editorIds = new Set((editors ?? []).map((ed) => ed.user_id));
    return members.filter((m) => !editorIds.has(m.user_id));
  }, [members, editors]);

  const addEditor = async (e) => {
    e.preventDefault();
    const member = members.find((m) => m.user_id === selectedUserId);
    if (!member) return;
    setBusy(true);
    setAddErr("");
    try {
      await db.addProjectEditor(project.id, member.email, discipline.trim(), allocationPct);
      setSelectedUserId(""); setDiscipline(""); setAllocationPct("");
      await refresh();
    } catch (e) {
      setAddErr(e.message);
    } finally {
      setBusy(false);
    }
  };

  const removeEditor = async (ed) => {
    // A soft, early check ahead of the round-trip — the real guarantee is the RPC's
    // own last-editor guard (0010), which fires regardless of whether this branch
    // ever runs (e.g. a race between two tabs), so a rejection here still surfaces
    // through the normal catch below rather than being assumed impossible.
    if (editors.length === 1) {
      notify("Can't remove the last editor on this project — add another editor first.");
      return;
    }
    const isSelf = ed.user_id === currentUserId;
    const msg = isSelf
      ? `Remove your own edit access to "${project.name || "this project"}"? You won't be able to undo this yourself.`
      : `Remove ${ed.email} as an editor of "${project.name || "this project"}"?`;
    if (!window.confirm(msg)) return;
    try {
      await db.removeProjectEditor(project.id, ed.user_id);
      await refresh();
    } catch (e) { notify(e.message); }
  };

  return (
    <div className="px-3 py-3 border-t border-gray-50 first:border-t-0">
      <div className="xb-head text-sm truncate">{project.name || "Untitled"}</div>
      {loadErr ? (
        <p className="text-xs text-red-500 mt-1">{loadErr}</p>
      ) : !editors ? (
        <p className="text-xs text-gray-400 mt-1">Loading editors…</p>
      ) : (
        <>
          <div className="mt-1.5 space-y-1">
            {editors.map((ed) => (
              <div key={ed.user_id} className="flex items-center justify-between gap-2 rounded bg-gray-50 px-2 py-1 text-xs">
                <span className="text-gray-700 truncate">
                  {ed.email}
                  {ed.user_id === currentUserId && <span className="text-gray-400"> (you)</span>}
                  {ed.discipline && <span className="text-gray-400"> · {ed.discipline}</span>}
                  {ed.allocation_pct != null && <span className="text-gray-400"> · {ed.allocation_pct}%</span>}
                </span>
                {canManage && (
                  <button onClick={() => removeEditor(ed)} title="Remove" className="shrink-0 text-gray-400 hover:text-red-500"><X size={12} /></button>
                )}
              </div>
            ))}
            {editors.length === 0 && <span className="text-xs text-gray-300">No editors yet.</span>}
          </div>

          {canManage ? (
            <form onSubmit={addEditor} className="mt-2 flex items-end gap-2 flex-wrap">
              <div className="flex-1 min-w-[160px]">
                <div className="text-[10px] text-gray-400 mb-0.5">Person</div>
                <select value={selectedUserId} onChange={(e) => setSelectedUserId(e.target.value)} required
                  className="w-full rounded border border-gray-200 bg-white px-2 py-1 text-xs outline-none">
                  <option value="">Select…</option>
                  {grantable.map((m) => <option key={m.user_id} value={m.user_id}>{m.email}</option>)}
                </select>
              </div>
              <div className="min-w-[110px]">
                <div className="text-[10px] text-gray-400 mb-0.5">Discipline</div>
                <input value={discipline} onChange={(e) => setDiscipline(e.target.value)} required placeholder="e.g. Mechanical"
                  className="w-full rounded border border-gray-200 px-2 py-1 text-xs outline-none focus:ring-1" style={{ outlineColor: ACCENT }} />
              </div>
              <div className="min-w-[90px]">
                <div className="text-[10px] text-gray-400 mb-0.5">Allocation %</div>
                <input value={allocationPct} onChange={(e) => setAllocationPct(e.target.value)} type="number" min="0" max="100" placeholder="optional"
                  className="w-full rounded border border-gray-200 px-2 py-1 text-xs outline-none focus:ring-1" style={{ outlineColor: ACCENT }} />
              </div>
              <button type="submit" disabled={busy || !selectedUserId || !discipline.trim()}
                className="xb-head rounded px-2.5 py-1 text-xs text-black disabled:opacity-50" style={{ background: ACCENT }}>
                {busy ? "Adding…" : "Add"}
              </button>
              {grantable.length === 0 && <p className="w-full text-[10px] text-gray-400">Everyone in this program is already an editor of this project.</p>}
              {addErr && (
                <p className="w-full text-xs text-red-500">
                  {addErr}
                  {isAppAdmin && addErr.includes("sign in once first") && " Or invite them from the Access page."}
                </p>
              )}
            </form>
          ) : (
            <p className="mt-1.5 text-[10px] text-gray-400">Only this project's editors (or a program lead) can change who can edit it.</p>
          )}
        </>
      )}
    </div>
  );
}

/* ---------- samples register (stub — nav/data-layer wiring only for now) ---------- */
// Placeholder for the real register/gauge/drawer/discrepancies/weekly-brief/settings
// screen. Deliberately still does real data-layer work (settings bootstrap + item
// fetch) rather than being purely cosmetic, so switching to this tab actually
// exercises getSampleSettings/seedSampleDefaults/listSampleItems end to end before
// any UI is built on top of them.
//
// seededProjects/ensureSampleSeed live in ProgramReviewDashboard (see there for why:
// this component fully remounts on every Overview<->Samples tab switch, so anything
// meant to survive that has to live above it). This component still does a fresh
// getSampleSettings() read on every mount — that's a cheap, harmless round-trip and
// the only way to pick up another user's edits to spec/program revision — but only
// ever calls the seed RPC itself via ensureSampleSeed, which is what actually
// prevents a redundant call.
function SamplesView({ p, notify, schedule, seededProjects, markSeeded, ensureSampleSeed }) {
  const [settings, setSettings] = useState(null);
  const [items, setItems] = useState(null);
  const [leadTimes, setLeadTimes] = useState(null);
  const [triage, setTriage] = useState(null);
  const [loadErr, setLoadErr] = useState("");
  const [seedErr, setSeedErr] = useState("");
  // Which item's edit drawer is open, if any — lives here (not in the table) since
  // opening it from "Add item" needs to follow a freshly-inserted row, and every
  // write needs access to `items`/`schedule`/reload, which the table doesn't own.
  const [drawerItemId, setDrawerItemId] = useState(null);

  useEffect(() => {
    let cancelled = false;
    setSettings(null);
    setItems(null);
    setLeadTimes(null);
    setTriage(null);
    setLoadErr("");
    setSeedErr("");
    (async () => {
      try {
        let s = await db.getSampleSettings(p.id);
        if (s) {
          // A row exists — whether or not we're the ones who find out first, make
          // sure the shared cache knows, so no later mount even considers seeding.
          // A seeded row's spec_revision/program_revision are null by default; that
          // is not a signal to re-seed, only an absent row is.
          if (!seededProjects.has(p.id)) markSeeded((set) => new Set(set).add(p.id));
        } else if (!seededProjects.has(p.id)) {
          try {
            await ensureSampleSeed(p.id);
          } catch (e) {
            // Surface it, but still fall through to loading items/lead times below —
            // an unseeded project should degrade to a readable empty register, not
            // a dead screen.
            if (!cancelled) setSeedErr(e.message);
          }
          s = await db.getSampleSettings(p.id);
        }
        const [rows, leads, triageRows] = await Promise.all([
          db.listSampleItems(p.id), db.listSampleLeadTimes(p.id), db.listSampleDiscrepancyTriage(p.id),
        ]);
        if (!cancelled) { setSettings(s); setItems(rows); setLeadTimes(leads); setTriage(triageRows); }
      } catch (e) {
        if (!cancelled) setLoadErr(e.message);
      }
    })();
    return () => { cancelled = true; };
  }, [p.id, seededProjects, markSeeded, ensureSampleSeed]);

  if (loadErr) return <div className="max-w-3xl text-sm text-red-500">Couldn't load samples: {loadErr}</div>;
  if (!items || !leadTimes || !triage) return <div className="text-gray-400 text-sm">Loading samples…</div>;

  const revLabel = (v) => (v ? v : <span className="text-gray-400">Not recorded</span>);

  // Every visible date on this screen — the gauge, Submit/order, the drawer's
  // derivation chain — comes from v_sample_items_derived, never recalculated here.
  // That means a write that changes any of its inputs (install_start, a duration
  // override) leaves the locally-held item's derived fields stale until the view is
  // re-read, so every successful write below re-fetches the full item list rather
  // than trusting the optimistic patch alone to stay correct.
  const refreshItems = async () => {
    try {
      setItems(await db.listSampleItems(p.id));
    } catch (e) {
      notify(e.message);
    }
  };

  const setItemPatch = (id, patch) => {
    setItems((prev) => prev.map((it) => (it.id === id ? { ...it, ...patch } : it)));
    schedule(`sample-item:${id}`, patch, async (merged) => {
      try {
        await db.upsertSampleItem(p.id, { id, ...merged });
      } catch (e) {
        notify(e.message);
      }
      await refreshItems(); // re-sync derived fields whether the write succeeded or not
    });
  };

  const addItem = async () => {
    try {
      const newId = await db.upsertSampleItem(p.id, {});
      await refreshItems();
      setDrawerItemId(newId);
    } catch (e) {
      notify(e.message);
    }
  };

  const removeItem = async (id) => {
    if (!window.confirm("Remove this sample item? This can't be undone.")) return;
    schedule.cancel(`sample-item:${id}`);
    setDrawerItemId((cur) => (cur === id ? null : cur));
    setItems((prev) => prev.filter((it) => it.id !== id));
    try {
      await db.deleteSampleItem(id);
    } catch (e) {
      notify(e.message);
      await refreshItems();
    }
  };

  const drawerItem = drawerItemId ? items.find((it) => it.id === drawerItemId) ?? null : null;

  return (
    <div className="max-w-[1400px]">
      <h1 className="xb-head text-2xl tracking-tight">Samples — {p.name || "Untitled"}</h1>
      <p className="text-sm text-gray-500 mt-0.5">
        {items.length === 0 ? "0 items" : `${items.length} item${items.length === 1 ? "" : "s"}`}
        {" · "}spec rev {revLabel(settings?.specRevision)} · program rev {revLabel(settings?.programRevision)}
      </p>

      {seedErr && (
        <div className="mt-3 rounded border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-600">
          Couldn't set up sample defaults for this project: {seedErr}
        </div>
      )}

      {leadTimes.length === 0 && (
        <div className="mt-3 rounded border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-700">
          No lead time defaults are set up for this project — every derived order date
          is currently falling back to a hardcoded 8-week assumption. Set up lead times
          by category in Samples settings before relying on these dates.
        </div>
      )}

      <SampleRegisterTable items={items} triage={triage} settings={settings} projectName={p.name}
        onActivate={setDrawerItemId} onAddItem={addItem} />

      {drawerItem && (
        <SampleItemDrawer item={drawerItem} onClose={() => setDrawerItemId(null)}
          onPatch={(patch) => setItemPatch(drawerItem.id, patch)} onDelete={() => removeItem(drawerItem.id)} />
      )}
    </div>
  );
}

/* ---------- samples register table ---------- */
// Bucket precedence must match v_sample_weekly_brief exactly — kept as one ordered
// list of (predicate, bucket) pairs rather than a lookup table so the precedence is
// visually obvious and can't silently drift from the view's own logic.
const SAMPLE_BUCKET_ORDER = ["order_overdue", "submission_overdue", "order_due", "submission_due", "in_review", "clear", "no_date"];
const SAMPLE_BUCKET_STYLES = {
  order_overdue:      { label: "Order overdue",       fg: "#C81E1E", bg: "#FDECEC", border: "#C81E1E" },
  submission_overdue: { label: "Submission overdue",  fg: "#C81E1E", bg: "#FDECEC", border: "#C81E1E" },
  order_due:           { label: "Order this week",    fg: "#B45309", bg: "#FEF3E2", border: "#B45309" },
  submission_due:      { label: "Submit this week",   fg: "#B45309", bg: "#FEF3E2", border: "#B45309" },
  in_review:            { label: "With reviewer",      fg: "#6B7280", bg: "#F3F4F6", border: "#D1D5DB" },
  no_date:              { label: "No install date",    fg: "#9CA3AF", bg: "#F9FAFB", border: "#E5E7EB" },
  clear:                { label: "On track",           fg: "#4F7A1F", bg: "#EAF6DA", border: ACCENT },
};
// KEEP IN SYNC WITH v_sample_weekly_brief: that view's own in_review bucket uses
// workflow_stage in ('with_consultant','with_client') — if that list changes there,
// this condition must change to match. `status` no longer drives anything here (or
// anywhere) — it's a legacy column workflow_stage replaced.
function sampleBucket(item) {
  if (item.orderOutstanding && item.daysToOrder < 0) return "order_overdue";
  if (item.submissionOutstanding && item.daysToSubmission < 0) return "submission_overdue";
  if (item.orderOutstanding && item.daysToOrder <= 7) return "order_due";
  if (item.submissionOutstanding && item.daysToSubmission <= 7) return "submission_due";
  if (item.workflowStage === "with_consultant" || item.workflowStage === "with_client") return "in_review";
  if (item.installStart == null) return "no_date";
  return "clear";
}
// The in_review bucket now covers two distinct workflow_stage values with different
// reviewers — its pill/CSV label is dynamic (project-specific consultant/client
// labels from the view) rather than the generic static "With reviewer" the other
// buckets use, so it's kept as its own function rather than folded into
// SAMPLE_BUCKET_STYLES's flat label strings.
function sampleBucketLabel(item, bucket) {
  if (bucket === "in_review") {
    return item.workflowStage === "with_client"
      ? `With ${item.clientLabel || "Client"}`
      : `With ${item.consultantLabel || "Consultant"}`;
  }
  return SAMPLE_BUCKET_STYLES[bucket].label;
}

// ASSUMPTION (unconfirmed against the real schema — sample_discrepancies.kind has no
// enum constraint, just `text not null`): these slugs, matching the boolean flag names
// with the disc_ prefix stripped. Needed to look up each flagged discrepancy's own
// triage row for the "exclude accepted/resolved" rule below; if the real kind strings
// differ, the Discrepancies filter chip will just never find a triage match (every
// flagged item reads as untriaged/open) rather than fail outright.
const DISC_FLAG_TO_KIND = {
  discAbsent: "absent",
  discSupplier: "supplier",
  discProduct: "product",
  discSubmissionSlip: "submission_slip",
  discOrderSlip: "order_slip",
  discStatusConflict: "status_conflict",
};
function discFlagCount(item) {
  return Object.keys(DISC_FLAG_TO_KIND).filter((k) => item[k]).length;
}
// "Discrepancies" filter excludes flags whose triage row is already accepted/resolved
// — an untriaged flag (no row yet) counts as active/open, not excluded.
function hasActiveDiscrepancy(item, triageByKey) {
  for (const [flag, kind] of Object.entries(DISC_FLAG_TO_KIND)) {
    if (!item[flag]) continue;
    const status = triageByKey.get(`${item.id}:${kind}`)?.status ?? "open";
    if (status !== "accepted" && status !== "resolved") return true;
  }
  return false;
}

function compareNullsLast(a, b) {
  if (a == null && b == null) return 0;
  if (a == null) return 1;
  if (b == null) return -1;
  return a < b ? -1 : a > b ? 1 : 0;
}
const SAMPLE_SORTS = {
  submission: { label: "Submission due", cmp: (a, b) => compareNullsLast(a.submissionDueDate, b.submissionDueDate) },
  install:    { label: "Install date",   cmp: (a, b) => compareNullsLast(a.installStart, b.installStart) },
  ref:        { label: "Ref",            cmp: (a, b) => (a.ref || "").localeCompare(b.ref || "") },
  status:     { label: "Status",         cmp: (a, b) => SAMPLE_BUCKET_ORDER.indexOf(sampleBucket(a)) - SAMPLE_BUCKET_ORDER.indexOf(sampleBucket(b)) },
};

const SAMPLE_SEARCH_FIELDS = ["ref", "description", "location", "specManufacturer", "specProduct", "builderManufacturer", "specClause"];
const SAMPLE_FILTERS = ["All", "This week", "Overdue", "Discrepancies", "With reviewer"];

function csvEscape(v) {
  const s = v == null ? "" : String(v);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}
function filenameSafe(v) {
  return (v || "unrecorded").toString().replace(/[^a-z0-9]+/gi, "-").replace(/^-+|-+$/g, "") || "unrecorded";
}
function exportSampleCsv(rows, settings, projectName) {
  const headers = [
    "Ref", "Description", "Location", "Category", "Spec clause",
    "Spec manufacturer", "Spec product", "Or equivalent",
    "Builder manufacturer", "Builder product", "In builder register",
    "Install start", "Submission due", "Order by", "Lead time basis",
    "Lead time weeks (override)", "Delivery buffer days (override)", "Review WD (override)", "Resubmission WD (override)",
    "Status", "Discrepancies", "Notes",
  ];
  const body = rows.map((it) => {
    const discSummary = Object.entries(DISC_FLAG_TO_KIND)
      .filter(([flag]) => it[flag]).map(([, kind]) => kind.replace(/_/g, " ")).join("; ") || "None";
    return [
      it.ref, it.description, it.location, it.category, it.specClause,
      it.specManufacturer, it.specProduct, it.orEquivalent ? "Yes" : "No",
      it.builderManufacturer, it.builderProduct, it.inBuilderRegister ? "Yes" : "No",
      it.installStart ?? "", it.submissionDueDate ?? "", it.orderByDate ?? "",
      it.leadAssumed ? "Assumed (category default)" : "Confirmed",
      it.leadTimeWeeks ?? "", it.deliveryBufferDays ?? "", it.reviewWd ?? "", it.resubmissionWd ?? "",
      sampleBucketLabel(it, sampleBucket(it)), discSummary, it.notes ?? "",
    ];
  });
  const headerNote = `Spec revision: ${settings?.specRevision || "not recorded"}; Program revision: ${settings?.programRevision || "not recorded"}`;
  const csv = [headerNote, headers.map(csvEscape).join(","), ...body.map((r) => r.map(csvEscape).join(","))].join("\r\n");
  const blob = new Blob([csv], { type: "text/csv;charset=utf-8;" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `samples-${filenameSafe(projectName)}-spec-${filenameSafe(settings?.specRevision)}-prog-${filenameSafe(settings?.programRevision)}-${new Date().toISOString().slice(0, 10)}.csv`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

// Shared time domain across every currently-visible row, so gauge bars stay
// comparable to each other — recomputed whenever the visible set changes, per spec.
function computeGaugeDomain(rows) {
  const now = Date.now();
  const times = [now];
  for (const r of rows) {
    const sd = parseISODate(r.submissionDueDate);
    const ins = parseISODate(r.installStart);
    if (sd != null) times.push(sd);
    if (ins != null) times.push(ins);
  }
  let min = Math.min(...times), max = Math.max(...times);
  if (min === max) { min -= 15 * 86400000; max += 15 * 86400000; } // degenerate domain guard (e.g. only "today")
  const pad = (max - min) * 0.04;
  return { min: min - pad, max: max + pad };
}

function SampleGauge({ item, domain }) {
  const span = domain.max - domain.min;
  const toPct = (ms) => clampPct((ms - domain.min) / span);
  const sd = parseISODate(item.submissionDueDate);
  const ob = parseISODate(item.orderByDate);
  const ins = parseISODate(item.installStart);
  const todayPct = toPct(Date.now());
  const tip = `Submission due: ${item.submissionDueDate ? formatDateLabel(item.submissionDueDate) : "—"}\n`
    + `Order by: ${item.orderByDate ? formatDateLabel(item.orderByDate) : "—"}\n`
    + `Install start: ${item.installStart ? formatDateLabel(item.installStart) : "—"}`;

  return (
    <div className="relative h-4" title={tip}>
      <div className="absolute left-0 right-0 top-1/2 h-px bg-gray-100" style={{ transform: "translateY(-50%)" }} />
      {ins != null && sd != null && (
        <div className="absolute top-1/2 h-px bg-gray-300" style={{
          left: `${Math.min(toPct(sd), toPct(ins))}%`, width: `${Math.abs(toPct(ins) - toPct(sd))}%`, transform: "translateY(-50%)",
        }} />
      )}
      {ins != null && (
        <div className="absolute top-1/2 rounded-full" style={{ left: `${toPct(ins)}%`, width: 7, height: 7, background: "#374151", transform: "translate(-50%,-50%)" }} />
      )}
      {sd != null && (
        <div className="absolute top-1/2" style={{ left: `${toPct(sd)}%`, width: 5, height: 5, background: "#6B7280", transform: "translate(-50%,-50%) rotate(45deg)" }} />
      )}
      {ob != null && (
        <div className="absolute top-1/2" style={{ left: `${toPct(ob)}%`, width: 5, height: 5, background: "#6B7280", transform: "translate(-50%,-50%)" }} />
      )}
      <div className="absolute top-0 bottom-0" style={{ left: `${todayPct}%`, width: 1, background: "#C81E1E", opacity: 0.55 }} />
    </div>
  );
}

function SampleGaugeLegend() {
  const Mark = ({ shape, color }) => (
    <span className="inline-block shrink-0" style={{
      width: shape === "dot" ? 7 : 6, height: shape === "dot" ? 7 : 6, background: color,
      borderRadius: shape === "dot" ? "50%" : 0, transform: shape === "diamond" ? "rotate(45deg)" : undefined,
    }} />
  );
  return (
    <div className="flex items-center gap-4 text-[10px] text-gray-400 mb-1.5">
      <span className="flex items-center gap-1.5"><Mark shape="diamond" color="#6B7280" /> Submission due</span>
      <span className="flex items-center gap-1.5"><Mark shape="square" color="#6B7280" /> Order by</span>
      <span className="flex items-center gap-1.5"><Mark shape="dot" color="#374151" /> Install</span>
      <span className="flex items-center gap-1.5"><span className="inline-block" style={{ width: 10, height: 1, background: "#C81E1E" }} /> Today</span>
    </div>
  );
}

function SampleItemCell({ item }) {
  const sub = [item.location, item.specClause].filter(Boolean).join(" · ");
  return (
    <div className="min-w-0">
      <div className="xb-head truncate">{item.description || <span className="text-gray-400 font-normal">Untitled item</span>}</div>
      {sub && <div className="text-xs text-gray-400 truncate">{sub}</div>}
    </div>
  );
}
function SampleSpecifiedCell({ item }) {
  return (
    <div className="min-w-0">
      <div className="truncate">{item.specManufacturer || <span className="text-gray-300">—</span>}</div>
      <div className="text-xs text-gray-400 truncate">{item.specProduct || "—"}{item.orEquivalent ? " · or equiv." : ""}</div>
    </div>
  );
}
function SampleBuilderCell({ item }) {
  if (!item.inBuilderRegister) {
    return <span className="xb-head inline-block rounded-full px-2 py-0.5 text-[11px]" style={{ background: "#FDECEC", color: "#C81E1E" }}>Absent</span>;
  }
  if (!item.builderManufacturer && !item.builderProduct) {
    return <span className="text-xs text-gray-400">Not stated</span>;
  }
  return (
    <div className="min-w-0">
      <div className="truncate">{item.builderManufacturer || <span className="text-gray-300">—</span>}</div>
      <div className="text-xs text-gray-400 truncate">{item.builderProduct || "—"}</div>
    </div>
  );
}
function SampleSubmitOrderCell({ item }) {
  const sub = formatDateLabel(item.submissionDueDate) || "—";
  const ord = formatDateLabel(item.orderByDate) || "—";
  return (
    <div className="min-w-0">
      <div className="truncate">{sub}</div>
      <div className="text-xs text-gray-400 truncate flex items-center gap-1">
        {ord}
        {item.leadAssumed && ord !== "—" && (
          <span title="Lead time is a category assumption, not supplier-confirmed" className="cursor-help">~</span>
        )}
      </div>
    </div>
  );
}
function SampleStatusCell({ item }) {
  const bucket = sampleBucket(item);
  const style = SAMPLE_BUCKET_STYLES[bucket];
  const discCount = discFlagCount(item);
  return (
    <div className="text-right">
      <span className="xb-head inline-block rounded-full px-2 py-0.5 text-[11px]" style={{ background: style.bg, color: style.fg }}>{sampleBucketLabel(item, bucket)}</span>
      {discCount > 0 && <div className="text-[10px] text-gray-400 mt-0.5">{discCount} discrepanc{discCount === 1 ? "y" : "ies"}</div>}
    </div>
  );
}

function SampleRegisterTable({ items, triage, settings, projectName, onActivate, onAddItem }) {
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState("All");
  const [sortKey, setSortKey] = useState("submission");
  const [addingItem, setAddingItem] = useState(false);

  // Single entry point for both "Add item" affordances (persistent toolbar button and
  // the empty-state CTA) — disables itself for the duration of the insert+refetch+
  // drawer-open round trip in onAddItem, and clears any active search/filter first so
  // a filter that would hide the freshly-created row can't make it look like the add
  // silently failed.
  const handleAddItem = async () => {
    if (addingItem) return;
    setAddingItem(true);
    setQuery("");
    setFilter("All");
    try {
      await onAddItem();
    } finally {
      setAddingItem(false);
    }
  };

  const triageByKey = useMemo(() => new Map(triage.map((t) => [`${t.itemId}:${t.kind}`, t])), [triage]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return items.filter((it) => {
      if (q && !SAMPLE_SEARCH_FIELDS.some((f) => (it[f] || "").toLowerCase().includes(q))) return false;
      if (filter === "All") return true;
      const bucket = sampleBucket(it);
      if (filter === "This week") return ["order_overdue", "submission_overdue", "order_due", "submission_due"].includes(bucket);
      if (filter === "Overdue") return bucket === "order_overdue" || bucket === "submission_overdue";
      if (filter === "Discrepancies") return hasActiveDiscrepancy(it, triageByKey);
      if (filter === "With reviewer") return bucket === "in_review";
      return true;
    });
  }, [items, query, filter, triageByKey]);

  const visible = useMemo(() => [...filtered].sort(SAMPLE_SORTS[sortKey].cmp), [filtered, sortKey]);
  const domain = useMemo(() => computeGaugeDomain(visible), [visible]);

  return (
    <div className="mt-4">
      <div className="flex flex-wrap items-center gap-2 mb-3">
        <div className="relative flex-1 min-w-[220px] max-w-xs">
          <Search size={13} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-gray-300" />
          <input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search ref, description, supplier, clause…"
            className="w-full rounded border border-gray-200 pl-7 pr-2 py-1.5 text-xs outline-none focus:ring-1" style={{ outlineColor: ACCENT }} />
        </div>
        <div className="flex items-center gap-1">
          {SAMPLE_FILTERS.map((f) => (
            <button key={f} onClick={() => setFilter(f)}
              className={`rounded-full px-2.5 py-1 text-xs ${filter === f ? "xb-head text-black" : "text-gray-500 hover:bg-gray-50 border border-gray-200"}`}
              style={filter === f ? { background: ACCENT } : undefined}>
              {f}
            </button>
          ))}
        </div>
        <div className="flex-1" />
        <select value={sortKey} onChange={(e) => setSortKey(e.target.value)}
          className="rounded border border-gray-200 bg-white px-2 py-1.5 text-xs text-gray-600 outline-none">
          {Object.entries(SAMPLE_SORTS).map(([key, { label }]) => <option key={key} value={key}>Sort: {label}</option>)}
        </select>
        <button onClick={() => exportSampleCsv(visible, settings, projectName)}
          className="flex items-center gap-1 rounded border border-gray-200 px-2 py-1.5 text-xs text-gray-600 hover:bg-gray-50">
          <Download size={13} /> Export CSV
        </button>
        <button onClick={handleAddItem} disabled={addingItem}
          className="xb-head flex items-center gap-1 rounded px-2.5 py-1.5 text-xs text-black disabled:opacity-50" style={{ background: ACCENT }}>
          <Plus size={13} /> {addingItem ? "Adding…" : "Add item"}
        </button>
      </div>

      {items.length === 0 ? (
        <div className="rounded-lg border border-gray-200 bg-white p-8 text-center">
          <p className="text-sm text-gray-400">No sample items yet.</p>
          <button onClick={handleAddItem} disabled={addingItem}
            className="mt-3 inline-flex items-center gap-1 rounded border border-gray-200 px-3 py-1.5 text-xs text-gray-600 hover:bg-gray-50 disabled:opacity-50">
            <Plus size={13} /> {addingItem ? "Adding…" : "Add item"}
          </button>
        </div>
      ) : visible.length === 0 ? (
        <div className="rounded-lg border border-gray-200 bg-white p-8 text-center text-sm text-gray-400">
          No items match this filter.
        </div>
      ) : (
        <>
          <SampleGaugeLegend />
          <div className="overflow-hidden rounded-lg border border-gray-200 bg-white">
            <div className="xb-head grid grid-cols-12 gap-3 bg-gray-50 px-3 py-2 text-[11px] uppercase tracking-wide text-gray-400 border-b border-gray-100">
              <div className="col-span-1">Ref</div>
              <div className="col-span-2">Item</div>
              <div className="col-span-2">Specified</div>
              <div className="col-span-2">Builder</div>
              <div className="col-span-2">Submit / order</div>
              <div className="col-span-2">Window</div>
              <div className="col-span-1 text-right">Status</div>
            </div>
            {visible.map((item) => {
              const bucket = sampleBucket(item);
              const borderColor = SAMPLE_BUCKET_STYLES[bucket].border;
              return (
                <div key={item.id} role="button" tabIndex={0}
                  onClick={() => onActivate(item.id)}
                  onKeyDown={(e) => { if (e.key === "Enter") onActivate(item.id); }}
                  className="grid grid-cols-12 gap-3 items-center px-3 py-2 text-sm border-t border-gray-50 cursor-pointer hover:bg-gray-50/60 focus:outline-none focus:bg-gray-50"
                  style={{ borderLeft: `3px solid ${borderColor}` }}>
                  <div className="col-span-1 truncate font-mono text-xs text-gray-600">{item.ref || "—"}</div>
                  <div className="col-span-2"><SampleItemCell item={item} /></div>
                  <div className="col-span-2"><SampleSpecifiedCell item={item} /></div>
                  <div className="col-span-2"><SampleBuilderCell item={item} /></div>
                  <div className="col-span-2"><SampleSubmitOrderCell item={item} /></div>
                  <div className="col-span-2"><SampleGauge item={item} domain={domain} /></div>
                  <div className="col-span-1"><SampleStatusCell item={item} /></div>
                </div>
              );
            })}
          </div>
        </>
      )}
    </div>
  );
}

/* ---------- samples item drawer ---------- */
// Sections per spec, fields mapped 1:1 to the register's columns: Identification,
// Specified by architect, Program & durations (+ the read-only derivation chain),
// Our record, Builder's register, Notes.
function DrawerSection({ title, children }) {
  return (
    <div>
      <div className="xb-head text-[11px] uppercase tracking-wide text-gray-400 mb-2">{title}</div>
      <div className="space-y-2">{children}</div>
    </div>
  );
}
function LabeledInput({ label, value, onChange }) {
  return (
    <label className="block">
      <div className="text-[10px] text-gray-400 mb-0.5">{label}</div>
      <input value={value ?? ""} onChange={(e) => onChange(e.target.value)}
        className="w-full rounded border border-gray-200 px-2 py-1.5 text-sm outline-none focus:ring-1" style={{ outlineColor: ACCENT }} />
    </label>
  );
}
function LabeledDate({ label, value, onChange }) {
  return (
    <label className="block">
      <div className="text-[10px] text-gray-400 mb-0.5">{label}</div>
      <input type="date" value={value ?? ""} onChange={(e) => onChange(e.target.value || null)}
        className="w-full rounded border border-gray-200 px-2 py-1.5 text-sm outline-none focus:ring-1" style={{ outlineColor: ACCENT }} />
    </label>
  );
}
// Nullable override: placeholder shows the resolved default (the view's own eff_*
// value, which already IS the correct default whenever the override itself is
// null — no separate lookup needed). Empty input always commits null, never 0.
function LabeledNumber({ label, value, placeholder, onChange }) {
  return (
    <label className="block">
      <div className="text-[10px] text-gray-400 mb-0.5">{label}</div>
      <input type="number" value={value ?? ""} placeholder={placeholder != null ? String(placeholder) : ""}
        onChange={(e) => onChange(e.target.value === "" ? null : Number(e.target.value))}
        className="w-full rounded border border-gray-200 px-2 py-1.5 text-sm outline-none focus:ring-1" style={{ outlineColor: ACCENT }} />
    </label>
  );
}
function LabeledCheckbox({ label, checked, onChange }) {
  return (
    <label className="flex items-center gap-2 text-sm text-gray-700">
      <input type="checkbox" checked={!!checked} onChange={(e) => onChange(e.target.checked)} className="rounded" />
      {label}
    </label>
  );
}

function todayISO() {
  return new Date().toISOString().slice(0, 10);
}

// The five sequential workflow gates. Order here is the assumed sequence used both
// to render the chain and to explain a sequence gap (see sampleSequenceGapMessage) —
// it is not enforced (people discover things out of order and the register has to
// accept that), only used to describe what's out of order when the view flags it.
// consultant_label/client_label come straight off the item (v_sample_items_derived,
// generic passthrough) — never hardcode a specific program's reviewer names here.
const WORKFLOW_GATES = [
  { key: "sampleOrdered", dateKey: "sampleOrderedDate", label: () => "Sample ordered" },
  { key: "consultantReceived", dateKey: "consultantReceivedDate", label: (item) => `Sample received by ${item.consultantLabel || "Consultant"}` },
  { key: "consultantApproved", dateKey: "consultantApprovedDate", label: (item) => `Sample approved by ${item.consultantLabel || "Consultant"}` },
  { key: "clientReceived", dateKey: "clientReceivedDate", label: (item) => `Sample received by ${item.clientLabel || "Client"}` },
  { key: "clientApproved", dateKey: "clientApprovedDate", label: (item) => `Sample approved by ${item.clientLabel || "Client"}` },
];

// disc_sequence_gap (the view's own flag) only says *that* something's out of order,
// not *what* — this derives a specific, human-readable explanation by re-reading the
// same gate booleans being edited. It doesn't independently decide whether a gap
// exists; it only runs to explain one the view has already flagged.
function sampleSequenceGapMessage(item) {
  for (let i = 1; i < WORKFLOW_GATES.length; i++) {
    const prev = WORKFLOW_GATES[i - 1], cur = WORKFLOW_GATES[i];
    if (item[cur.key] && !item[prev.key]) {
      return `"${cur.label(item)}" is ticked, but "${prev.label(item)}" isn't — worth checking.`;
    }
  }
  return null;
}

// One gate in the vertical chain: a circular toggle connected to its neighbours by a
// line (green once ticked), the label, and — only while ticked — its date input.
// Order is never enforced here; ticking/unticking any gate is always allowed
// regardless of the others' state.
function SampleWorkflowGate({ label, checked, date, onToggle, onDateChange, isLast }) {
  return (
    <div className={`relative pl-6 ${isLast ? "" : "pb-3"}`}>
      {!isLast && (
        <div className="absolute top-4 bottom-0 w-px" style={{ left: 6, background: checked ? ACCENT : "#E5E7EB" }} />
      )}
      <button type="button" onClick={() => onToggle(!checked)} title={checked ? "Untick" : "Tick"}
        className="absolute top-0.5 rounded-full flex items-center justify-center"
        style={{ left: 0, width: 14, height: 14, border: `2px solid ${checked ? ACCENT : "#D1D5DB"}`, background: checked ? ACCENT : "#fff" }}>
        {checked && <Check size={9} color="#000" strokeWidth={3} />}
      </button>
      <div onClick={() => onToggle(!checked)} className="text-sm cursor-pointer select-none" style={{ color: checked ? "#000" : "#6B7280" }}>
        {label}
      </div>
      {checked && (
        <input type="date" value={date ?? ""} onChange={(e) => onDateChange(e.target.value || null)}
          className="mt-1 rounded border border-gray-200 px-2 py-1 text-xs outline-none focus:ring-1" style={{ outlineColor: ACCENT }} />
      )}
    </div>
  );
}

// The one part of the spec that's explicitly load-bearing: "when a date is put in
// front of the builder we need to be able to show exactly how it was derived."
// Every value here is read straight off the item (already resolved by
// v_sample_items_derived) — nothing here recomputes a date.
function SampleDerivationChain({ item }) {
  const dateRow = (label, value) => (
    <div className="flex items-baseline justify-between">
      <span className="text-gray-500">{label}</span>
      <span className="xb-head">{formatDateLabel(value) || "—"}</span>
    </div>
  );
  const step = (text) => <div className="text-xs text-gray-400 pl-3 py-0.5">{text}</div>;
  return (
    <div className="mt-2 rounded border border-gray-100 bg-gray-50/60 px-3 py-2 text-sm">
      {dateRow("Install start", item.installStart)}
      {item.installStart && step(
        `− ${item.effBufferDays ?? "—"} days delivery − ${item.effLeadWeeks ?? "—"} weeks supply${item.leadAssumed ? " (assumed)" : ""}`
      )}
      {dateRow("Order by", item.orderByDate)}
      {item.orderByDate && step(`− ${item.effReviewWd ?? "—"} WD review − ${item.effResubWd ?? "—"} WD resubmission allowance`)}
      {dateRow("Submission due", item.submissionDueDate)}
    </div>
  );
}

function SampleItemDrawer({ item, onClose, onPatch, onDelete }) {
  useEffect(() => {
    const onKey = (e) => { if (e.key === "Escape") onClose(); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  // Ticking defaults the date to today (still editable, and can be cleared back to
  // blank afterwards without unticking); unticking always clears the date, no
  // confirmation — these are cheap to re-enter, per spec.
  const toggleGate = (key, dateKey, checked) => {
    onPatch(checked ? { [key]: true, [dateKey]: item[dateKey] ?? todayISO() } : { [key]: false, [dateKey]: null });
  };
  const toggleOrderPlaced = (checked) => {
    onPatch(checked ? { orderPlaced: true, orderPlacedDate: item.orderPlacedDate ?? todayISO() } : { orderPlaced: false, orderPlacedDate: null });
  };

  return (
    <>
      <div className="fixed inset-0 bg-black/20 z-40" onClick={onClose} />
      <div className="fixed top-0 right-0 bottom-0 w-full max-w-md bg-white z-50 shadow-xl overflow-y-auto">
        <div className="flex items-center justify-between gap-3 px-4 py-3 border-b border-gray-100 sticky top-0 bg-white z-10">
          <div className="min-w-0">
            <div className="xb-head text-sm truncate">{item.ref || "New item"}</div>
            <div className="text-xs text-gray-400 truncate">{item.description || "Untitled item"}</div>
          </div>
          <button onClick={onClose} title="Close" className="shrink-0 rounded p-1 text-gray-400 hover:text-black hover:bg-gray-50"><X size={16} /></button>
        </div>

        <div className="p-4 space-y-5">
          <DrawerSection title="Identification">
            <LabeledInput label="Ref" value={item.ref} onChange={(v) => onPatch({ ref: v })} />
            <LabeledInput label="Description" value={item.description} onChange={(v) => onPatch({ description: v })} />
            <LabeledInput label="Location" value={item.location} onChange={(v) => onPatch({ location: v })} />
            <LabeledInput label="Category" value={item.category} onChange={(v) => onPatch({ category: v })} />
          </DrawerSection>

          <DrawerSection title="Specified by architect">
            <LabeledInput label="Manufacturer" value={item.specManufacturer} onChange={(v) => onPatch({ specManufacturer: v })} />
            <LabeledInput label="Product" value={item.specProduct} onChange={(v) => onPatch({ specProduct: v })} />
            <LabeledInput label="Spec clause" value={item.specClause} onChange={(v) => onPatch({ specClause: v })} />
            <LabeledCheckbox label="Or equivalent permitted" checked={item.orEquivalent} onChange={(v) => onPatch({ orEquivalent: v })} />
          </DrawerSection>

          <DrawerSection title="Program & durations">
            <LabeledDate label="Install start" value={item.installStart} onChange={(v) => onPatch({ installStart: v })} />
            <div className="grid grid-cols-2 gap-2">
              <LabeledNumber label="Lead time (weeks)" value={item.leadTimeWeeks} placeholder={item.effLeadWeeks} onChange={(v) => onPatch({ leadTimeWeeks: v })} />
              <LabeledNumber label="Delivery buffer (days)" value={item.deliveryBufferDays} placeholder={item.effBufferDays} onChange={(v) => onPatch({ deliveryBufferDays: v })} />
              <LabeledNumber label="Review (WD)" value={item.reviewWd} placeholder={item.effReviewWd} onChange={(v) => onPatch({ reviewWd: v })} />
              <LabeledNumber label="Resubmission (WD)" value={item.resubmissionWd} placeholder={item.effResubWd} onChange={(v) => onPatch({ resubmissionWd: v })} />
            </div>
            <SampleDerivationChain item={item} />
          </DrawerSection>

          <DrawerSection title="Our record">
            <div className="pt-1">
              {WORKFLOW_GATES.map((g, i) => (
                <SampleWorkflowGate key={g.key} label={g.label(item)}
                  checked={item[g.key]} date={item[g.dateKey]}
                  onToggle={(checked) => toggleGate(g.key, g.dateKey, checked)}
                  onDateChange={(v) => onPatch({ [g.dateKey]: v })}
                  isLast={i === WORKFLOW_GATES.length - 1} />
              ))}
            </div>
            {item.discSequenceGap && (
              <div className="mt-2 rounded border border-amber-200 bg-amber-50 px-2.5 py-1.5 text-xs text-amber-700">
                {sampleSequenceGapMessage(item) || "A later gate is ticked without its predecessor — worth checking the order."}
              </div>
            )}

            {/* order_placed is a different event from sample_ordered above — the
                material procurement order that happens after approval, the one
                order_by_date protects — kept visually separate and never folded
                into the gate chain. */}
            <div className="mt-3 rounded border border-gray-100 bg-gray-50/60 px-2.5 py-2">
              <div className="text-[10px] text-gray-400 mb-1.5">
                Material order — separate from "Sample ordered" above. This is the
                procurement order placed after approval, the one the derivation
                chain's "Order by" date protects.
              </div>
              <LabeledCheckbox label="Order placed" checked={item.orderPlaced} onChange={toggleOrderPlaced} />
              {item.orderPlaced && (
                <div className="mt-1.5">
                  <LabeledDate label="Order placed date" value={item.orderPlacedDate} onChange={(v) => onPatch({ orderPlacedDate: v })} />
                </div>
              )}
            </div>
          </DrawerSection>

          <DrawerSection title="Builder's register">
            <LabeledCheckbox label="In builder's register" checked={item.inBuilderRegister} onChange={(v) => onPatch({ inBuilderRegister: v })} />
            <LabeledInput label="Manufacturer" value={item.builderManufacturer} onChange={(v) => onPatch({ builderManufacturer: v })} />
            <LabeledInput label="Product" value={item.builderProduct} onChange={(v) => onPatch({ builderProduct: v })} />
          </DrawerSection>

          <DrawerSection title="Notes">
            <textarea value={item.notes ?? ""} onChange={(e) => onPatch({ notes: e.target.value })} rows={3}
              className="w-full rounded border border-gray-200 px-2 py-1.5 text-sm outline-none focus:ring-1" style={{ outlineColor: ACCENT }} />
          </DrawerSection>

          <button onClick={onDelete} className="text-xs text-red-500 hover:text-red-600">Remove this item</button>
        </div>
      </div>
    </>
  );
}

/* ---------- contacts ---------- */
// Global, shared across every program (no program_id on the table) — same list
// whichever program you're in. Read/write is open to any authenticated user (RLS
// `using(true)`), so there's no lead-only gate here unlike Team.
function ContactsView({ contacts, setContact, addContact, removeContact, notify }) {
  const [newName, setNewName] = useState("");
  const [newEmail, setNewEmail] = useState("");
  const [newOrg, setNewOrg] = useState("");
  const [busy, setBusy] = useState(false);
  const [addErr, setAddErr] = useState("");

  const addRow = async (e) => {
    e.preventDefault();
    setBusy(true);
    setAddErr("");
    try {
      await addContact({ name: newName.trim(), email: newEmail.trim() || null, organisation: newOrg.trim() || null, isExternal: true, receivesReminders: false });
      setNewName(""); setNewEmail(""); setNewOrg("");
    } catch (e) {
      setAddErr(e.message);
    } finally {
      setBusy(false);
    }
  };

  const remove = async (c) => {
    if (!window.confirm(`Remove ${c.name || "this contact"}? Any actions assigned to them will become unassigned.`)) return;
    await removeContact(c.id);
  };

  return (
    <div className="max-w-4xl">
      <h1 className="xb-head text-2xl tracking-tight">Contacts</h1>
      <p className="text-sm text-gray-500 mt-0.5">Shared across every program — used to assign actions and send reminder emails.</p>

      <div className="mt-5 overflow-hidden rounded-lg border border-gray-200 bg-white">
        <div className="xb-head grid grid-cols-12 gap-2 bg-gray-50 px-3 py-2 text-[11px] uppercase tracking-wide text-gray-400 border-b border-gray-100">
          <div className="col-span-3">Name</div>
          <div className="col-span-3">Email</div>
          <div className="col-span-2">Organisation</div>
          <div className="col-span-2 text-center">External</div>
          <div className="col-span-1 text-center">Reminders</div>
          <div className="col-span-1"></div>
        </div>
        {contacts.map((c) => (
          <div key={c.id} className="border-t border-gray-50">
            <div className="grid grid-cols-12 gap-2 items-center px-3 py-2 text-sm">
              <div className="col-span-3"><Inp value={c.name} onChange={(v) => setContact(c.id, { name: v })} placeholder="Name" className="w-full" /></div>
              <div className="col-span-3 text-gray-600"><Inp value={c.email ?? ""} onChange={(v) => setContact(c.id, { email: v || null })} placeholder="name@company.com" className="w-full" /></div>
              <div className="col-span-2 text-gray-600"><Inp value={c.organisation ?? ""} onChange={(v) => setContact(c.id, { organisation: v || null })} placeholder="—" className="w-full" /></div>
              <div className="col-span-2 flex justify-center">
                <button onClick={() => setContact(c.id, { isExternal: !c.isExternal })}
                  className="rounded-full px-2.5 py-0.5 text-xs xb-head"
                  style={c.isExternal ? { background: "#FEF3E2", color: "#B45309" } : { background: "#F3F4F6", color: "#6B7280" }}>
                  {c.isExternal ? "External" : "Internal"}
                </button>
              </div>
              <div className="col-span-1 flex justify-center">
                <button onClick={() => setContact(c.id, { receivesReminders: !c.receivesReminders })} title="Send reminder emails"
                  className="rounded p-1" style={c.receivesReminders ? { color: "#4F7A1F", background: "#EAF6DA" } : { color: "#cbd5e1" }}>
                  <Check size={14} />
                </button>
              </div>
              <div className="col-span-1 flex justify-end">
                <button onClick={() => remove(c)} title="Remove" className="rounded p-1 text-gray-300 hover:text-red-500 hover:bg-red-50"><X size={14} /></button>
              </div>
            </div>
            {c.isExternal && c.receivesReminders && (
              <div className="mx-3 mb-2 rounded px-2.5 py-1.5 text-xs" style={{ background: "#FEF3E2", color: "#92400E" }}>
                Reminders for {c.name || "this contact"} will only send on actions with an external note filled in.
              </div>
            )}
          </div>
        ))}
        {contacts.length === 0 && <div className="px-3 py-2 text-xs text-gray-300">No contacts yet.</div>}
      </div>

      <form onSubmit={addRow} className="mt-4 rounded-lg border border-gray-200 bg-white p-4 flex items-end gap-3 flex-wrap">
        <div className="flex-1 min-w-[160px]">
          <div className="xb-head text-[10px] uppercase tracking-wide text-gray-400 mb-1.5">Name</div>
          <input value={newName} onChange={(e) => setNewName(e.target.value)} required placeholder="Jane Smith"
            className="w-full rounded border border-gray-200 px-2 py-1.5 text-sm outline-none focus:ring-1" style={{ outlineColor: ACCENT }} />
        </div>
        <div className="flex-1 min-w-[180px]">
          <div className="xb-head text-[10px] uppercase tracking-wide text-gray-400 mb-1.5">Email</div>
          <input value={newEmail} onChange={(e) => setNewEmail(e.target.value)} type="email" placeholder="name@company.com"
            className="w-full rounded border border-gray-200 px-2 py-1.5 text-sm outline-none focus:ring-1" style={{ outlineColor: ACCENT }} />
        </div>
        <div className="flex-1 min-w-[140px]">
          <div className="xb-head text-[10px] uppercase tracking-wide text-gray-400 mb-1.5">Organisation</div>
          <input value={newOrg} onChange={(e) => setNewOrg(e.target.value)} placeholder="—"
            className="w-full rounded border border-gray-200 px-2 py-1.5 text-sm outline-none focus:ring-1" style={{ outlineColor: ACCENT }} />
        </div>
        <button type="submit" disabled={busy || !newName.trim()} className="xb-head rounded px-3 py-1.5 text-sm text-black disabled:opacity-50" style={{ background: ACCENT }}>
          {busy ? "Adding…" : "Add"}
        </button>
        {addErr && <p className="w-full text-xs text-red-500 mt-1">{addErr}</p>}
      </form>
      <p className="mt-1.5 text-xs text-gray-400">New contacts default to External, with reminders off — adjust either here.</p>
    </div>
  );
}

function Card({ label, children }) {
  return <div className="rounded-lg border border-gray-200 bg-white p-3"><div className="xb-head text-[10px] uppercase tracking-wide text-gray-400 mb-1.5">{label}</div>{children}</div>;
}

function DesignStepper({ value, stages, onChange }) {
  return (
    <div className="flex items-center">
      {stages.map((stage, i) => (
        <div key={stage} className="flex items-center">
          <button onClick={() => onChange(stage === value ? null : stage)} title={DESIGN_LABELS[stage] ?? stage} className="xb-head rounded px-2 py-1 text-xs"
            style={stage === value ? { background: ACCENT, color: "#000" } : { background: "#F3F4F6", color: "#9CA3AF" }}>
            {stage}
          </button>
          {i < stages.length - 1 && <span className="h-px w-3 bg-gray-200" />}
        </div>
      ))}
    </div>
  );
}

function KeyRisksBlock({ p, setProject }) {
  const setRisk = (id, patch) => {
    setProject(p.id, { keyRisks: p.keyRisks.map((r) => (r.id === id ? { ...r, ...patch } : r)) });
  };
  const addRisk = () => {
    setProject(p.id, { keyRisks: [...p.keyRisks, { id: crypto.randomUUID(), item: "", owner: "", treatment: "", decision_needed: "" }] });
  };
  const removeRisk = (id) => {
    setProject(p.id, { keyRisks: p.keyRisks.filter((r) => r.id !== id) });
  };
  const moveRisk = (id, dir) => {
    setProject(p.id, { keyRisks: moveItem(p.keyRisks, id, dir) });
  };

  return (
    <div className="mt-3 rounded-lg border border-red-100" style={{ background: "#FEF6F6" }}>
      <div className="flex items-center justify-between px-3 py-2">
        <span className="flex items-center gap-2">
          <AlertTriangle size={15} className="text-red-500" />
          <span className="xb-head text-xs text-red-700">Key risks / issues</span>
          <LightDot value={p.riskHealth} title="Risk" onClick={() => setProject(p.id, { riskHealth: cycleHealth(p.riskHealth) })} />
        </span>
        <button onClick={addRisk} className="flex items-center gap-1 text-xs text-red-700 hover:text-red-800"><Plus size={12} /> Add risk</button>
      </div>
      {p.keyRisks.length === 0 ? (
        <p className="text-xs text-red-300 px-3 pb-2">No risks logged.</p>
      ) : (
        <>
          <div className="xb-head grid grid-cols-12 gap-2 px-3 py-1.5 text-[10px] uppercase tracking-wide text-red-400 border-t border-red-100">
            <div className="col-span-4">Item</div><div className="col-span-2">Owner</div><div className="col-span-3">Treatment</div><div className="col-span-2">Decision needed</div><div className="col-span-1" />
          </div>
          {p.keyRisks.map((r, i) => (
            <div key={r.id} className="grid grid-cols-12 gap-2 items-start px-3 py-1.5 text-sm border-t border-red-100/60 group">
              <div className="col-span-4 min-w-0"><AutoText value={r.item} onChange={(v) => setRisk(r.id, { item: v })} placeholder="exposure" submitOnEnter={false} /></div>
              <div className="col-span-2 min-w-0"><Inp value={r.owner} onChange={(v) => setRisk(r.id, { owner: v })} placeholder="owner" className="w-full" /></div>
              <div className="col-span-3 min-w-0"><AutoText value={r.treatment} onChange={(v) => setRisk(r.id, { treatment: v })} placeholder="treatment" submitOnEnter={false} /></div>
              <div className="col-span-2 min-w-0"><AutoText value={r.decision_needed} onChange={(v) => setRisk(r.id, { decision_needed: v })} placeholder="decision needed" submitOnEnter={false} /></div>
              <div className="col-span-1 flex items-center justify-end gap-1">
                <ReorderButtons onUp={() => moveRisk(r.id, -1)} onDown={() => moveRisk(r.id, 1)} canUp={i > 0} canDown={i < p.keyRisks.length - 1} />
                <button onClick={() => removeRisk(r.id)} className="rounded p-0.5 text-red-300 hover:text-red-600 hover:bg-red-100 opacity-0 group-hover:opacity-100"><X size={13} /></button>
              </div>
            </div>
          ))}
        </>
      )}
    </div>
  );
}

const APPROVAL_STATUSES = [
  { value: "not_started", label: "Not started", bg: "#F3F4F6", fg: "#6B7280" },
  { value: "in_progress", label: "In progress", bg: "#FEF3E2", fg: "#B45309" },
  { value: "approved", label: "Approved", bg: "#EAF6DA", fg: "#4F7A1F" },
];
function ApprovalsBlock({ p, setProject }) {
  const setApproval = (id, patch) => {
    setProject(p.id, { approvals: p.approvals.map((a) => (a.id === id ? { ...a, ...patch } : a)) });
  };
  const addApproval = () => {
    setProject(p.id, { approvals: [...p.approvals, { id: crypto.randomUUID(), name: "", status: "not_started", date: "" }] });
  };
  const removeApproval = (id) => {
    setProject(p.id, { approvals: p.approvals.filter((a) => a.id !== id) });
  };
  const moveApproval = (id, dir) => {
    setProject(p.id, { approvals: moveItem(p.approvals, id, dir) });
  };
  return (
    <div className="mt-6 rounded-lg border border-gray-200 bg-white">
      <div className="flex items-center justify-between px-3 py-2 border-b border-gray-100">
        <span className="xb-head text-xs uppercase tracking-wide text-gray-400">Approvals</span>
        <button onClick={addApproval} className="text-gray-400 hover:text-black"><Plus size={14} /></button>
      </div>
      {p.approvals.map((a, i) => {
        const idx = Math.max(0, APPROVAL_STATUSES.findIndex((s) => s.value === a.status));
        const st = APPROVAL_STATUSES[idx];
        return (
          <div key={a.id} className="flex items-start gap-2 px-3 py-1.5 text-sm border-t border-gray-50 group">
            <AutoText value={a.name} onChange={(v) => setApproval(a.id, { name: v })} placeholder="approval name" className="flex-1 min-w-0" submitOnEnter={false} />
            <button onClick={() => setApproval(a.id, { status: APPROVAL_STATUSES[(idx + 1) % APPROVAL_STATUSES.length].value })}
              className="xb-head rounded px-2.5 py-1 text-xs shrink-0" style={{ background: st.bg, color: st.fg }}>{st.label}</button>
            <input type="date" value={a.date || ""} onChange={(e) => setApproval(a.id, { date: e.target.value })}
              className="w-32 rounded border border-gray-200 px-1 py-0.5 text-xs text-gray-500 outline-none" />
            <ReorderButtons onUp={() => moveApproval(a.id, -1)} onDown={() => moveApproval(a.id, 1)} canUp={i > 0} canDown={i < p.approvals.length - 1} />
            <button onClick={() => removeApproval(a.id)} className="text-gray-200 hover:text-red-500 opacity-0 group-hover:opacity-100"><X size={13} /></button>
          </div>
        );
      })}
      {p.approvals.length === 0 && <div className="px-3 py-2 text-xs text-gray-300">No approvals logged.</div>}
    </div>
  );
}

function PhaseEditor({ p, setProject }) {
  const setPhase = (id, patch) => {
    setProject(p.id, { phases: p.phases.map((ph) => (ph.id === id ? { ...ph, ...patch } : ph)) });
  };
  const addPhase = () => {
    setProject(p.id, { phases: [...p.phases, { id: crypto.randomUUID(), name: "", start: "", end: "" }] });
  };
  const removePhase = (id) => {
    setProject(p.id, { phases: p.phases.filter((ph) => ph.id !== id) });
  };
  const movePhase = (id, dir) => {
    setProject(p.id, { phases: moveItem(p.phases, id, dir) });
  };

  return (
    <div className="mt-3 rounded-lg border border-gray-200 bg-white p-4">
      <div className="flex items-center justify-between mb-3">
        <span className="xb-head text-[11px] uppercase tracking-wide text-gray-400">Program phases</span>
        <button onClick={addPhase} className="text-gray-400 hover:text-black"><Plus size={14} /></button>
      </div>
      <div className="space-y-2">
        {p.phases.map((ph, i) => (
          <div key={ph.id} className="flex items-center gap-2 text-sm group">
            <span className="h-2 w-2 rounded-sm shrink-0" style={{ background: PHASE_PALETTE[i % PHASE_PALETTE.length] }} />
            <Inp value={ph.name} onChange={(v) => setPhase(ph.id, { name: v })} placeholder="phase name" className="w-36 shrink-0" />
            <input type="date" value={ph.start || ""} onChange={(e) => setPhase(ph.id, { start: e.target.value })}
              className="rounded border border-gray-200 px-1.5 py-1 text-xs outline-none" />
            <span className="text-gray-300">→</span>
            <input type="date" value={ph.end || ""} onChange={(e) => setPhase(ph.id, { end: e.target.value })}
              className="rounded border border-gray-200 px-1.5 py-1 text-xs outline-none" />
            <ReorderButtons onUp={() => movePhase(ph.id, -1)} onDown={() => movePhase(ph.id, 1)} canUp={i > 0} canDown={i < p.phases.length - 1} />
            <button onClick={() => removePhase(ph.id)} className="ml-auto text-gray-200 hover:text-red-500 opacity-0 group-hover:opacity-100"><X size={13} /></button>
          </div>
        ))}
        {p.phases.length === 0 && <p className="text-xs text-gray-300">No phases yet — add one to plot it on the program timeline.</p>}
      </div>
    </div>
  );
}

function CodeList({ title, rows, onChange, onAdd, onRemove, onMove, dateInputType = "text" }) {
  return (
    <div className="rounded-lg border border-gray-200 bg-white">
      <div className="flex items-center justify-between px-3 py-2 border-b border-gray-100">
        <span className="xb-head text-xs uppercase tracking-wide text-gray-400">{title}</span>
        <button onClick={onAdd} className="text-gray-400 hover:text-black"><Plus size={14} /></button>
      </div>
      {rows.map((r, i) => (
        <div key={r.id} className="flex items-start gap-2 px-3 py-1.5 text-sm border-t border-gray-50 group">
          <AutoText value={r.name} onChange={(v) => onChange(r.id, { name: v })} placeholder="item" className="flex-1 min-w-0" submitOnEnter={false} />
          {dateInputType === "date" ? (
            <input type="date" value={r.date || ""} onChange={(e) => onChange(r.id, { date: e.target.value })}
              className="w-32 rounded border border-gray-200 px-1 py-0.5 text-xs text-gray-500 outline-none" />
          ) : (
            <Inp value={r.date} onChange={(v) => onChange(r.id, { date: v })} placeholder="DD.MM" className="w-16 text-xs text-gray-500" />
          )}
          <select value={r.code} onChange={(e) => onChange(r.id, { code: e.target.value })} title={CODES[r.code]} className="rounded border border-gray-200 bg-white px-1 py-0.5 text-xs text-gray-600 outline-none">
            {CODE_KEYS.map((c) => <option key={c} value={c}>{c}</option>)}
          </select>
          <ReorderButtons onUp={() => onMove(r.id, -1)} onDown={() => onMove(r.id, 1)} canUp={i > 0} canDown={i < rows.length - 1} />
          <button onClick={() => onRemove(r.id)} className="text-gray-200 hover:text-red-500 opacity-0 group-hover:opacity-100"><X size={13} /></button>
        </div>
      ))}
      <div className="px-3 py-1.5 text-[10px] text-gray-300 border-t border-gray-50">{CODE_KEYS.map((c) => `${c} ${CODES[c]}`).join(" · ")}</div>
    </div>
  );
}

/* ---------- construction program timeline ---------- */
function parseISODate(s) {
  if (!s) return null;
  const t = Date.parse(s);
  return Number.isNaN(t) ? null : t;
}
function clampPct(frac) {
  return Math.max(0, Math.min(100, frac * 100));
}
function formatDateLabel(s) {
  const t = parseISODate(s);
  if (t == null) return s || "";
  return new Date(t).toLocaleDateString(undefined, { day: "2-digit", month: "short" });
}
const MILESTONE_DOT_COLOR = { C: ACCENT, IP: "#F59E0B" };

function ConstructionTimeline({ p, setProject }) {
  const start = parseISODate(p.startDate);
  const pc = parseISODate(p.pcDate);
  const hasRange = start != null && pc != null && pc > start;
  const milestones = p.milestones.filter((m) => m.name || m.date);

  const todayPct = hasRange ? clampPct((Date.now() - start) / (pc - start)) : null;
  const positioned = milestones.map((m, i) => {
    const d = parseISODate(m.date);
    const pct = hasRange && d != null
      ? clampPct((d - start) / (pc - start))
      : milestones.length > 1 ? (i / (milestones.length - 1)) * 100 : 50;
    return { ...m, pct };
  });

  return (
    <div className="mt-3 rounded-lg border border-gray-200 bg-white p-4">
      <div className="flex items-center justify-between mb-3 flex-wrap gap-2">
        <span className="xb-head text-[11px] uppercase tracking-wide text-gray-400">Construction program</span>
        <div className="flex items-center gap-2 text-xs text-gray-500">
          <input type="date" value={p.startDate || ""} onChange={(e) => setProject(p.id, { startDate: e.target.value })}
            className="rounded border border-gray-200 px-1.5 py-1 outline-none" />
          <span className="text-gray-300">→</span>
          <input type="date" value={p.pcDate || ""} onChange={(e) => setProject(p.id, { pcDate: e.target.value })}
            className="rounded border border-gray-200 px-1.5 py-1 outline-none" />
        </div>
      </div>

      {milestones.length === 0 ? (
        <p className="text-xs text-gray-300">Add milestones below to plot them here.</p>
      ) : (
        <div className="relative mx-2" style={{ height: 80 }}>
          <div className="absolute top-1/2 left-0 right-0 h-0.5 -translate-y-1/2 rounded bg-gray-200" />
          {todayPct != null && (
            <div className="absolute top-1/2 -translate-y-1/2" style={{ left: `${todayPct}%` }}>
              <div className="absolute top-1/2 h-5 w-px -translate-x-1/2 -translate-y-1/2 bg-black" />
              <span className="absolute top-3.5 -translate-x-1/2 text-[10px] text-gray-500 whitespace-nowrap">Today</span>
            </div>
          )}
          {positioned.map((m, i) => {
            // Centering the label on its dot would push it past the container edge for
            // milestones near either end of the timeline — anchor those to the inside edge
            // instead of centering, so the label clamps inward rather than clipping outside.
            const edgeClass = m.pct < 12 ? "left-0" : m.pct > 88 ? "right-0 left-auto" : "left-1/2 -translate-x-1/2";
            return (
              <div key={m.id} className="absolute top-1/2 -translate-x-1/2 -translate-y-1/2" style={{ left: `${m.pct}%` }}>
                <div className="h-2.5 w-2.5 rounded-full border-2 border-white shadow" style={{ background: MILESTONE_DOT_COLOR[m.code] || "#9CA3AF" }} />
                <div className={`absolute w-24 text-center ${edgeClass} ${i % 2 === 0 ? "-top-9" : "top-3.5"}`} title={m.name || "Untitled"}>
                  <div className="xb-head text-[10px] text-gray-700 leading-tight line-clamp-2 break-words">{m.name || "Untitled"}</div>
                  <div className="text-[10px] text-gray-400 whitespace-nowrap">{formatDateLabel(m.date)}</div>
                </div>
              </div>
            );
          })}
        </div>
      )}
      {!hasRange && milestones.length > 0 && (
        <p className="text-[10px] text-gray-400 mt-2">Set the start and PC dates (and milestone dates) above and in the milestones list for the timeline to scale to real dates — shown evenly spaced for now.</p>
      )}
    </div>
  );
}

/* ---------- print report ---------- */

// Filled circle — used everywhere a RAG light appears in the report.
function RptLight({ value }) {
  const rag = RAG[value] ?? RAG.green;
  return <span className="inline-block w-3 h-3 rounded-full align-middle" style={{ background: rag.dot }} />;
}

// Full cover header (first page) or compact repeat header (subsequent pages).
function RptHeader({ program, compact = false }) {
  const L = program.logos;
  if (compact) {
    return (
      <div className="pdf-header-band flex items-center gap-3 mb-3 pb-1.5" style={{ borderBottom: "1px solid #E5E7EB" }}>
        {L.consultant ? <img src={L.consultant} alt="" className="h-5 object-contain" /> : <span className="xb-head text-xs">XBURO</span>}
        <span className="h-3 w-px" style={{ background: "#D1D5DB" }} />
        {L.client ? <img src={L.client} alt="" className="h-5 object-contain" /> : <span className="xb-head text-xs">WDRC</span>}
        <span className="pdf-header-title xb-head text-xs flex-1 truncate" style={{ marginLeft: 4 }}>{program.name}</span>
        <span style={{ color: "#9CA3AF", fontSize: 9 }}>Wk ending {program.weekEnding || "—"} · Rev {program.rev}</span>
      </div>
    );
  }
  return (
    <div className="flex items-center justify-between pb-2 mb-4" style={{ borderBottom: "2px solid #000" }}>
      <div className="flex items-center gap-3 shrink-0">
        {L.consultant ? <img src={L.consultant} alt="" className="h-9 object-contain" style={{ maxWidth: 120 }} /> : <span className="xb-head text-sm">XBURO</span>}
        <span className="h-6 w-px" style={{ background: "#D1D5DB" }} />
        {L.client ? <img src={L.client} alt="" className="h-9 object-contain" style={{ maxWidth: 120 }} /> : <span className="xb-head text-sm">WDRC</span>}
      </div>
      <h1 className="xb-head text-xl text-center flex-1 px-4">{program.name}</h1>
      <div className="text-right shrink-0" style={{ fontSize: 10, color: "#6B7280" }}>
        <div>Week ending {program.weekEnding || "—"}</div>
        <div>Rev {program.rev}</div>
        <div>{new Date().toLocaleDateString(undefined, { day: "2-digit", month: "short", year: "numeric" })}</div>
      </div>
    </div>
  );
}

// Program-level Gantt (same logic as ProgramTimeline; print-styled, no card chrome).
function PrintProgramTimeline({ projects }) {
  const allDates = [];
  for (const p of projects) {
    for (const ph of p.phases ?? []) {
      const s = parseISODate(ph.start), e = parseISODate(ph.end);
      if (s != null) allDates.push(s);
      if (e != null) allDates.push(e);
    }
  }
  if (allDates.length === 0) return null;

  const min = Math.min(...allDates), max = Math.max(...allDates);
  const span = max - min || 1;
  const todayPct = clampPct((Date.now() - min) / span);
  const ticks = buildAxisTicks(min, max);

  const legend = new Map();
  for (const p of projects) {
    (p.phases ?? []).forEach((ph, idx) => {
      const s = parseISODate(ph.start), e = parseISODate(ph.end);
      if (s == null || e == null || e <= s) return;
      const name = ph.name || "Untitled";
      if (!legend.has(name)) legend.set(name, PHASE_PALETTE[idx % PHASE_PALETTE.length]);
    });
  }

  return (
    <div>
      <div className="xb-head mb-2" style={{ fontSize: 9, textTransform: "uppercase", letterSpacing: "0.06em", color: "#9CA3AF" }}>Program Timeline</div>
      <div className="flex flex-wrap gap-x-3 gap-y-1 mb-3" style={{ fontSize: 10, color: "#6B7280" }}>
        {Array.from(legend, ([name, color]) => (
          <span key={name} className="flex items-center gap-1">
            <span className="inline-block w-2 h-2 rounded-sm" style={{ background: color }} /> {name}
          </span>
        ))}
        <span className="flex items-center gap-1">
          <span className="inline-block w-2 h-2 rounded-sm" style={{ background: TODAY_COLOR }} /> Today
        </span>
      </div>
      <div className="relative">
        <div className="absolute" style={{
          left: `calc(8rem + (100% - 8rem) * ${todayPct / 100})`,
          top: 0, bottom: 0, width: 1,
          background: TODAY_COLOR, opacity: 0.5, transform: "translateX(-50%)",
        }} />
        <div style={{ display: "grid", gridTemplateColumns: "8rem 1fr", rowGap: 4 }}>
          <div />
          <div className="relative mb-1" style={{ height: 16, fontSize: 9, color: "#9CA3AF" }}>
            {ticks.map((t, i) => (
              <span key={i} className="absolute whitespace-nowrap" style={{ left: `${t.pct}%`, transform: tickAnchorTransform(i, ticks.length) }}>{t.label}</span>
            ))}
          </div>
          {projects.map((p) => {
            const valid = (p.phases ?? [])
              .map((ph, idx) => ({ idx, name: ph.name, startRaw: ph.start, endRaw: ph.end, s: parseISODate(ph.start), e: parseISODate(ph.end) }))
              .filter((ph) => ph.s != null && ph.e != null && ph.e > ph.s);
            if (valid.length === 0) return null;
            const { placed, laneCount } = layoutPhaseLanes(valid);
            const rowH = laneCount * LANE_HEIGHT + (laneCount - 1) * LANE_GAP;
            return (
              <>
                <div key={`${p.id}-label`} className="truncate pr-2 self-center" style={{ fontSize: 10, color: "#4B5563" }}>{p.name || "Untitled"}</div>
                <div key={`${p.id}-bars`} className="relative rounded-sm" style={{ height: rowH, background: "#F9FAFB" }}>
                  {placed.map((ph) => {
                    const left = clampPct((ph.s - min) / span);
                    const width = clampPct((ph.e - min) / span) - left;
                    return (
                      <div key={ph.idx} title={`${ph.name || "Phase"}: ${formatDateLabel(ph.startRaw)} – ${formatDateLabel(ph.endRaw)}`}
                        className="absolute rounded-sm"
                        style={{ left: `${left}%`, width: `${width}%`, top: ph.lane * (LANE_HEIGHT + LANE_GAP), height: LANE_HEIGHT, background: PHASE_PALETTE[ph.idx % PHASE_PALETTE.length] }} />
                    );
                  })}
                </div>
              </>
            );
          })}
        </div>
      </div>
    </div>
  );
}

// Simplified ConstructionTimeline for print — same layout logic, no date inputs.
function PrintMilestoneTimeline({ p }) {
  const start = parseISODate(p.startDate);
  const pc = parseISODate(p.pcDate);
  const hasRange = start != null && pc != null && pc > start;
  const milestones = p.milestones.filter((m) => m.name || m.date);
  if (milestones.length === 0) return null;

  const todayPct = hasRange ? clampPct((Date.now() - start) / (pc - start)) : null;
  const positioned = milestones.map((m, i) => {
    const d = parseISODate(m.date);
    const pct = hasRange && d != null
      ? clampPct((d - start) / (pc - start))
      : milestones.length > 1 ? (i / (milestones.length - 1)) * 100 : 50;
    return { ...m, pct };
  });

  return (
    <div>
      <div className="xb-head mb-1" style={{ fontSize: 9, textTransform: "uppercase", letterSpacing: "0.06em", color: "#9CA3AF" }}>
        Construction program
        {p.startDate && p.pcDate && (
          <span style={{ fontFamily: "'Segoe UI Light','Segoe UI',system-ui,sans-serif", fontWeight: 300, marginLeft: 6, color: "#D1D5DB" }}>
            {formatDateLabel(p.startDate)} → {formatDateLabel(p.pcDate)}
          </span>
        )}
      </div>
      <div className="relative mx-1" style={{ height: 72 }}>
        <div className="absolute" style={{ top: "50%", left: 0, right: 0, height: 1, background: "#D1D5DB", transform: "translateY(-50%)" }} />
        {todayPct != null && (
          <div className="absolute" style={{ top: 0, bottom: 0, left: `${todayPct}%`, width: 1, background: "#000", opacity: 0.2, transform: "translateX(-50%)" }} />
        )}
        {positioned.map((m, i) => {
          const edgeLeft = m.pct < 12;
          const edgeRight = m.pct > 88;
          const labelPos = edgeLeft ? { left: 0 } : edgeRight ? { right: 0 } : { transform: "translateX(-50%)" };
          return (
            <div key={m.id} className="absolute" style={{ top: "50%", left: `${m.pct}%`, transform: "translate(-50%,-50%)" }}>
              <div className="rounded-full border-2 border-white" style={{ width: 9, height: 9, background: MILESTONE_DOT_COLOR[m.code] || "#9CA3AF", boxShadow: "0 0 0 1px rgba(0,0,0,0.12)" }} />
              <div className="absolute w-20 text-center" style={{ ...labelPos, ...(i % 2 === 0 ? { bottom: "100%", marginBottom: 4 } : { top: "100%", marginTop: 4 }) }}>
                <div className="xb-head leading-tight" style={{ fontSize: 9, color: "#374151", wordBreak: "break-word" }}>{m.name || "Untitled"}</div>
                <div style={{ fontSize: 9, color: "#9CA3AF" }}>{formatDateLabel(m.date)}</div>
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}

// Single-project phase bar chart for the per-project report section.
// Same visual as PrintProgramTimeline but scoped to one project's phases.
function PrintProjectTimeline({ p }) {
  const valid = (p.phases ?? [])
    .map((ph, idx) => ({ idx, name: ph.name, startRaw: ph.start, endRaw: ph.end, s: parseISODate(ph.start), e: parseISODate(ph.end) }))
    .filter((ph) => ph.s != null && ph.e != null && ph.e > ph.s);
  if (valid.length === 0) return null;

  const allTimes = valid.flatMap((ph) => [ph.s, ph.e]);
  const min = Math.min(...allTimes), max = Math.max(...allTimes);
  const span = max - min || 1;
  const todayPct = clampPct((Date.now() - min) / span);
  const ticks = buildAxisTicks(min, max);
  const { placed, laneCount } = layoutPhaseLanes(valid);
  const rowH = laneCount * LANE_HEIGHT + (laneCount - 1) * LANE_GAP;

  return (
    <div>
      <div className="xb-head mb-1" style={{ fontSize: 9, textTransform: "uppercase", letterSpacing: "0.06em", color: "#9CA3AF" }}>Program</div>
      <div style={{ display: "flex", flexWrap: "wrap", gap: "3px 10px", marginBottom: 6, fontSize: 9, color: "#6B7280" }}>
        {valid.map((ph) => (
          <span key={ph.idx} style={{ display: "flex", alignItems: "center", gap: 4 }}>
            <span style={{ display: "inline-block", width: 8, height: 8, borderRadius: 2, background: PHASE_PALETTE[ph.idx % PHASE_PALETTE.length] }} />
            {ph.name || "Untitled"}
          </span>
        ))}
        <span style={{ display: "flex", alignItems: "center", gap: 4 }}>
          <span style={{ display: "inline-block", width: 8, height: 8, borderRadius: 2, background: TODAY_COLOR }} />
          Today
        </span>
      </div>
      <div style={{ position: "relative" }}>
        <div style={{ position: "absolute", top: 0, bottom: 0, left: `${todayPct}%`, width: 1, background: TODAY_COLOR, opacity: 0.7, transform: "translateX(-50%)", zIndex: 1 }} />
        <div style={{ position: "relative", height: 14, marginBottom: 3, fontSize: 9, color: "#9CA3AF" }}>
          {ticks.map((t, i) => (
            <span key={i} style={{ position: "absolute", left: `${t.pct}%`, transform: tickAnchorTransform(i, ticks.length), whiteSpace: "nowrap" }}>{t.label}</span>
          ))}
        </div>
        <div style={{ position: "relative", height: rowH, background: "#F9FAFB", borderRadius: 3 }}>
          {placed.map((ph) => {
            const left = clampPct((ph.s - min) / span);
            const width = clampPct((ph.e - min) / span) - left;
            return (
              <div key={ph.idx}
                title={`${ph.name || "Phase"}: ${formatDateLabel(ph.startRaw)} – ${formatDateLabel(ph.endRaw)}`}
                style={{ position: "absolute", left: `${left}%`, width: `${width}%`, top: ph.lane * (LANE_HEIGHT + LANE_GAP), height: LANE_HEIGHT, background: PHASE_PALETTE[ph.idx % PHASE_PALETTE.length], borderRadius: 3 }}
              />
            );
          })}
        </div>
      </div>
    </div>
  );
}

function approvalLabel(status) {
  return APPROVAL_STATUSES.find((s) => s.value === status)?.label ?? "Not started";
}

const ACTION_STATUS_LABELS = { new: "New", carried: "Carried over" };

// `due` is freeform text (placeholder "DD Mon", no year) rather than an ISO date, so
// this is a best-effort parse: try it as-is first, then retry with the current year
// appended for browsers that can't parse a bare day+month.
function parseDueDate(due) {
  if (!due) return null;
  const direct = Date.parse(due);
  if (!Number.isNaN(direct)) return direct;
  const withYear = Date.parse(`${due} ${new Date().getFullYear()}`);
  return Number.isNaN(withYear) ? null : withYear;
}
function isOverdue(due) {
  const t = parseDueDate(due);
  if (t == null) return false;
  const startOfToday = new Date();
  startOfToday.setHours(0, 0, 0, 0);
  return t < startOfToday.getTime();
}

function KeyActionsSummary({ projects }) {
  const groups = projects
    .map((p) => ({ p, rows: p.actions.filter((a) => !a.closed) }))
    .filter((g) => g.rows.length > 0);
  const totalOpen = groups.reduce((sum, g) => sum + g.rows.length, 0);
  if (totalOpen === 0) return null;

  // Each project's action list is its own data-pdf-block="group" so the PDF exporter
  // can move it — or split it row-by-row — onto a continuation page independently,
  // rather than the whole (potentially very long) summary being one atomic block.
  return (
    <>
      <div data-pdf-block="atomic" className="mt-4 break-inside-avoid">
        <h2 className="xb-head text-sm mb-0.5">Key actions</h2>
        <p className="text-xs mb-2" style={{ color: "#6B7280" }}>
          {totalOpen} open action{totalOpen === 1 ? "" : "s"} across {groups.length} project{groups.length === 1 ? "" : "s"}
        </p>
      </div>
      {groups.map(({ p, rows }) => (
        <div key={p.id} data-pdf-block="group" className="mt-3 break-inside-avoid">
          <h3 data-pdf-group-label className="xb-head text-xs pb-0.5" style={{ borderBottom: "1px solid #D1D5DB" }}>{p.name || "Untitled"}</h3>
          <table className="w-full mt-1 text-xs border-collapse">
            <thead><tr className="text-left" style={{ color: "#9CA3AF" }}>
              <th className="py-1 pr-2 font-normal">Action</th>
              <th className="py-1 px-2 font-normal">Owner</th>
              <th className="py-1 px-2 font-normal">Due</th>
              <th className="py-1 pl-2 font-normal">Status</th>
            </tr></thead>
            <tbody>
              {rows.map((a) => {
                const overdue = isOverdue(a.due);
                return (
                  <tr key={a.id} data-pdf-row style={{ borderBottom: "1px solid #F3F4F6" }}>
                    <td className="py-1 pr-2">{a.text}</td>
                    <td className="py-1 px-2 whitespace-nowrap" style={{ color: "#6B7280" }}>{a.owner}</td>
                    <td className="py-1 px-2 whitespace-nowrap" style={{ color: overdue ? "#C81E1E" : "#000" }}>
                      {a.due}
                      {overdue && (
                        <span className="xb-head ml-1 rounded px-1 py-0.5 text-[9px]" style={{ background: "#FDECEC", color: "#C81E1E" }}>Overdue</span>
                      )}
                    </td>
                    <td className="py-1 pl-2 whitespace-nowrap" style={{ color: "#6B7280" }}>{ACTION_STATUS_LABELS[a.status]}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      ))}
    </>
  );
}

function PrintReport({ state, openCount, reportRef }) {
  const totalBudget = state.projects.reduce((sum, p) => sum + (Number(p.budgetAmount) || 0), 0);
  const tbcCount   = state.projects.filter((p) => p.budgetTbc).length;
  const atRisk     = state.projects.filter((p) => p.health === "amber").length;
  const issues     = state.projects.filter((p) => p.health === "red").length;
  const located    = state.projects.filter((p) => Number.isFinite(p.lat) && Number.isFinite(p.lng));
  const staticMapUrl = buildStaticMapUrl(located);
  const hasTimeline  = state.projects.some((p) => (p.phases ?? []).some((ph) => ph.start && ph.end));

  const S = { fontSize: 10 }; // base cell font
  const PAGE = { breakBefore: "page", pageBreakBefore: "always" };
  const AVOID = { breakInside: "avoid", pageBreakInside: "avoid" };
  const TH = { fontFamily: "'Segoe UI Semibold','Segoe UI',system-ui,sans-serif", fontWeight: 600, textAlign: "left", fontSize: 9, textTransform: "uppercase", letterSpacing: "0.04em", color: "#9CA3AF", borderBottom: "1px solid #E5E7EB", padding: "4px 6px 4px 0" };
  const TD = { ...S, padding: "4px 6px 4px 0", borderBottom: "1px solid #F3F4F6", verticalAlign: "top" };

  return (
    <div ref={reportRef} className="xb-root hidden print:block"
      style={{ printColorAdjust: "exact", WebkitPrintColorAdjust: "exact", fontSize: 10, background: "#fff", color: "#000" }}>

      {/* Cloned onto any continuation page the PDF exporter creates when a section's
          content overflows one page — see paginateReport() in exportPdf.js. This
          template itself is never shown (display:none, and native print never
          reaches it since nothing here has a break-before onto it). */}
      <div data-pdf-header-template style={{ display: "none" }}>
        <RptHeader program={state.program} compact />
      </div>

      {/* ── Section 1: Cover + program summary ──────────────────── */}
      <div className="pdf-page">
      <div data-pdf-block="atomic"><RptHeader program={state.program} /></div>

      {/* KPI strip */}
      <div data-pdf-block="atomic" style={{ display: "grid", gridTemplateColumns: "repeat(4,1fr)", gap: 8, marginBottom: 12 }}>
        {[
          ["Total projects", state.projects.length],
          ["Program budget", tbcCount > 0 ? `${formatMoney(totalBudget)} (${tbcCount} TBC)` : formatMoney(totalBudget)],
          ["At risk", atRisk],
          ["Issues", issues],
        ].map(([label, value]) => (
          <div key={label} style={{ border: "1px solid #E5E7EB", borderRadius: 4, padding: "6px 8px" }}>
            <div className="xb-head" style={{ fontSize: 9, textTransform: "uppercase", letterSpacing: "0.05em", color: "#9CA3AF" }}>{label}</div>
            <div className="xb-head" style={{ fontSize: 16, marginTop: 2 }}>{value}</div>
          </div>
        ))}
      </div>

      {/* Projects table — tagged as a splittable group so a long project list moves
          onto continuation pages row-by-row instead of being clipped mid-table. */}
      <div data-pdf-block="group" style={{ marginBottom: 12 }}>
      <table style={{ width: "100%", borderCollapse: "collapse" }}>
        <thead>
          <tr style={{ background: "#000", color: "#fff" }}>
            {["Project / Phase", "Budget", "Design", "Program", "Budget", "Risk", "Next milestone", "Open"].map((h, i) => (
              <th key={i} className="xb-head" style={{ padding: "5px 6px", fontSize: 9, textAlign: i >= 3 && i <= 5 ? "center" : "left" }}>{h}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {state.projects.map((p) => (
            <tr key={p.id} data-pdf-row style={{ borderBottom: "1px solid #E5E7EB", ...AVOID }}>
              <td style={{ ...TD, paddingLeft: 6 }}>
                <span className="xb-head">{p.name || "Untitled"}</span>
                {p.phase && <div style={{ color: "#9CA3AF", fontSize: 9 }}>{p.phase}</div>}
              </td>
              <td style={{ ...TD }}>{p.budgetTbc ? "TBC" : formatMoney(p.budgetAmount)}</td>
              <td style={{ ...TD }}>{p.designStatus || "—"}</td>
              <td style={{ ...TD, textAlign: "center" }}><RptLight value={p.health} /></td>
              <td style={{ ...TD, textAlign: "center" }}><RptLight value={p.budgetHealth} /></td>
              <td style={{ ...TD, textAlign: "center" }}><RptLight value={p.riskHealth} /></td>
              <td style={{ ...TD }}>{p.nextMilestone}{p.nextDate && <span style={{ color: "#9CA3AF" }}> · {p.nextDate}</span>}</td>
              <td style={{ ...TD, textAlign: "center" }}>{openCount(p)}</td>
            </tr>
          ))}
        </tbody>
        <tfoot>
          <tr style={{ borderTop: "2px solid #000" }}>
            <td className="xb-head" style={{ padding: "5px 6px", fontSize: 10 }}>Program total</td>
            <td className="xb-head" style={{ padding: "5px 6px", fontSize: 10 }}>
              {tbcCount > 0 ? `${formatMoney(totalBudget)} (${tbcCount} TBC)` : formatMoney(totalBudget)}
            </td>
            <td colSpan={6} />
          </tr>
        </tfoot>
      </table>
      </div>

      {/* Since last week */}
      {(state.sinceLastWeek.met || state.sinceLastWeek.slipped || state.sinceLastWeek.risks) && (
        <div data-pdf-block="atomic" style={{ marginBottom: 10, ...AVOID }}>
          <div className="xb-head" style={{ fontSize: 9, textTransform: "uppercase", letterSpacing: "0.05em", color: "#9CA3AF", marginBottom: 4 }}>Since last week</div>
          <div style={{ display: "grid", gridTemplateColumns: "repeat(3,1fr)", gap: 8, fontSize: 10 }}>
            {state.sinceLastWeek.met && <div><span style={{ color: "#9CA3AF" }}>Milestones met: </span>{state.sinceLastWeek.met}</div>}
            {state.sinceLastWeek.slipped && <div><span style={{ color: "#9CA3AF" }}>Slipped: </span>{state.sinceLastWeek.slipped}</div>}
            {state.sinceLastWeek.risks && <div><span style={{ color: "#9CA3AF" }}>New risks: </span>{state.sinceLastWeek.risks}</div>}
          </div>
        </div>
      )}

      {/* Agreed priorities */}
      {state.priorities.some(Boolean) && (
        <div data-pdf-block="atomic" style={{ marginBottom: 8, ...AVOID }}>
          <div className="xb-head" style={{ fontSize: 9, textTransform: "uppercase", letterSpacing: "0.05em", color: "#9CA3AF", marginBottom: 4 }}>Agreed priorities</div>
          <ol style={{ listStyle: "decimal inside", padding: 0, margin: 0, fontSize: 10 }}>
            {state.priorities.filter(Boolean).map((pr, i) => <li key={i} style={{ marginBottom: 2 }}>{pr}</li>)}
          </ol>
        </div>
      )}
      </div>{/* end pdf-page section 1 */}

      {/* ── Section 2: Timeline + map ────────────────────────────── */}
      {(hasTimeline || staticMapUrl) && (
        <div className="pdf-page" style={PAGE}>
          <div data-pdf-block="atomic"><RptHeader program={state.program} compact /></div>
          {hasTimeline && (
            <div data-pdf-block="atomic" style={{ marginBottom: 20, ...AVOID }}>
              <PrintProgramTimeline projects={state.projects} />
            </div>
          )}
          {staticMapUrl && (
            <div data-pdf-block="atomic" style={AVOID}>
              <div className="xb-head" style={{ fontSize: 9, textTransform: "uppercase", letterSpacing: "0.05em", color: "#9CA3AF", marginBottom: 6 }}>Project locations</div>
              <img src={staticMapUrl} alt="Project locations map" crossOrigin="anonymous"
                style={{ width: "100%", maxHeight: 340, objectFit: "contain", borderRadius: 4, border: "1px solid #E5E7EB" }} />
            </div>
          )}
        </div>
      )}

      {/* ── Section 3+: Per-project pages ───────────────────────── */}
      {state.projects.map((p) => {
        const openActions = p.actions.filter((a) => !a.closed);
        const risks = p.keyRisks.filter((r) => r.item);
        return (
          <div key={p.id} className="pdf-page" style={PAGE}>
            <div data-pdf-block="atomic"><RptHeader program={state.program} compact /></div>

            {/* Project title row */}
            <div data-pdf-block="atomic" className="flex items-baseline gap-3" style={{ borderBottom: "1px solid #E5E7EB", paddingBottom: 6, marginBottom: 10 }}>
              <span className="xb-head" style={{ fontSize: 14 }}>{p.name || "Untitled"}</span>
              {p.phase && <span style={{ color: "#9CA3AF", fontSize: 10 }}>{p.phase}</span>}
            </div>

            {/* Status cards row */}
            <div data-pdf-block="atomic" style={{ display: "grid", gridTemplateColumns: "repeat(3,1fr)", gap: 8, marginBottom: 10, ...AVOID }}>
              <div style={{ border: "1px solid #E5E7EB", borderRadius: 4, padding: "6px 8px" }}>
                <div className="xb-head" style={{ fontSize: 9, textTransform: "uppercase", letterSpacing: "0.05em", color: "#9CA3AF", marginBottom: 4 }}>Status lights</div>
                <div style={{ display: "flex", gap: 12, fontSize: 10, color: "#4B5563" }}>
                  {[["Program", p.health], ["Budget", p.budgetHealth], ["Risk", p.riskHealth]].map(([label, value]) => (
                    <span key={label} style={{ display: "flex", alignItems: "center", gap: 4 }}>
                      <RptLight value={value} /> {label}
                    </span>
                  ))}
                </div>
              </div>
              <div style={{ border: "1px solid #E5E7EB", borderRadius: 4, padding: "6px 8px" }}>
                <div className="xb-head" style={{ fontSize: 9, textTransform: "uppercase", letterSpacing: "0.05em", color: "#9CA3AF", marginBottom: 4 }}>Schedule vs plan</div>
                <div className="xb-head" style={{ fontSize: 11 }}>{p.variance || "—"}</div>
              </div>
              <div style={{ border: "1px solid #E5E7EB", borderRadius: 4, padding: "6px 8px" }}>
                <div className="xb-head" style={{ fontSize: 9, textTransform: "uppercase", letterSpacing: "0.05em", color: "#9CA3AF", marginBottom: 4 }}>Next milestone</div>
                <div className="xb-head" style={{ fontSize: 11 }}>{p.nextMilestone || "—"}</div>
                {p.nextDate && <div style={{ fontSize: 9, color: "#9CA3AF" }}>{p.nextDate}</div>}
              </div>
            </div>

            {/* Design status stepper */}
            {(p.contractType || p.designStatus) && (
              <div data-pdf-block="atomic" style={{ marginBottom: 8, ...AVOID }}>
                <div className="xb-head" style={{ fontSize: 9, textTransform: "uppercase", letterSpacing: "0.05em", color: "#9CA3AF", marginBottom: 4 }}>Design status</div>
                <div style={{ display: "flex", alignItems: "center", gap: 3, fontSize: 10, flexWrap: "wrap" }}>
                  {stagesFor(p.contractType).map((stage, i, arr) => (
                    <span key={stage} style={{ display: "flex", alignItems: "center", gap: 3 }}>
                      <span className="pdf-design-chip xb-head" style={{ background: stage === p.designStatus ? ACCENT : "#F3F4F6", color: stage === p.designStatus ? "#000" : "#9CA3AF", borderRadius: 3, padding: "2px 6px", fontSize: 10 }}>
                        {stage}
                      </span>
                      {i < arr.length - 1 && <span style={{ color: "#D1D5DB", fontSize: 10 }}>›</span>}
                    </span>
                  ))}
                  {/* contract_type is free text at the DB level (no check constraint) — a
                      handful of older projects carry a value that predates this label map,
                      so look up the label and only render the parenthetical if it resolved
                      to something, instead of trusting p.contractType alone. */}
                  {CONTRACT_TYPE_LABELS[p.contractType] && <span style={{ color: "#9CA3AF", marginLeft: 6 }}>({CONTRACT_TYPE_LABELS[p.contractType]})</span>}
                </div>
              </div>
            )}

            {/* Budget */}
            <div data-pdf-block="atomic" style={{ marginBottom: 10, ...AVOID }}>
              <div className="xb-head" style={{ fontSize: 9, textTransform: "uppercase", letterSpacing: "0.05em", color: "#9CA3AF", marginBottom: 3 }}>Budget</div>
              <span className="xb-head" style={{ fontSize: 11 }}>{p.budgetTbc ? "TBC" : formatMoney(p.budgetAmount)}</span>
              {p.commitments && <span style={{ color: "#6B7280", marginLeft: 10, fontSize: 10 }}>Commitments: {formatMoney(p.commitments)}</span>}
              {p.payments && <span style={{ color: "#6B7280", marginLeft: 10, fontSize: 10 }}>Payments: {formatMoney(p.payments)}</span>}
            </div>

            {/* Phase bar chart (same visual as program overview timeline, single project) */}
            <div data-pdf-block="atomic" style={{ marginBottom: 10, ...AVOID }}>
              <PrintProjectTimeline p={p} />
            </div>

            {/* Approvals */}
            {p.approvals.length > 0 && (
              <div data-pdf-block="group" style={{ marginBottom: 10, ...AVOID }}>
                <div data-pdf-group-label className="xb-head" style={{ fontSize: 9, textTransform: "uppercase", letterSpacing: "0.05em", color: "#9CA3AF", marginBottom: 4 }}>Approvals</div>
                <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 10 }}>
                  <thead><tr>
                    <th style={TH}>Approval</th><th style={TH}>Status</th><th style={TH}>Date</th>
                  </tr></thead>
                  <tbody>
                    {p.approvals.map((a) => {
                      const st = APPROVAL_STATUSES.find((s) => s.value === a.status) ?? APPROVAL_STATUSES[0];
                      return (
                        <tr key={a.id} data-pdf-row style={AVOID}>
                          <td style={TD}>{a.name || "—"}</td>
                          <td style={TD}>
                            <span className="pdf-status-pill xb-head" style={{ background: st.bg, color: st.fg, borderRadius: 3, padding: "1px 5px", fontSize: 9 }}>{st.label}</span>
                          </td>
                          <td style={{ ...TD, color: "#9CA3AF" }}>{a.date || "—"}</td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}

            {/* Key risks */}
            {risks.length > 0 && (
              <div data-pdf-block="group" style={{ marginBottom: 10, ...AVOID }}>
                <div data-pdf-group-label className="xb-head" style={{ fontSize: 9, textTransform: "uppercase", letterSpacing: "0.05em", color: "#9CA3AF", marginBottom: 4 }}>Key risks / issues</div>
                <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 10 }}>
                  <thead><tr>
                    <th style={{ ...TH, width: "35%" }}>Item</th>
                    <th style={{ ...TH, width: "15%" }}>Owner</th>
                    <th style={{ ...TH, width: "30%" }}>Treatment</th>
                    <th style={{ ...TH, width: "20%" }}>Decision needed</th>
                  </tr></thead>
                  <tbody>
                    {risks.map((r) => (
                      <tr key={r.id} data-pdf-row style={AVOID}>
                        <td style={TD}>{r.item}</td>
                        <td style={{ ...TD, color: "#6B7280", whiteSpace: "nowrap" }}>{r.owner}</td>
                        <td style={{ ...TD, color: "#6B7280" }}>{r.treatment}</td>
                        <td style={{ ...TD, color: "#6B7280" }}>{r.decision_needed}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}

            {/* Open actions */}
            {openActions.length === 0 ? (
              <div data-pdf-block="atomic" style={AVOID}>
                <div className="xb-head" style={{ fontSize: 9, textTransform: "uppercase", letterSpacing: "0.05em", color: "#9CA3AF", marginBottom: 4 }}>
                  Open actions (0)
                </div>
                <div style={{ fontSize: 10, color: "#D1D5DB" }}>No open actions.</div>
              </div>
            ) : (
              <div data-pdf-block="group" style={AVOID}>
                <div data-pdf-group-label className="xb-head" style={{ fontSize: 9, textTransform: "uppercase", letterSpacing: "0.05em", color: "#9CA3AF", marginBottom: 4 }}>
                  Open actions ({openActions.length})
                </div>
                <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 10 }}>
                  <thead><tr>
                    <th style={TH}>Action</th><th style={TH}>Owner</th><th style={TH}>Due</th><th style={TH}>Status</th>
                  </tr></thead>
                  <tbody>
                    {openActions.map((a) => {
                      const overdue = isOverdue(a.due);
                      return (
                        <tr key={a.id} data-pdf-row style={AVOID}>
                          <td style={TD}>{a.text}</td>
                          <td style={{ ...TD, color: "#6B7280", whiteSpace: "nowrap" }}>{a.owner}</td>
                          <td style={{ ...TD, whiteSpace: "nowrap", ...(overdue ? { color: "#C81E1E" } : { color: "#6B7280" }) }}>
                            {a.due}
                            {overdue && (
                              <span className="xb-head" style={{ marginLeft: 4, background: "#FDECEC", color: "#C81E1E", borderRadius: 3, padding: "0 4px", fontSize: 9 }}>Overdue</span>
                            )}
                          </td>
                          <td style={{ ...TD, color: "#6B7280", whiteSpace: "nowrap" }}>{ACTION_STATUS_LABELS[a.status]}</td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        );
      })}

      {/* ── Key actions summary ──────────────────────────────────── */}
      <div className="pdf-page" style={PAGE}>
        <div data-pdf-block="atomic"><RptHeader program={state.program} compact /></div>
        <KeyActionsSummary projects={state.projects} />
      </div>
    </div>
  );
}

/* ---------- public share view (no auth, /share/:token) ---------- */
function ReadOnlyLight({ value, title }) {
  const rag = RAG[value] ?? RAG.green;
  return (
    <span title={`${title} — ${rag.label}`} className="grid h-5 w-5 place-items-center rounded-full mx-auto">
      <Circle size={9} fill={rag.dot} stroke="none" />
    </span>
  );
}

// Sealed, single-program view — this is the entire contract for /share/:token and
// must hold regardless of whether the visitor also happens to have an authenticated
// session elsewhere in the same browser:
//   - the ONLY network call this component (or anything it renders) makes is
//     db.getSharedProgram(token), i.e. the get_shared_program RPC — no other RPC,
//     no direct table query, no loading of the viewer's own program list.
//   - nothing rendered here is a link, button, or onClick that reaches "/", a
//     program route, or another share token — no nav, no switcher, no Team/admin,
//     no sign-in prompt, no roll-week, no edit controls. ReadOnlyLight below is a
//     <span>, not a <button>, on purpose.
// Adding any interactive element or extra data fetch here breaks that contract.
export function ShareView({ token }) {
  const [data, setData] = useState(undefined); // undefined = loading, null = not active
  const [error, setError] = useState("");

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const result = await db.getSharedProgram(token);
        if (!cancelled) setData(result);
      } catch (e) {
        if (!cancelled) setError(e.message || "Couldn't load this shared program.");
      }
    })();
    return () => { cancelled = true; };
  }, [token]);

  if (error) return <div className="min-h-screen grid place-items-center bg-gray-100 p-6 text-sm text-red-500">{error}</div>;
  if (data === undefined) return <div className="min-h-screen grid place-items-center bg-gray-100 text-gray-400 text-sm">Loading…</div>;
  if (data === null) {
    return (
      <div className="xb-root min-h-screen grid place-items-center bg-gray-100 text-center p-6">
        <style>{CSS}</style>
        <div>
          <p className="text-sm text-gray-600">This share link isn't active.</p>
          <p className="text-xs text-gray-400 mt-1">Ask the program lead for a current link.</p>
        </div>
      </div>
    );
  }

  const { program, projects } = data;
  const L = program.logos;

  return (
    <div className="xb-root min-h-screen bg-gray-100 text-black">
      <style>{CSS}</style>
      <header className="bg-black text-white">
        <div className="flex items-center gap-4 px-5 py-3 flex-wrap">
          <div className="flex items-center gap-2.5">
            <div className="grid h-7 w-7 place-items-center rounded xb-accent xb-head text-sm">XB</div>
            <span className="xb-head text-[15px]">{program.name}</span>
          </div>
          <div className="hidden md:flex items-center gap-2 rounded bg-white px-2 py-1">
            {L.consultant ? <img src={L.consultant} alt="" className="h-6 object-contain" /> : <span className="xb-head text-[11px] text-gray-500">XBURO</span>}
            <span className="h-5 w-px bg-gray-200" />
            {L.client ? <img src={L.client} alt="" className="h-6 object-contain" /> : <span className="xb-head text-[11px] text-gray-500">WDRC</span>}
          </div>
          <div className="ml-auto flex items-center gap-2 text-xs text-gray-300">
            <span className="rounded bg-gray-800 px-2 py-1">Week ending {program.weekEnding || "—"}</span>
            <span className="rounded bg-gray-800 px-2 py-1">Rev {program.rev}</span>
          </div>
        </div>
      </header>

      <div className="flex items-center gap-2 bg-amber-50 text-amber-700 text-xs px-4 py-2 border-b border-amber-100">
        <Circle size={8} fill="#F59E0B" stroke="none" /> Read-only shared view — no sign-in, no edit access.
      </div>

      <main className="max-w-5xl mx-auto p-6">
        <div className="overflow-hidden rounded-lg border border-gray-200 bg-white">
          <div className="xb-head grid grid-cols-12 gap-2 bg-black px-4 py-2.5 text-[11px] uppercase tracking-wide text-gray-300">
            <div className="col-span-4">Project / phase</div>
            <div className="col-span-1 text-center">Design Status</div>
            <div className="col-span-1 text-center">Program</div>
            <div className="col-span-1 text-center">Budget</div>
            <div className="col-span-1 text-center">Risk</div>
            <div className="col-span-4">Next key milestone</div>
          </div>
          {projects.map((p) => (
            <div key={p.id} className="grid grid-cols-12 gap-2 items-center border-t border-gray-100 px-4 py-3 text-sm">
              <div className="col-span-4">
                <div className="xb-head text-black">{p.name || "Untitled"}</div>
                <div className="text-xs text-gray-400">{p.phase || "—"}</div>
              </div>
              <div className="col-span-1 text-center">
                <span className="xb-head rounded bg-gray-100 text-gray-600 px-1.5 py-0.5 text-xs" title={p.designStatus ? DESIGN_LABELS[p.designStatus] : "Not set"}>
                  {p.designStatus || "—"}
                </span>
              </div>
              <div className="col-span-1"><ReadOnlyLight value={p.health} title="Program" /></div>
              <div className="col-span-1"><ReadOnlyLight value={p.budgetHealth} title="Budget" /></div>
              <div className="col-span-1"><ReadOnlyLight value={p.riskHealth} title="Risk" /></div>
              <div className="col-span-4 text-xs text-gray-600">{p.nextMilestone || "—"}{p.nextDate && ` · ${p.nextDate}`}</div>
            </div>
          ))}
          {projects.length === 0 && <div className="px-4 py-3 text-xs text-gray-300">No projects.</div>}
        </div>

        <ProgramTimeline projects={projects} />
      </main>
    </div>
  );
}

/* ---------- program hub (landing screen after sign-in) ---------- */
function HubRagSummary({ health }) {
  const hasAny = RAG_ORDER.some((key) => health[key] > 0);
  if (!hasAny) return <span className="text-xs text-gray-300">No projects</span>;
  return (
    <div className="flex items-center gap-2.5 text-xs text-gray-500">
      {RAG_ORDER.map((key) => health[key] > 0 && (
        <span key={key} className="flex items-center gap-1">
          <Circle size={8} fill={RAG[key].dot} stroke="none" /> {health[key]}
        </span>
      ))}
    </div>
  );
}

/* ---------- access approval (admin) ---------- */
function timeAgo(iso) {
  if (!iso) return "—";
  const mins = Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 60000));
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.round(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  return `${Math.round(hours / 24)}d ago`;
}

// Shared by the approve-request and invite flows. Self-contained — loads its own
// program/project list and reports the current payload up via onChange on every
// change, rather than being a controlled input, since neither caller needs to seed
// it with an existing value.
function AssignmentPicker({ onChange }) {
  const [programs, setPrograms] = useState(null);
  const [loadErr, setLoadErr] = useState("");
  const [programRoles, setProgramRoles] = useState({}); // programId -> role, present only if checked
  const [projectSel, setProjectSel] = useState({}); // projectId -> { discipline, allocationPct }, present only if checked

  useEffect(() => {
    (async () => {
      try {
        const rows = await db.adminListProgramsProjects();
        const byProgram = new Map();
        for (const r of rows) {
          if (!byProgram.has(r.program_id)) {
            byProgram.set(r.program_id, { programId: r.program_id, programName: r.program_name, projects: [] });
          }
          if (r.project_id) byProgram.get(r.program_id).projects.push({ projectId: r.project_id, projectName: r.project_name });
        }
        setPrograms([...byProgram.values()]);
      } catch (e) {
        setLoadErr(e.message);
      }
    })();
  }, []);

  useEffect(() => {
    onChange({
      programs: Object.entries(programRoles).map(([program_id, role]) => ({ program_id, role })),
      projects: Object.entries(projectSel).map(([project_id, v]) => ({
        project_id,
        discipline: v.discipline.trim() || null,
        allocation_pct: v.allocationPct === "" ? null : Number(v.allocationPct),
      })),
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [programRoles, projectSel]);

  const toggleProgram = (programId, checked) => {
    setProgramRoles((prev) => {
      const next = { ...prev };
      if (checked) next[programId] = next[programId] ?? "pm";
      else delete next[programId];
      return next;
    });
  };
  const toggleProject = (projectId, checked) => {
    setProjectSel((prev) => {
      const next = { ...prev };
      if (checked) next[projectId] = next[projectId] ?? { discipline: "", allocationPct: "" };
      else delete next[projectId];
      return next;
    });
  };
  const setProjectField = (projectId, patch) => {
    setProjectSel((prev) => ({ ...prev, [projectId]: { ...prev[projectId], ...patch } }));
  };

  if (loadErr) return <p className="text-xs text-red-500">{loadErr}</p>;
  if (!programs) return <p className="text-xs text-gray-400">Loading programs…</p>;

  return (
    <div className="max-h-72 overflow-y-auto rounded border border-gray-200 divide-y divide-gray-100">
      {programs.map((pr) => (
        <div key={pr.programId} className="p-2.5">
          <label className="flex items-center gap-2 text-sm">
            <input type="checkbox" checked={pr.programId in programRoles} onChange={(e) => toggleProgram(pr.programId, e.target.checked)} />
            <span className="xb-head flex-1 truncate">{pr.programName || "Untitled program"}</span>
            {pr.programId in programRoles && (
              <select value={programRoles[pr.programId]} onChange={(e) => setProgramRoles((prev) => ({ ...prev, [pr.programId]: e.target.value }))}
                className="rounded border border-gray-200 bg-white px-1.5 py-0.5 text-xs outline-none">
                <option value="pm">PM</option>
                <option value="lead">Lead</option>
              </select>
            )}
          </label>
          {pr.projects.length > 0 && (
            <div className="mt-1.5 ml-6 space-y-1">
              {pr.projects.map((proj) => (
                <div key={proj.projectId}>
                  <label className="flex items-center gap-2 text-xs text-gray-600">
                    <input type="checkbox" checked={proj.projectId in projectSel} onChange={(e) => toggleProject(proj.projectId, e.target.checked)} />
                    <span className="flex-1 truncate">{proj.projectName || "Untitled project"}</span>
                  </label>
                  {proj.projectId in projectSel && (
                    <div className="ml-6 mt-1 flex items-center gap-2">
                      <input value={projectSel[proj.projectId].discipline} onChange={(e) => setProjectField(proj.projectId, { discipline: e.target.value })}
                        placeholder="discipline (optional)" className="w-32 rounded border border-gray-200 px-1.5 py-0.5 text-[11px] outline-none" />
                      <input value={projectSel[proj.projectId].allocationPct} onChange={(e) => setProjectField(proj.projectId, { allocationPct: e.target.value })}
                        type="number" min="0" max="100" placeholder="alloc %" className="w-20 rounded border border-gray-200 px-1.5 py-0.5 text-[11px] outline-none" />
                    </div>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>
      ))}
      {programs.length === 0 && <p className="p-2.5 text-xs text-gray-300">No programs yet.</p>}
    </div>
  );
}

function ApproveDialog({ request, onCancel, onApproved }) {
  const [assignments, setAssignments] = useState({ programs: [], projects: [] });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const isEmpty = assignments.programs.length === 0 && assignments.projects.length === 0;

  const handleApprove = async () => {
    setBusy(true);
    setError("");
    try {
      await db.approveUser(request.user_id, assignments);
      await onApproved();
    } catch (e) {
      setError(e.message);
      setBusy(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/30 px-4">
      <div className="w-full max-w-md rounded-lg bg-white p-5 shadow-xl">
        <div className="xb-head text-sm text-black mb-1">Approve {request.email}</div>
        <p className="text-xs text-gray-400 mb-3">Choose which programs and projects they can access.</p>
        <AssignmentPicker onChange={setAssignments} />
        {isEmpty && (
          <p className="mt-2 text-[11px] text-gray-400">
            Approving with no assignments is allowed — they'll only see open-to-org programs until assigned.
          </p>
        )}
        {error && <p className="mt-2 text-xs text-red-500">{error}</p>}
        <div className="mt-4 flex justify-end gap-2">
          <button onClick={onCancel} disabled={busy} className="rounded border border-gray-200 px-3 py-1.5 text-sm text-gray-600 hover:bg-gray-50 disabled:opacity-50">
            Cancel
          </button>
          <button onClick={handleApprove} disabled={busy} className="xb-head rounded px-3 py-1.5 text-sm text-black disabled:opacity-50" style={{ background: ACCENT }}>
            {busy ? "Approving…" : "Approve"}
          </button>
        </div>
      </div>
    </div>
  );
}

function RejectDialog({ request, onCancel, onRejected }) {
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const handleReject = async () => {
    setBusy(true);
    setError("");
    try {
      await db.rejectUser(request.user_id, note.trim());
      await onRejected();
    } catch (e) {
      setError(e.message);
      setBusy(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/30 px-4">
      <div className="w-full max-w-sm rounded-lg bg-white p-5 shadow-xl">
        <div className="xb-head text-sm text-black mb-3">Reject {request.email}</div>
        <label className="block">
          <div className="text-[10px] text-gray-400 mb-0.5">Note (optional)</div>
          <textarea value={note} onChange={(e) => setNote(e.target.value)} rows={3}
            className="w-full rounded border border-gray-200 px-2 py-1.5 text-sm outline-none focus:ring-1" style={{ outlineColor: ACCENT }} />
        </label>
        {error && <p className="mt-2 text-xs text-red-500">{error}</p>}
        <div className="mt-4 flex justify-end gap-2">
          <button onClick={onCancel} disabled={busy} className="rounded border border-gray-200 px-3 py-1.5 text-sm text-gray-600 hover:bg-gray-50 disabled:opacity-50">
            Cancel
          </button>
          <button onClick={handleReject} disabled={busy} className="rounded border border-red-200 px-3 py-1.5 text-sm text-red-600 hover:bg-red-50 disabled:opacity-50">
            {busy ? "Rejecting…" : "Reject"}
          </button>
        </div>
      </div>
    </div>
  );
}

// Admin-created external accounts (admin-password-account) are approved immediately
// by the Edge Function itself and never show up here pending — a provider === "email"
// row reaching this list got here through Supabase's own sign-up endpoint directly
// (there is no sign-up form in this app), so it's flagged distinctly: still
// approvable, but the admin should know it wasn't something they created themselves.
function RequestEmailCell({ request: r }) {
  const isPassword = r.provider === "email";
  return (
    <div>
      <span className="truncate">{r.email}</span>
      {isPassword && (
        <span className="xb-head ml-1.5 rounded px-1.5 py-0.5 text-[9px] uppercase tracking-wide text-gray-500" style={{ background: "#F3F4F6" }}>
          Password
        </span>
      )}
      {isPassword && !r.email_confirmed && (
        <span className="ml-1.5 text-[10px] text-amber-600">Self-registered (unverified)</span>
      )}
      {isPassword && (
        <div className="text-[10px] text-amber-600">Not created by an admin. Only approve if you know who this is.</div>
      )}
    </div>
  );
}

function RequestsTab() {
  const [requests, setRequests] = useState(null);
  const [loadErr, setLoadErr] = useState("");
  const [approving, setApproving] = useState(null);
  const [rejecting, setRejecting] = useState(null);

  const refresh = async () => {
    try { setRequests(await db.listAccessRequests()); } catch (e) { setLoadErr(e.message); }
  };
  useEffect(() => { refresh(); }, []);

  if (loadErr) return <p className="text-sm text-red-500">{loadErr}</p>;
  if (!requests) return <p className="text-sm text-gray-400">Loading…</p>;

  const pending = requests.filter((r) => r.status === "pending").sort((a, b) => new Date(a.requested_at) - new Date(b.requested_at));
  const rejected = requests.filter((r) => r.status === "rejected");

  return (
    <div>
      <div className="rounded-lg border border-gray-200 bg-white overflow-hidden">
        <div className="xb-head grid grid-cols-12 gap-2 bg-gray-50 px-3 py-2 text-[11px] uppercase tracking-wide text-gray-400 border-b border-gray-100">
          <div className="col-span-6">Email</div><div className="col-span-3">Requested</div><div className="col-span-3 text-right">Actions</div>
        </div>
        {pending.map((r) => (
          <div key={r.user_id} className="grid grid-cols-12 gap-2 items-center px-3 py-2 text-sm border-t border-gray-50">
            <div className="col-span-6 truncate">
              <RequestEmailCell request={r} />
            </div>
            <div className="col-span-3 text-gray-400 text-xs">{timeAgo(r.requested_at)}</div>
            <div className="col-span-3 flex justify-end gap-2">
              <button onClick={() => setApproving(r)} className="xb-head rounded px-2.5 py-1 text-xs text-black" style={{ background: ACCENT }}>Approve</button>
              <button onClick={() => setRejecting(r)} className="rounded border border-gray-200 px-2.5 py-1 text-xs text-gray-600 hover:bg-gray-50">Reject</button>
            </div>
          </div>
        ))}
        {pending.length === 0 && <div className="px-3 py-3 text-xs text-gray-300">No pending requests.</div>}
      </div>

      {rejected.length > 0 && (
        <div className="mt-5">
          <div className="xb-head text-[11px] uppercase tracking-wide text-gray-400 mb-2">Rejected</div>
          <div className="rounded-lg border border-gray-200 bg-white overflow-hidden">
            {rejected.map((r) => (
              <div key={r.user_id} className="grid grid-cols-12 gap-2 items-center px-3 py-2 text-sm border-t border-gray-50 first:border-t-0">
                <div className="col-span-6 truncate text-gray-500">
                  <RequestEmailCell request={r} />
                  {r.decision_note && <div className="text-[10px] text-gray-400 truncate">{r.decision_note}</div>}
                </div>
                <div className="col-span-3 text-gray-400 text-xs">{timeAgo(r.decided_at)}</div>
                <div className="col-span-3 flex justify-end">
                  <button onClick={() => setApproving(r)} className="xb-head rounded px-2.5 py-1 text-xs text-black" style={{ background: ACCENT }}>Approve</button>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {approving && (
        <ApproveDialog request={approving} onCancel={() => setApproving(null)} onApproved={async () => { setApproving(null); await refresh(); }} />
      )}
      {rejecting && (
        <RejectDialog request={rejecting} onCancel={() => setRejecting(null)} onRejected={async () => { setRejecting(null); await refresh(); }} />
      )}
    </div>
  );
}

function InvitesTab() {
  const [invites, setInvites] = useState(null);
  const [loadErr, setLoadErr] = useState("");
  const [email, setEmail] = useState("");
  const [assignments, setAssignments] = useState({ programs: [], projects: [] });
  const [busy, setBusy] = useState(false);
  const [formErr, setFormErr] = useState("");
  const [result, setResult] = useState("");
  // Bumped on a successful save to remount AssignmentPicker (which owns its own
  // selection state) — otherwise the previous invite's checked programs/projects
  // would silently carry over into the next one.
  const [pickerKey, setPickerKey] = useState(0);

  const refresh = async () => {
    try { setInvites(await db.listInvites()); } catch (e) { setLoadErr(e.message); }
  };
  useEffect(() => { refresh(); }, []);

  const submit = async (e) => {
    e.preventDefault();
    setBusy(true);
    setFormErr("");
    setResult("");
    try {
      const outcome = await db.upsertInvite(email.trim(), assignments);
      setResult(outcome === "applied" ? "Account already existed — access granted" : "Invite saved — access will apply on first sign-in");
      setEmail("");
      setAssignments({ programs: [], projects: [] });
      setPickerKey((k) => k + 1);
      await refresh();
    } catch (e) {
      setFormErr(e.message);
    } finally {
      setBusy(false);
    }
  };

  const revoke = async (inviteEmail) => {
    if (!window.confirm(`Revoke the invite for ${inviteEmail}?`)) return;
    try {
      await db.deleteInvite(inviteEmail);
      await refresh();
    } catch (e) { setLoadErr(e.message); }
  };

  return (
    <div>
      <form onSubmit={submit} className="rounded-lg border border-gray-200 bg-white p-4">
        <div className="max-w-xs">
          <div className="xb-head text-[10px] uppercase tracking-wide text-gray-400 mb-1.5">Email</div>
          <input value={email} onChange={(e) => setEmail(e.target.value)} type="email" required placeholder="name@company.com"
            className="w-full rounded border border-gray-200 px-2 py-1.5 text-sm outline-none focus:ring-1" style={{ outlineColor: ACCENT }} />
        </div>
        <div className="mt-3">
          <div className="xb-head text-[10px] uppercase tracking-wide text-gray-400 mb-1.5">Access</div>
          <AssignmentPicker key={pickerKey} onChange={setAssignments} />
        </div>
        <button type="submit" disabled={busy || !email.trim()} className="xb-head mt-3 rounded px-3 py-1.5 text-sm text-black disabled:opacity-50" style={{ background: ACCENT }}>
          {busy ? "Saving…" : "Save invite"}
        </button>
        {result && <p className="mt-2 text-xs" style={{ color: "#4F7A1F" }}>{result}</p>}
        {formErr && <p className="mt-2 text-xs text-red-500">{formErr}</p>}
      </form>

      <div className="mt-5 rounded-lg border border-gray-200 bg-white overflow-hidden">
        <div className="xb-head grid grid-cols-12 gap-2 bg-gray-50 px-3 py-2 text-[11px] uppercase tracking-wide text-gray-400 border-b border-gray-100">
          <div className="col-span-5">Email</div><div className="col-span-5">Access</div><div className="col-span-2 text-right">Revoke</div>
        </div>
        {loadErr && <div className="px-3 py-2 text-xs text-red-500">{loadErr}</div>}
        {!invites ? (
          <div className="px-3 py-2 text-xs text-gray-400">Loading…</div>
        ) : invites.length === 0 ? (
          <div className="px-3 py-2 text-xs text-gray-300">No outstanding invites.</div>
        ) : invites.map((inv) => {
          const progCount = inv.assignments?.programs?.length ?? 0;
          const projCount = inv.assignments?.projects?.length ?? 0;
          return (
            <div key={inv.email} className="grid grid-cols-12 gap-2 items-center px-3 py-2 text-sm border-t border-gray-50">
              <div className="col-span-5 truncate">{inv.email}</div>
              <div className="col-span-5 text-xs text-gray-500">{progCount} program{progCount === 1 ? "" : "s"}, {projCount} project{projCount === 1 ? "" : "s"}</div>
              <div className="col-span-2 text-right">
                <button onClick={() => revoke(inv.email)} className="rounded p-1 text-gray-300 hover:text-red-500 hover:bg-red-50"><X size={14} /></button>
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}

function DomainsTab() {
  const [domains, setDomains] = useState(null);
  const [loadErr, setLoadErr] = useState("");
  const [newDomain, setNewDomain] = useState("");
  const [busy, setBusy] = useState(false);
  const [addErr, setAddErr] = useState("");

  const refresh = async () => {
    try { setDomains(await db.listAutoApproveDomains()); } catch (e) { setLoadErr(e.message); }
  };
  useEffect(() => { refresh(); }, []);

  const addDomain = async (e) => {
    e.preventDefault();
    setBusy(true);
    setAddErr("");
    try {
      await db.addAutoApproveDomain(newDomain.trim());
      setNewDomain("");
      await refresh();
    } catch (e) {
      setAddErr(e.message);
    } finally {
      setBusy(false);
    }
  };

  const removeDomain = async (domain) => {
    if (!window.confirm(`Stop auto-approving ${domain}?`)) return;
    try {
      await db.removeAutoApproveDomain(domain);
      await refresh();
    } catch (e) { setLoadErr(e.message); }
  };

  return (
    <div>
      <p className="text-xs text-gray-400 mb-3">
        Anyone signing in with these domains is approved automatically, but sees only open-to-org programs until
        assigned to projects.
      </p>
      <div className="rounded-lg border border-gray-200 bg-white overflow-hidden">
        {loadErr && <div className="px-3 py-2 text-xs text-red-500">{loadErr}</div>}
        {!domains ? (
          <div className="px-3 py-2 text-xs text-gray-400">Loading…</div>
        ) : domains.length === 0 ? (
          <div className="px-3 py-2 text-xs text-gray-300">No auto-approve domains.</div>
        ) : domains.map((d) => (
          <div key={d.domain} className="flex items-center justify-between px-3 py-2 text-sm border-t border-gray-50 first:border-t-0">
            <span>{d.domain}</span>
            <button onClick={() => removeDomain(d.domain)} className="rounded p-1 text-gray-300 hover:text-red-500 hover:bg-red-50"><X size={14} /></button>
          </div>
        ))}
      </div>
      <form onSubmit={addDomain} className="mt-4 flex items-end gap-3">
        <div className="flex-1 max-w-xs">
          <div className="xb-head text-[10px] uppercase tracking-wide text-gray-400 mb-1.5">Add domain</div>
          <input value={newDomain} onChange={(e) => setNewDomain(e.target.value)} required placeholder="company.com"
            className="w-full rounded border border-gray-200 px-2 py-1.5 text-sm outline-none focus:ring-1" style={{ outlineColor: ACCENT }} />
        </div>
        <button type="submit" disabled={busy || !newDomain.trim()} className="xb-head rounded px-3 py-1.5 text-sm text-black disabled:opacity-50" style={{ background: ACCENT }}>
          {busy ? "Adding…" : "Add"}
        </button>
      </form>
      {addErr && <p className="mt-1 text-xs text-red-500">{addErr}</p>}
    </div>
  );
}

function CopyButton({ value }) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      // Clipboard API unavailable/blocked — nothing to fall back to here; the
      // value is still visible and selectable in the field next to this button.
    }
  };
  return (
    <button type="button" onClick={copy} className="shrink-0 rounded border border-gray-200 px-2 py-1 text-xs text-gray-600 hover:bg-gray-50">
      {copied ? "Copied" : "Copy"}
    </button>
  );
}

// Shown once, right after create/reset — the temporary password is never stored or
// logged anywhere else, and this is the only place it's ever displayed. Closes only
// via Done (no backdrop click, no X) so an admin can't dismiss it by accident before
// copying it somewhere.
function TempPasswordModal({ email, tempPassword, onDone }) {
  const appUrl = window.location.origin;
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/30 px-4">
      <div className="w-full max-w-sm rounded-lg bg-white p-5 shadow-xl">
        <div className="xb-head text-sm text-black mb-1">Account ready</div>
        <p className="text-xs text-gray-500 mb-3">{email}</p>

        <div className="text-[10px] text-gray-400 mb-0.5">Temporary password</div>
        <div className="flex items-center gap-2 mb-3">
          <code className="flex-1 min-w-0 truncate rounded border border-gray-200 bg-gray-50 px-2 py-1.5 text-sm">{tempPassword}</code>
          <CopyButton value={tempPassword} />
        </div>

        <div className="text-[10px] text-gray-400 mb-0.5">App URL</div>
        <div className="flex items-center gap-2 mb-3">
          <code className="flex-1 min-w-0 truncate rounded border border-gray-200 bg-gray-50 px-2 py-1.5 text-sm">{appUrl}</code>
          <CopyButton value={appUrl} />
        </div>

        <p className="text-[11px] text-gray-400">
          This password won't be shown again. Send the link by email and the password separately (phone or text).
          They'll be asked to set their own password on first sign-in.
        </p>

        <div className="mt-4 flex justify-end">
          <button onClick={onDone} className="xb-head rounded px-3 py-1.5 text-sm text-black" style={{ background: ACCENT }}>
            Done
          </button>
        </div>
      </div>
    </div>
  );
}

function ExternalAccountsTab() {
  const [accounts, setAccounts] = useState(null);
  const [loadErr, setLoadErr] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [assignments, setAssignments] = useState({ programs: [], projects: [] });
  const [pickerKey, setPickerKey] = useState(0);
  const [busy, setBusy] = useState(false);
  const [formErr, setFormErr] = useState("");
  const [resettingUserId, setResettingUserId] = useState(null);
  const [tempModal, setTempModal] = useState(null); // { email, tempPassword }

  const refresh = async () => {
    try { setAccounts(await db.listPasswordAccounts()); } catch (e) { setLoadErr(e.message); }
  };
  useEffect(() => { refresh(); }, []);

  const submit = async (e) => {
    e.preventDefault();
    setBusy(true);
    setFormErr("");
    try {
      const result = await db.createPasswordAccount(email.trim(), assignments, password.trim());
      setEmail("");
      setPassword("");
      setAssignments({ programs: [], projects: [] });
      setPickerKey((k) => k + 1);
      await refresh();
      setTempModal({ email: result.email, tempPassword: result.tempPassword });
    } catch (e) {
      setFormErr(e.message);
    } finally {
      setBusy(false);
    }
  };

  const reset = async (acc) => {
    if (!window.confirm(`Reset the password for ${acc.email}? Their current password will stop working immediately.`)) return;
    setResettingUserId(acc.user_id);
    try {
      const result = await db.resetPasswordAccount(acc.user_id);
      await refresh();
      setTempModal({ email: result.email, tempPassword: result.tempPassword });
    } catch (e) {
      setLoadErr(e.message);
    } finally {
      setResettingUserId(null);
    }
  };

  return (
    <div>
      <form onSubmit={submit} className="rounded-lg border border-gray-200 bg-white p-4">
        <div className="max-w-xs">
          <div className="xb-head text-[10px] uppercase tracking-wide text-gray-400 mb-1.5">Email</div>
          <input value={email} onChange={(e) => setEmail(e.target.value)} type="email" required placeholder="name@partner.com"
            className="w-full rounded border border-gray-200 px-2 py-1.5 text-sm outline-none focus:ring-1" style={{ outlineColor: ACCENT }} />
        </div>
        <div className="mt-3 max-w-xs">
          <div className="xb-head text-[10px] uppercase tracking-wide text-gray-400 mb-1.5">Password (optional)</div>
          <input value={password} onChange={(e) => setPassword(e.target.value)} type="text" placeholder="Leave blank to auto-generate"
            className="w-full rounded border border-gray-200 px-2 py-1.5 text-sm outline-none focus:ring-1" style={{ outlineColor: ACCENT }} />
          <p className="mt-1 text-[10px] text-gray-400">Must include a lowercase letter, an uppercase letter, a number, and a symbol.</p>
        </div>
        <div className="mt-3">
          <div className="xb-head text-[10px] uppercase tracking-wide text-gray-400 mb-1.5">Access</div>
          <AssignmentPicker key={pickerKey} onChange={setAssignments} />
        </div>
        <button type="submit" disabled={busy || !email.trim()} className="xb-head mt-3 rounded px-3 py-1.5 text-sm text-black disabled:opacity-50" style={{ background: ACCENT }}>
          {busy ? "Creating…" : "Create account"}
        </button>
        {formErr && <p className="mt-2 text-xs text-red-500">{formErr}</p>}
      </form>

      <div className="mt-5 rounded-lg border border-gray-200 bg-white overflow-hidden">
        <div className="xb-head grid grid-cols-12 gap-2 bg-gray-50 px-3 py-2 text-[11px] uppercase tracking-wide text-gray-400 border-b border-gray-100">
          <div className="col-span-4">Email</div><div className="col-span-2">Status</div><div className="col-span-3">Last sign-in</div><div className="col-span-3 text-right">Actions</div>
        </div>
        {loadErr && <div className="px-3 py-2 text-xs text-red-500">{loadErr}</div>}
        {!accounts ? (
          <div className="px-3 py-2 text-xs text-gray-400">Loading…</div>
        ) : accounts.length === 0 ? (
          <div className="px-3 py-2 text-xs text-gray-300">No external accounts yet.</div>
        ) : accounts.map((acc) => (
          <div key={acc.user_id} className="grid grid-cols-12 gap-2 items-center px-3 py-2 text-sm border-t border-gray-50">
            <div className="col-span-4 truncate">
              {acc.email}
              {acc.must_change_password && <div className="text-[10px] text-amber-600">Temporary password pending</div>}
            </div>
            <div className="col-span-2 text-xs text-gray-500 capitalize">{acc.status}</div>
            <div className="col-span-3 text-xs text-gray-500">{acc.last_sign_in_at ? formatDateLabel(acc.last_sign_in_at) : "Never"}</div>
            <div className="col-span-3 text-right">
              <button onClick={() => reset(acc)} disabled={resettingUserId === acc.user_id}
                className="rounded border border-gray-200 px-2.5 py-1 text-xs text-gray-600 hover:bg-gray-50 disabled:opacity-50">
                {resettingUserId === acc.user_id ? "Resetting…" : "Reset password"}
              </button>
            </div>
          </div>
        ))}
      </div>

      {tempModal && <TempPasswordModal email={tempModal.email} tempPassword={tempModal.tempPassword} onDone={() => setTempModal(null)} />}
    </div>
  );
}

function AccessPage({ onBack }) {
  const [tab, setTab] = useState("requests");
  return (
    <div className="xb-root min-h-screen bg-gray-100 text-black">
      <style>{CSS}</style>
      <header className="bg-black text-white">
        <div className="flex items-center gap-2.5 px-5 py-3">
          <button onClick={onBack} className="xb-head flex items-center gap-1.5 rounded border border-white/30 hover:bg-white/10 px-3 py-1.5 text-xs transition-colors">
            ← Back
          </button>
          <span className="xb-head text-[15px]">Access</span>
        </div>
      </header>
      <main className="max-w-4xl mx-auto p-6">
        <div className="flex gap-1 border-b border-gray-200">
          {[["requests", "Requests"], ["invites", "Invites"], ["domains", "Domains"], ["external", "External accounts"]].map(([key, label]) => (
            <button key={key} onClick={() => setTab(key)}
              className={`xb-head px-3 py-2 text-sm border-b-2 transition-colors ${tab === key ? "border-black text-black" : "border-transparent text-gray-400 hover:text-gray-600"}`}>
              {label}
            </button>
          ))}
        </div>
        <div className="mt-4">
          {tab === "requests" && <RequestsTab />}
          {tab === "invites" && <InvitesTab />}
          {tab === "domains" && <DomainsTab />}
          {tab === "external" && <ExternalAccountsTab />}
        </div>
      </main>
    </div>
  );
}

export function ProgramHub({ onSignOut, isAdmin, authProvider }) {
  const [programs, setPrograms] = useState(undefined); // undefined = loading
  const [error, setError] = useState("");
  // Local view toggle rather than a new router path — the Access page has no
  // shareable-URL requirement, and router.js is deliberately minimal (CLAUDE.md).
  const [view, setView] = useState("hub");
  const [pendingCount, setPendingCount] = useState(0);
  const [showChangePassword, setShowChangePassword] = useState(false);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const data = await db.loadHubPrograms();
        if (!cancelled) setPrograms(data);
      } catch (e) {
        if (!cancelled) setError(e.message || "Couldn't load your programs.");
      }
    })();
    return () => { cancelled = true; };
  }, []);

  // Refetched whenever we return from the Access page too, so approving/rejecting
  // a request updates the badge without a full reload.
  useEffect(() => {
    if (!isAdmin) return;
    let cancelled = false;
    db.listAccessRequests()
      .then((rows) => { if (!cancelled) setPendingCount(rows.filter((r) => r.status === "pending").length); })
      .catch(() => { /* non-fatal — the badge just stays at its last known count */ });
    return () => { cancelled = true; };
  }, [isAdmin, view]);

  if (view === "access") {
    return <AccessPage onBack={() => setView("hub")} />;
  }

  return (
    <div className="xb-root min-h-screen bg-gray-100 text-black">
      <style>{CSS}</style>
      <header className="bg-black text-white">
        <div className="flex items-center gap-2.5 px-5 py-3">
          <div className="grid h-7 w-7 place-items-center rounded xb-accent xb-head text-sm">XB</div>
          <span className="xb-head text-[15px]">Your programs</span>
          {isAdmin && (
            <button onClick={() => setView("access")}
              className="ml-auto xb-head flex items-center gap-1.5 rounded border border-white/30 hover:bg-white/10 px-3 py-1.5 text-xs transition-colors">
              <ShieldCheck size={13} /> Access
              {pendingCount > 0 && (
                <span className="xb-head rounded-full px-1.5 text-[10px] text-black" style={{ background: ACCENT }}>{pendingCount}</span>
              )}
            </button>
          )}
          {authProvider === "email" && (
            <button onClick={() => setShowChangePassword(true)}
              className={`${isAdmin ? "" : "ml-auto"} xb-head flex items-center gap-1.5 rounded border border-white/30 hover:bg-white/10 px-3 py-1.5 text-xs transition-colors`}>
              Change password
            </button>
          )}
          <button onClick={onSignOut} className={`${isAdmin || authProvider === "email" ? "" : "ml-auto"} xb-head flex items-center gap-1.5 rounded border border-white/30 hover:bg-white/10 px-3 py-1.5 text-xs transition-colors`}>
            <LogOut size={13} /> Sign out
          </button>
        </div>
      </header>
      {showChangePassword && (
        <ChangePasswordDialog onCancel={() => setShowChangePassword(false)} onDone={() => setShowChangePassword(false)} />
      )}

      <main className="max-w-5xl mx-auto p-6">
        {error ? (
          <p className="text-sm text-red-500">{error}</p>
        ) : programs === undefined ? (
          <p className="text-gray-400 text-sm">Loading your programs…</p>
        ) : programs.length === 0 ? (
          <div className="text-center mt-16">
            <p className="text-sm text-gray-600">You're not part of any program yet.</p>
            <p className="text-xs text-gray-400 mt-1">Ask a program lead to add you, then reload this page.</p>
          </div>
        ) : (
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
            {programs.map((p) => (
              <button key={p.id} onClick={() => navigate(`/program/${p.id}`)}
                className="text-left rounded-lg border border-gray-200 bg-white p-4 hover:border-gray-300 hover:shadow-sm transition-shadow">
                <div className="flex items-center justify-between gap-2">
                  {p.logos.client
                    ? <img src={p.logos.client} alt="" className="h-7 max-w-[40%] object-contain" />
                    : <span className="xb-head text-xs text-gray-300">No logo</span>}
                  <HubRagSummary health={p.health} />
                </div>
                <div className="xb-head text-base mt-3 truncate">{p.name || "Untitled program"}</div>
                <div className="text-xs text-gray-400 mt-1">Week ending {p.weekEnding || "—"} · Rev {p.rev}</div>
              </button>
            ))}
          </div>
        )}
      </main>
    </div>
  );
}
