import { supabase } from "./supabaseClient";

/* All Supabase reads/writes live here. Components stay in camelCase;
   the snake_case <-> camelCase mapping is local to this module. */

export class PermissionError extends Error {}

const PROJECT_FIELDS = {
  name: "name",
  phase: "phase",
  health: "health",
  trend: "trend",
  variance: "variance",
  nextMilestone: "next_milestone",
  nextDate: "next_date",
  contractStatus: "contract_status",
  budgetStage1: "budget_stage1",
  budgetStage2: "budget_stage2",
  commitments: "commitments",
  payments: "payments",
  startDate: "start_date",
  pcDate: "pc_date",
  topRisk: "top_risk",
  designStatus: "design_status",
  contractType: "contract_type",
  budgetAmount: "budget_amount",
  budgetHealth: "budget_health",
  riskHealth: "risk_health",
  projectNumber: "project_number",
};

// Approvals used to be a fixed { da, ba, plumbing } object; it's now a free-form
// array so projects can add/remove/rename approval items. Old rows still have the
// object shape on read — convert them once here so the rest of the app only ever
// sees an array.
const OLD_APPROVAL_LABELS = { da: "DA", ba: "BA", plumbing: "Plumbing" };
function migrateApprovals(raw) {
  if (Array.isArray(raw)) return raw;
  if (raw && typeof raw === "object") {
    return Object.entries(raw).map(([key, val]) => ({
      id: crypto.randomUUID(),
      name: OLD_APPROVAL_LABELS[key] ?? key,
      status: val?.status ?? "not_started",
      date: val?.date ?? "",
    }));
  }
  return [];
}

// Phases used to be a fixed { design, tender, construction, operationalisation }
// object; they're now a free-form, orderable array so a project isn't locked to
// those four. Old rows with real dates carry forward as named phases (in the old
// fixed order); ones that were never given a date are dropped rather than
// migrated in as empty/meaningless rows. Already-array values pass through as-is.
const OLD_PHASE_LABELS = { design: "Design", tender: "Tender", construction: "Construction", operationalisation: "Operationalisation" };
function migratePhases(raw) {
  if (Array.isArray(raw)) return raw;
  if (raw && typeof raw === "object") {
    return Object.entries(raw)
      .filter(([, seg]) => seg && (seg.start || seg.end))
      .map(([key, seg]) => ({ id: crypto.randomUUID(), name: OLD_PHASE_LABELS[key] ?? key, start: seg.start ?? "", end: seg.end ?? "" }));
  }
  return [];
}

function toSnakeRow(patch, fieldMap) {
  const row = {};
  for (const [camel, val] of Object.entries(patch)) {
    const col = fieldMap[camel];
    if (col) row[col] = val;
  }
  return row;
}

// key_risks went through two shapes before settling on a structured register:
// a single top_risk string, then a list of plain strings. Carry either forward
// into { id, item, owner, treatment, decision_needed } so nothing already
// written is lost — entries that are already objects pass through as-is.
function migrateKeyRisks(row) {
  const extraRisks = Array.isArray(row.extra?.key_risks) ? row.extra.key_risks : [];
  const source = extraRisks.length > 0 ? extraRisks : (row.top_risk ? [row.top_risk] : []);
  return source.map((r) => (typeof r === "string"
    ? { id: crypto.randomUUID(), item: r, owner: "", treatment: "", decision_needed: "" }
    : {
        id: r.id ?? crypto.randomUUID(),
        item: r.item ?? "",
        owner: r.owner ?? "",
        treatment: r.treatment ?? "",
        decision_needed: r.decision_needed ?? "",
      }
  ));
}

function projectFromRow(row) {
  const keyRisks = migrateKeyRisks(row);
  return {
    id: row.id,
    pmId: row.pm_id ?? null,
    name: row.name ?? "",
    projectNumber: row.project_number ?? "",
    phase: row.phase ?? "",
    health: row.health ?? "green",
    trend: row.trend ?? "flat",
    variance: row.variance ?? "",
    nextMilestone: row.next_milestone ?? "",
    nextDate: row.next_date ?? "",
    contractStatus: row.contract_status ?? "",
    budgetStage1: row.budget_stage1 ?? "",
    budgetStage2: row.budget_stage2 ?? "",
    commitments: row.commitments ?? "",
    payments: row.payments ?? "",
    startDate: row.start_date ?? "",
    pcDate: row.pc_date ?? "",
    topRisk: row.top_risk ?? "",
    keyRisks,
    designStatus: row.design_status ?? null,
    contractType: row.contract_type ?? null,
    budgetAmount: row.budget_amount ?? null,
    budgetHealth: row.budget_health ?? "green",
    riskHealth: row.risk_health ?? "green",
    approvals: migrateApprovals(row.extra?.approvals),
    phases: migratePhases(row.extra?.phases),
    lat: row.extra?.lat ?? null,
    lng: row.extra?.lng ?? null,
    address: row.extra?.address ?? null,
    budgetTbc: row.extra?.budget_tbc ?? false,
    actions: [],
    milestones: [],
    decisions: [],
    clientPm: null,
  };
}

function actionFromRow(row) {
  return {
    id: row.id, text: row.body ?? "", owner: row.owner ?? "", due: row.due ?? "", status: row.status, closed: row.closed,
    assigneeId: row.assignee_id ?? null, dueDate: row.due_date ?? null, externalNote: row.external_note ?? "",
    // A-1: keyed by comment column id -> { id, body, authorName, createdAt }. Filled
    // in by loadProgramData from action_comments_current, not by this mapper alone.
    comments: {},
  };
}

const CONTACT_FIELDS = { name: "name", email: "email", organisation: "organisation", isExternal: "is_external", receivesReminders: "receives_reminders" };
function contactFromRow(row) {
  return {
    id: row.id, name: row.name ?? "", email: row.email ?? "", organisation: row.organisation ?? "",
    isExternal: row.is_external, receivesReminders: row.receives_reminders,
  };
}

function registerItemFromRow(row) {
  return { id: row.id, name: row.name ?? "", date: row.date ?? "", code: row.code ?? "IP" };
}

function actionCommentColumnFromRow(row) {
  return {
    id: row.id, key: row.key, label: row.label ?? "", sort: row.sort ?? 0,
    visibleTo: row.visible_to ?? "internal", editableBy: row.editable_by ?? "internal", archived: row.archived ?? false,
  };
}

/** Update calls succeed-but-return-zero-rows when RLS filters the row out (no thrown error).
    Every write goes through here so a blocked edit surfaces as a clear, catchable error. */
async function assertWritten(promise, what) {
  const { data, error } = await promise;
  if (error) throw new PermissionError(`Couldn't save ${what} — you may not have permission to edit this.`);
  if (Array.isArray(data) && data.length === 0) {
    throw new PermissionError(`That change to ${what} was blocked — you don't have permission to edit this.`);
  }
  return data;
}

export async function loadProgramIdsForUser(userId) {
  const { data, error } = await supabase
    .from("program_members")
    .select("program_id, role, programs(name)")
    .eq("user_id", userId);
  if (error) throw error;
  return (data ?? []).map((r) => ({ id: r.program_id, name: r.programs?.name ?? "Program", role: r.role }));
}

/** Hub screen data: no membership filter here on purpose — programs_read RLS
    (is_program_member) already limits the select to this user's programs. */
export async function loadHubPrograms() {
  const { data: programs, error: pErr } = await supabase
    .from("programs")
    .select("id, name, week_ending, rev, logo_consultant_url, logo_client_url")
    .order("name");
  if (pErr) throw pErr;

  const programIds = (programs ?? []).map((p) => p.id);
  let projectRows = [];
  if (programIds.length) {
    // active=true only — an archived project shouldn't count toward a hub card's
    // health breakdown any more than it should appear in the program it belongs to.
    const { data, error } = await supabase.from("projects").select("program_id, health").eq("active", true).in("program_id", programIds);
    if (error) throw error;
    projectRows = data ?? [];
  }

  const healthByProgram = new Map();
  for (const row of projectRows) {
    const counts = healthByProgram.get(row.program_id) ?? { green: 0, amber: 0, red: 0 };
    if (row.health in counts) counts[row.health] += 1;
    healthByProgram.set(row.program_id, counts);
  }

  return (programs ?? []).map((p) => ({
    id: p.id,
    name: p.name ?? "",
    weekEnding: p.week_ending ?? "",
    rev: p.rev ?? 1,
    logos: { consultant: p.logo_consultant_url ?? "", client: p.logo_client_url ?? "" },
    health: healthByProgram.get(p.id) ?? { green: 0, amber: 0, red: 0 },
  }));
}

export async function loadProgramData(programId) {
  const [{ data: program, error: pErr }, { data: projectRows, error: prErr }, { data: priorityRows, error: prioErr }, { data: contactRows, error: cErr }, { data: commentColumnRows, error: ccErr }] =
    await Promise.all([
      supabase.from("programs").select("*").eq("id", programId).single(),
      // active=true by default — archived projects are fetched separately via
      // fetchArchivedProjects(), never mixed into the main dashboard list.
      supabase.from("projects").select("*").eq("program_id", programId).eq("active", true).order("sort"),
      supabase.from("priorities").select("*").eq("program_id", programId).order("position"),
      // contacts is a single shared table, not scoped per-program — same list everywhere.
      supabase.from("contacts").select("*").order("name"),
      // A-1: every column (including archived ones — the management UI needs
      // to see those to un-archive them; the Actions table itself filters to
      // !archived client-side).
      supabase.from("action_comment_columns").select("*").eq("program_id", programId).order("sort"),
    ]);
  if (pErr) throw pErr;
  if (prErr) throw prErr;
  if (prioErr) throw prioErr;
  if (cErr) throw cErr;
  if (ccErr) throw ccErr;

  const projectIds = (projectRows ?? []).map((p) => p.id);
  let actionRows = [];
  let itemRows = [];
  let contactRoleRows = [];
  let currentCommentRows = [];
  if (projectIds.length) {
    const [{ data: a, error: aErr }, { data: it, error: itErr }, { data: pc, error: pcErr }, { data: cc, error: ccErr2 }] = await Promise.all([
      supabase.from("actions").select("*").in("project_id", projectIds).order("created_at"),
      supabase.from("register_items").select("*").in("project_id", projectIds).order("sort"),
      // Client PM lives in project_contacts, a join table against the same shared
      // contacts table — not a column on projects, so it's batched here rather
      // than threaded through projectFromRow's row mapping.
      supabase.from("project_contacts").select("project_id, role, contacts(id, name, email, organisation, is_external, receives_reminders, user_id)").in("project_id", projectIds),
      // A-1: current (latest, non-deleted) comment per action+column — the view
      // carries project_id (via actions) so it filters the same way as actions/
      // register_items, in the same batch, with no extra round trip.
      supabase.from("action_comments_current").select("*").in("project_id", projectIds),
    ]);
    if (aErr) throw aErr;
    if (itErr) throw itErr;
    if (pcErr) throw pcErr;
    if (ccErr2) throw ccErr2;
    actionRows = a ?? [];
    itemRows = it ?? [];
    contactRoleRows = pc ?? [];
    currentCommentRows = cc ?? [];
  }

  const projects = (projectRows ?? []).map(projectFromRow);
  const byId = new Map(projects.map((p) => [p.id, p]));
  const actionsById = new Map();
  for (const row of actionRows) {
    const action = actionFromRow(row);
    actionsById.set(action.id, action);
    byId.get(row.project_id)?.actions.push(action);
  }
  for (const row of currentCommentRows) {
    const action = actionsById.get(row.action_id);
    if (action) {
      action.comments[row.column_id] = {
        id: row.comment_id, body: row.body ?? "", authorName: row.author_name ?? "", createdAt: row.created_at,
      };
    }
  }
  for (const row of itemRows) {
    const list = row.kind === "milestone" ? "milestones" : "decisions";
    byId.get(row.project_id)?.[list].push(registerItemFromRow(row));
  }
  for (const row of contactRoleRows) {
    if (row.role === "client_pm" && row.contacts) {
      const proj = byId.get(row.project_id);
      if (proj) proj.clientPm = contactFromRow(row.contacts);
    }
  }

  const priorities = ["", "", "", "", ""];
  for (const row of priorityRows ?? []) {
    if (row.position >= 0 && row.position < 5) priorities[row.position] = row.body ?? "";
  }

  return {
    program: {
      id: program.id,
      name: program.name ?? "",
      weekEnding: program.week_ending ?? "",
      rev: program.rev ?? 1,
      logos: { consultant: program.logo_consultant_url ?? "", client: program.logo_client_url ?? "" },
      shareEnabled: program.share_enabled ?? false,
      shareToken: program.share_token ?? null,
      allowTbcValue: program.allow_tbc_value ?? false,
      // Box folder-synced programs (see supabase/migrations/box-sync-migration.sql)
      // get their projects from the sync job, not manual entry — the UI reads this
      // to hide the "Add project" button for those programs.
      syncType: program.sync_type ?? null,
    },
    sinceLastWeek: { met: program.since_met ?? "", slipped: program.since_slipped ?? "", risks: program.since_risks ?? "" },
    priorities,
    projects,
    contacts: (contactRows ?? []).map(contactFromRow),
    actionCommentColumns: (commentColumnRows ?? []).map(actionCommentColumnFromRow),
  };
}

export async function upsertProgram(id, patch) {
  const row = {};
  if ("name" in patch) row.name = patch.name;
  if ("weekEnding" in patch) row.week_ending = patch.weekEnding || null;
  if ("rev" in patch) row.rev = patch.rev;
  if (Object.keys(row).length === 0) return;
  await assertWritten(supabase.from("programs").update(row).eq("id", id).select("id"), "the program");
}

export async function upsertSinceLastWeek(id, patch) {
  const row = {};
  if ("met" in patch) row.since_met = patch.met;
  if ("slipped" in patch) row.since_slipped = patch.slipped;
  if ("risks" in patch) row.since_risks = patch.risks;
  if (Object.keys(row).length === 0) return;
  await assertWritten(supabase.from("programs").update(row).eq("id", id).select("id"), "this week's notes");
}

export async function upsertPriority(programId, position, body) {
  const { error } = await supabase
    .from("priorities")
    .upsert({ program_id: programId, position, body }, { onConflict: "program_id,position" });
  if (error) throw new PermissionError("Couldn't save that priority — you don't have permission to edit this program.");
}

// These columns reject "" with a 400 (enum/numeric types, not text) — coerce
// empty string to null before sending, regardless of what the caller passed.
const NULLABLE_TYPED_COLUMNS = ["design_status", "budget_health", "risk_health", "budget_amount"];

export async function upsertProject(id, patch) {
  const row = toSnakeRow(patch, PROJECT_FIELDS);
  for (const col of NULLABLE_TYPED_COLUMNS) {
    if (row[col] === "") row[col] = null;
  }
  const extraPatch = {};
  if ("keyRisks" in patch) extraPatch.key_risks = patch.keyRisks;
  if ("approvals" in patch) extraPatch.approvals = patch.approvals;
  if ("phases" in patch) extraPatch.phases = patch.phases;
  if ("lat" in patch) extraPatch.lat = patch.lat;
  if ("lng" in patch) extraPatch.lng = patch.lng;
  if ("address" in patch) extraPatch.address = patch.address;
  if ("budgetTbc" in patch) {
    extraPatch.budget_tbc = patch.budgetTbc;
    if (patch.budgetTbc) row.budget_amount = null;
  }
  if (Object.keys(extraPatch).length > 0) {
    // `extra` is a single jsonb column shared by key_risks/approvals/phases, so a plain
    // column write would clobber whichever of those wasn't part of this patch — read the
    // current value and merge instead of overwriting it wholesale.
    const { data: cur, error: curErr } = await supabase.from("projects").select("extra").eq("id", id).single();
    if (curErr) throw new PermissionError("Couldn't save the project — you may not have permission to edit this.");
    row.extra = { ...(cur.extra ?? {}), ...extraPatch };
  }
  if (Object.keys(row).length === 0) return;
  await assertWritten(supabase.from("projects").update(row).eq("id", id).select("id"), "the project");
}

// Archived projects live outside the main dashboard list entirely (loadProgramData
// only returns active=true) — this is the dedicated fetch for the "Archived (n)"
// list. Deliberately a lightweight shape, not the full projectFromRow mapping: the
// archived list only ever needs enough to show a name and a Restore button.
export async function fetchArchivedProjects(programId) {
  const { data, error } = await supabase
    .from("projects")
    .select("id, name, sort, updated_at, project_number")
    .eq("program_id", programId)
    .eq("active", false)
    .order("name");
  if (error) throw error;
  return data ?? [];
}

// A DB trigger (not written here — already in place per this task's own brief)
// blocks non-leads from changing `active`. That block can surface two different
// ways depending on how the trigger raises it: a Postgres error with code 42501
// (insufficient_privilege), or — the more common Supabase/RLS-style outcome — no
// error at all, just zero rows back, since a blocked write that matches no
// visible/writable row simply updates nothing. Both are the same user-facing
// fact, so both get the same message.
export async function setProjectActive(projectId, active) {
  const { data, error } = await supabase.from("projects").update({ active }).eq("id", projectId).select();
  if (error) {
    if (error.code === "42501") throw new PermissionError("Only program admins can archive or restore projects.");
    throw new PermissionError(`Couldn't update this project: ${error.message}`);
  }
  if (!data || data.length === 0) {
    throw new PermissionError("Only program admins can archive or restore projects.");
  }
  return data[0];
}

// Program leads adding a project from the dashboard — no schema/RLS change,
// the existing projects_write policy already lets a lead insert into their
// own program. Keeps duplicate-name/sort/phase-template logic server-side
// here rather than in the component, same as every other write in this file.
export async function createProject(programId, { name, startDate, pcDate }) {
  const trimmed = (name ?? "").trim();
  if (!trimmed) throw new Error("Project name is required.");

  // One query covers both checks below: the duplicate-name scan needs archived
  // projects too (so we can point to "restore it instead"), and the sort/phase
  // lookups need every project in the program regardless of active state.
  const { data: siblings, error: sibErr } = await supabase
    .from("projects")
    .select("name, sort, active, extra, project_number")
    .eq("program_id", programId)
    .order("sort");
  if (sibErr) throw sibErr;

  const lower = trimmed.toLowerCase();
  const dup = (siblings ?? []).find((p) => (p.name ?? "").trim().toLowerCase() === lower);
  if (dup) {
    throw new Error(
      dup.active
        ? "A project with that name already exists."
        : "A project with that name is archived — restore it instead."
    );
  }

  const maxSort = (siblings ?? []).reduce((max, p) => Math.max(max, p.sort ?? 0), 0);
  const template = (siblings ?? []).find((p) => p.active && Array.isArray(p.extra?.phases) && p.extra.phases.length > 0);
  const phases = (template?.extra?.phases ?? []).map((ph) => ({ id: crypto.randomUUID(), name: ph.name ?? "", start: "", end: "" }));

  const row = {
    program_id: programId,
    name: trimmed,
    sort: maxSort + 1,
    active: true,
    extra: { phases },
  };
  if (startDate) row.start_date = startDate;
  if (pcDate) row.pc_date = pcDate;

  const { data, error } = await supabase.from("projects").insert(row).select().single();
  if (error) {
    if (error.code === "42501") throw new PermissionError("Only program admins can add projects.");
    throw new PermissionError(`Couldn't add the project: ${error.message}`);
  }
  if (!data) throw new PermissionError("Only program admins can add projects.");
  return projectFromRow(data);
}

export async function insertAction(projectId) {
  const { data, error } = await supabase
    .from("actions")
    .insert({ project_id: projectId, body: "", owner: "", due: "", status: "new", closed: false })
    .select()
    .single();
  if (error) throw new PermissionError("Couldn't add an action — you don't have permission to edit this project.");
  return actionFromRow(data);
}

export async function updateAction(id, patch) {
  const row = {};
  if ("text" in patch) row.body = patch.text;
  if ("owner" in patch) row.owner = patch.owner;
  if ("due" in patch) row.due = patch.due;
  if ("status" in patch) row.status = patch.status;
  if ("closed" in patch) row.closed = patch.closed;
  if ("assigneeId" in patch) row.assignee_id = patch.assigneeId;
  if ("dueDate" in patch) row.due_date = patch.dueDate || null;
  if ("externalNote" in patch) row.external_note = patch.externalNote;
  if (Object.keys(row).length === 0) return;
  await assertWritten(supabase.from("actions").update(row).eq("id", id).select("id"), "that action");
}

export async function deleteAction(id) {
  const { error } = await supabase.from("actions").delete().eq("id", id);
  if (error) throw new PermissionError("Couldn't remove that action.");
}

/* ---------- A-1: action comment columns + history ----------
   Comments are append-only (every commit inserts a row — see
   0014_action_comments.sql) and NOT routed through createPatchDebouncer:
   a comment commits once, on blur/Ctrl+Enter, already change-gated by the
   caller (CommentCell), never per keystroke. */

export async function addActionComment(actionId, columnId, body, authorName) {
  const { data, error } = await supabase
    .from("action_comments")
    .insert({ action_id: actionId, column_id: columnId, body, author_name: authorName })
    .select()
    .single();
  if (error) throw new PermissionError("Couldn't save that comment — you don't have permission to edit this action.");
  return { id: data.id, body: data.body, authorName: data.author_name ?? "", createdAt: data.created_at };
}

/** Full history for one action+column, newest first — fetched lazily when a
    history popover opens, never preloaded for every row. */
export async function listActionCommentHistory(actionId, columnId) {
  const { data, error } = await supabase
    .from("action_comments")
    .select("*")
    .eq("action_id", actionId).eq("column_id", columnId)
    .order("created_at", { ascending: false });
  if (error) throw new PermissionError("Couldn't load comment history for this action.");
  return (data ?? []).map((row) => ({
    id: row.id, body: row.body, authorName: row.author_name ?? "", createdAt: row.created_at,
    deletedAt: row.deleted_at, deletedByName: row.deleted_by_name ?? "",
  }));
}

export async function softDeleteActionComment(commentId, deleterName) {
  const { error } = await supabase.rpc("soft_delete_action_comment", { p_comment_id: commentId, p_deleter_name: deleterName });
  if (error) throw new PermissionError(error.message === "not_permitted" ? "Only a program lead or admin can remove a comment." : "Couldn't remove that comment.");
}

export async function insertActionCommentColumn(programId, { key, label, sort, visibleTo = "internal", editableBy = "internal" }) {
  const { data, error } = await supabase
    .from("action_comment_columns")
    .insert({ program_id: programId, key, label, sort, visible_to: visibleTo, editable_by: editableBy })
    .select()
    .single();
  if (error) throw new PermissionError("Couldn't add that comment column — you may not have permission, or its key is already used in this program.");
  return actionCommentColumnFromRow(data);
}

export async function updateActionCommentColumn(id, patch) {
  const row = {};
  if ("label" in patch) row.label = patch.label;
  if ("sort" in patch) row.sort = patch.sort;
  if ("visibleTo" in patch) row.visible_to = patch.visibleTo;
  if ("editableBy" in patch) row.editable_by = patch.editableBy;
  if ("archived" in patch) row.archived = patch.archived;
  if (Object.keys(row).length === 0) return;
  await assertWritten(supabase.from("action_comment_columns").update(row).eq("id", id).select("id"), "that comment column");
}

/** Read-only, lead/admin-only browse of hard-deleted (incl. weekly-rolled) actions —
    each row's `action`/`comments` jsonb is the full snapshot taken at delete time. */
export async function listArchivedActions(programId) {
  const { data, error } = await supabase
    .from("actions_archive")
    .select("*")
    .eq("program_id", programId)
    .order("archived_at", { ascending: false });
  if (error) throw new PermissionError("Couldn't load archived actions.");
  return (data ?? []).map((row) => ({
    id: row.id, projectId: row.project_id, archivedAt: row.archived_at, archivedReason: row.archived_reason,
    action: row.action, comments: row.comments ?? [],
  }));
}

// contacts.email has a unique index on lower(email) where not null — surface that
// specific conflict as a plain, actionable message rather than a generic failure.
function contactWriteError(error, fallback) {
  if (error?.code === "23505") return new PermissionError("A contact with that email already exists.");
  return new PermissionError(fallback);
}

export async function insertContact(fields) {
  const row = toSnakeRow(fields, CONTACT_FIELDS);
  const { data, error } = await supabase.from("contacts").insert(row).select().single();
  if (error) throw contactWriteError(error, "Couldn't add that contact.");
  return contactFromRow(data);
}

export async function updateContact(id, patch) {
  const row = toSnakeRow(patch, CONTACT_FIELDS);
  if (Object.keys(row).length === 0) return;
  const { data, error } = await supabase.from("contacts").update(row).eq("id", id).select("id");
  if (error) throw contactWriteError(error, "Couldn't save that contact.");
  if (Array.isArray(data) && data.length === 0) throw new PermissionError("That contact could not be found.");
}

export async function deleteContact(id) {
  const { error } = await supabase.from("contacts").delete().eq("id", id);
  if (error) throw new PermissionError("Couldn't remove that contact.");
}

// Client PM — a project_contacts row with role='client_pm', distinct from the
// internal projects.pm_id. One row per (project, role), so this is an upsert on
// that conflict target rather than an insert-or-update dance.
export async function setProjectContact(projectId, contactId) {
  await assertWritten(
    supabase.from("project_contacts")
      .upsert({ project_id: projectId, contact_id: contactId, role: "client_pm" }, { onConflict: "project_id,role" })
      .select("id"),
    "the client PM"
  );
}

export async function removeProjectContact(projectId) {
  const { error } = await supabase.from("project_contacts").delete().eq("project_id", projectId).eq("role", "client_pm");
  if (error) throw new PermissionError("Couldn't remove the client PM.");
}

/* ---------- samples register ----------
   sample_items/sample_settings/sample_lead_times/sample_discrepancies and the
   v_sample_items_derived/v_sample_weekly_brief views already exist (migration
   applied manually, not by this module) — see the ASSUMPTION notes below for the
   handful of column/RPC names the task prose didn't spell out explicitly; those are
   my best guess from context and need confirming against the real schema. */

// Generic snake_case -> camelCase for the two derived views: they return an
// open-ended set of computed columns (days_to_*, disc_*, eff_*, lead_assumed, ...)
// that the client must pass through as-is rather than recompute, so an explicit
// per-field allow-list (as used everywhere else in this file) isn't appropriate here.
function keysToCamel(row) {
  const out = {};
  for (const [k, v] of Object.entries(row)) {
    out[k.replace(/_([a-z0-9])/g, (_, c) => c.toUpperCase())] = v;
  }
  return out;
}

export async function listSampleItems(projectId) {
  const { data, error } = await supabase
    .from("v_sample_items_derived")
    .select("*")
    .eq("project_id", projectId)
    .order("submission_due_date", { ascending: true, nullsFirst: false });
  if (error) throw error;
  return (data ?? []).map(keysToCamel);
}

// Explicit allow-list of base-table (writable) columns only — this is the safety
// property the task calls out: order_by_date/submission_due_date/days_to_*/disc_*/
// eff_*/lead_assumed are computed by the view and don't exist on sample_items, so
// even if a caller passes a whole derived row back in here, only these keys survive.
// ASSUMPTION (unconfirmed, added after the schema review): `category` — the derived
// view's per-item eff_lead_time_weeks has to come from *somewhere* matching the item
// to a sample_lead_times row, and confirmed columns don't include it elsewhere, so
// sample_items must carry a category text column for that lookup. Needs confirming.
const SAMPLE_ITEM_FIELDS = {
  ref: "ref",
  description: "description",
  location: "location",
  category: "category",
  specClause: "spec_clause",
  specManufacturer: "spec_manufacturer",
  specProduct: "spec_product",
  orEquivalent: "or_equivalent",
  builderManufacturer: "builder_manufacturer",
  builderProduct: "builder_product",
  inBuilderRegister: "in_builder_register",
  installStart: "install_start",
  leadTimeWeeks: "lead_time_weeks",
  deliveryBufferDays: "delivery_buffer_days",
  reviewWd: "review_wd",
  resubmissionWd: "resubmission_wd",
  notes: "notes",
  // The five sequential workflow gates (added by the manually-applied migration) —
  // never workflow_stage or disc_sequence_gap, which are view-only derived fields
  // with no base-table column to write to.
  sampleOrdered: "sample_ordered",
  sampleOrderedDate: "sample_ordered_date",
  consultantReceived: "consultant_received",
  consultantReceivedDate: "consultant_received_date",
  consultantApproved: "consultant_approved",
  consultantApprovedDate: "consultant_approved_date",
  clientReceived: "client_received",
  clientReceivedDate: "client_received_date",
  clientApproved: "client_approved",
  clientApprovedDate: "client_approved_date",
  // The material procurement order — a different event from sample_ordered above,
  // happening after approval; kept in the same allow-list but never conflated with
  // the gates in the UI.
  orderPlaced: "order_placed",
  orderPlacedDate: "order_placed_date",
};
const NULLABLE_DURATION_COLUMNS = ["lead_time_weeks", "delivery_buffer_days", "review_wd", "resubmission_wd"];

export async function upsertSampleItem(projectId, item) {
  const row = toSnakeRow(item, SAMPLE_ITEM_FIELDS);
  // Duration overrides are nullable inherited-default fields — an empty input must
  // clear back to "inherit", never persist as a literal 0.
  for (const col of NULLABLE_DURATION_COLUMNS) {
    if (col in row && row[col] === "") row[col] = null;
  }
  if (item.id) {
    await assertWritten(supabase.from("sample_items").update(row).eq("id", item.id).select("id"), "that sample item");
    return item.id;
  }
  const { data, error } = await supabase.from("sample_items").insert({ ...row, project_id: projectId }).select("id").single();
  // Keep the real Supabase message here (not just the generic wording other inserts
  // in this file use) — this is the "Add item" entry point; if it fails on some
  // constraint this module doesn't know about, that detail is what tells you why.
  if (error) throw new PermissionError(`Couldn't add that sample item: ${error.message}`);
  return data.id;
}

export async function deleteSampleItem(id) {
  const { error } = await supabase.from("sample_items").delete().eq("id", id);
  if (error) throw new PermissionError("Couldn't remove that sample item.");
}

// Confirmed against the migration: no default_ prefix — review_wd/resubmission_wd/
// delivery_buffer_days are the same column names as the per-item override columns,
// just on this table instead. There's no project-wide default_lead_time_weeks at
// all; lead time defaults are entirely per-category via sample_lead_times, with the
// view falling back to a hardcoded 8 when no category row matches. register_
// requested_at/register_cadence_days also exist on this table but aren't part of
// this UI yet — deliberately left out of the allow-list, not lost.
const SAMPLE_SETTINGS_FIELDS = {
  specRevision: "spec_revision",
  programRevision: "program_revision",
  reviewWd: "review_wd",
  resubmissionWd: "resubmission_wd",
  deliveryBufferDays: "delivery_buffer_days",
};

// Returns null when the project has no sample_settings row yet — the caller's cue
// to run seedSampleDefaults() (first time the Samples tab is opened for a project).
export async function getSampleSettings(projectId) {
  const { data, error } = await supabase.from("sample_settings").select("*").eq("project_id", projectId).maybeSingle();
  if (error) throw error;
  return data ? keysToCamel(data) : null;
}

export async function updateSampleSettings(projectId, patch) {
  const row = toSnakeRow(patch, SAMPLE_SETTINGS_FIELDS);
  if (Object.keys(row).length === 0) return;
  await assertWritten(supabase.from("sample_settings").update(row).eq("project_id", projectId).select("project_id"), "the sample settings");
}

export async function listSampleLeadTimes(projectId) {
  const { data, error } = await supabase.from("sample_lead_times").select("category, lead_time_weeks").eq("project_id", projectId).order("category");
  if (error) throw error;
  return (data ?? []).map((r) => ({ category: r.category, leadTimeWeeks: r.lead_time_weeks }));
}

// (project_id, category) is the real primary key — confirmed.
export async function upsertSampleLeadTime(projectId, category, leadTimeWeeks) {
  const { error } = await supabase
    .from("sample_lead_times")
    .upsert({ project_id: projectId, category, lead_time_weeks: leadTimeWeeks }, { onConflict: "project_id,category" });
  if (error) throw new PermissionError("Couldn't save that lead time — you don't have permission to edit this project.");
}

// Confirmed against the migration: no project_id on this table, joined through
// sample_items (RLS goes through that same join). status is text with a check
// constraint (open/raised/accepted/resolved), not an enum. first_seen/raised_at/
// resolved_at also exist — surfaced here for the Discrepancies view's "grouped
// open-first" ordering, but this module never sets raised_at/resolved_at itself yet
// (per the schema review, that's fine to leave null for now). first_seen needs no
// explicit set on our end either: it's `default current_date` on the base table, so
// a first-time upsert (real INSERT) picks it up automatically, and since it's never
// in setSampleDiscrepancyTriage's own column set, an existing row's original
// first_seen is left untouched on every later update.
export async function listSampleDiscrepancyTriage(projectId) {
  const { data, error } = await supabase
    .from("sample_discrepancies")
    .select("item_id, kind, status, note, first_seen, raised_at, resolved_at, sample_items!inner(project_id)")
    .eq("sample_items.project_id", projectId);
  if (error) throw error;
  return (data ?? []).map((r) => ({
    itemId: r.item_id, kind: r.kind, status: r.status, note: r.note ?? "",
    firstSeen: r.first_seen, raisedAt: r.raised_at, resolvedAt: r.resolved_at,
  }));
}

export async function setSampleDiscrepancyTriage(itemId, kind, patch) {
  const row = {};
  if ("status" in patch) row.status = patch.status;
  if ("note" in patch) row.note = patch.note;
  if (Object.keys(row).length === 0) return;
  const { error } = await supabase
    .from("sample_discrepancies")
    .upsert({ item_id: itemId, kind, ...row }, { onConflict: "item_id,kind" });
  if (error) throw new PermissionError("Couldn't save that triage state.");
}

export async function listSampleWeeklyBrief(projectId) {
  const { data, error } = await supabase.from("v_sample_weekly_brief").select("*").eq("project_id", projectId);
  if (error) throw error;
  return (data ?? []).map(keysToCamel);
}

export async function seedSampleDefaults(projectId) {
  const { error } = await supabase.rpc("sample_seed_defaults", { p_project: projectId });
  // Unlike most PermissionError throws elsewhere in this file, keep the real
  // Supabase message attached — an RLS rejection here needs to read differently
  // from a network failure, not collapse into the same generic wording.
  if (error) throw new PermissionError(`Couldn't set up sample defaults for this project: ${error.message}`);
}

export async function insertRegisterItem(projectId, kind, nextSort) {
  const { data, error } = await supabase
    .from("register_items")
    .insert({ project_id: projectId, kind, name: "", date: "", code: kind === "decision" ? "P" : "IP", sort: nextSort })
    .select()
    .single();
  if (error) throw new PermissionError(`Couldn't add a ${kind} — you don't have permission to edit this project.`);
  return registerItemFromRow(data);
}

export async function updateRegisterItem(id, patch) {
  const row = {};
  if ("name" in patch) row.name = patch.name;
  if ("date" in patch) row.date = patch.date;
  if ("code" in patch) row.code = patch.code;
  if ("sort" in patch) row.sort = patch.sort;
  if (Object.keys(row).length === 0) return;
  await assertWritten(supabase.from("register_items").update(row).eq("id", id).select("id"), "that item");
}

export async function deleteRegisterItem(id) {
  const { error } = await supabase.from("register_items").delete().eq("id", id);
  if (error) throw new PermissionError("Couldn't remove that item.");
}

export async function rollProgramWeek(programId) {
  const { error } = await supabase.rpc("roll_program_week", { p_program: programId });
  if (error) throw new PermissionError("Couldn't roll the week — only a program lead can do this.");
}

export async function uploadLogo(programId, which, file) {
  const ext = file.name.split(".").pop() || "png";
  const path = `${programId}/${which}-${Date.now()}.${ext}`;
  const { error: upErr } = await supabase.storage.from("logos").upload(path, file, { upsert: true });
  if (upErr) throw new PermissionError("Couldn't upload that logo.");
  const { data } = supabase.storage.from("logos").getPublicUrl(path);
  const column = which === "consultant" ? "logo_consultant_url" : "logo_client_url";
  await assertWritten(
    supabase.from("programs").update({ [column]: data.publicUrl }).eq("id", programId).select("id"),
    "the logo"
  );
  return data.publicUrl;
}

export async function clearLogo(programId, which) {
  const column = which === "consultant" ? "logo_consultant_url" : "logo_client_url";
  await assertWritten(
    supabase.from("programs").update({ [column]: null }).eq("id", programId).select("id"),
    "the logo"
  );
}

export async function listProgramMembers(programId) {
  const { data, error } = await supabase.rpc("list_program_members", { p_program: programId });
  if (error) throw new PermissionError(error.message);
  return data ?? [];
}

export async function addProgramMember(programId, email, role) {
  const { data, error } = await supabase.rpc("add_program_member", { p_program: programId, p_email: email, p_role: role });
  if (error) throw new PermissionError(error.message);
  return data?.[0] ?? null;
}

export async function removeProgramMember(programId, userId) {
  const { error } = await supabase.rpc("remove_program_member", { p_program: programId, p_user: userId });
  if (error) throw new PermissionError(error.message);
}

export async function listProjectEditors(projectId) {
  const { data, error } = await supabase.rpc("list_project_editors", { p_project: projectId });
  if (error) throw new PermissionError(error.message);
  return data ?? [];
}

// discipline/allocationPct are the resourcing fields 0010 added to project_editors.
// allocationPct stays null on empty/undefined rather than coercing to 0 — a blank
// allocation means "not set," not "zero."
export async function addProjectEditor(projectId, email, discipline, allocationPct) {
  const { data, error } = await supabase.rpc("add_project_editor", {
    p_project: projectId,
    p_email: email,
    p_discipline: discipline || null,
    p_allocation_pct: allocationPct === "" || allocationPct == null ? null : Number(allocationPct),
  });
  if (error) throw new PermissionError(error.message);
  return data?.[0] ?? null;
}

export async function removeProjectEditor(projectId, userId) {
  const { error } = await supabase.rpc("remove_project_editor", { p_project: projectId, p_user: userId });
  if (error) throw new PermissionError(error.message);
}

export async function setProgramShare(programId, enabled) {
  const { data, error } = await supabase.rpc("set_program_share", { p_program: programId, p_enabled: enabled });
  if (error) throw new PermissionError(error.message);
  const row = data?.[0];
  return row ? { shareEnabled: row.share_enabled, shareToken: row.share_token } : null;
}

export async function rotateProgramShareToken(programId) {
  const { data, error } = await supabase.rpc("rotate_program_share_token", { p_program: programId });
  if (error) throw new PermissionError(error.message);
  return data;
}

/* ---------- access approval ----------
 * Sign-up gate (access_approval_migration.sql): app_users.status is pending/approved/
 * rejected, checked by App.jsx before the main app renders. These RPCs are the only
 * surface for the admin-only Access page below. List RPCs return their rows as-is
 * (snake_case), same convention as listProgramMembers/listProjectEditors above —
 * components read e.g. row.requested_at directly rather than this module remapping it.
 */

// Empty array (no app_users row yet, e.g. between sign-up and the trigger running)
// is treated the same as an explicit pending row — never assume approved.
export async function getMyAccessStatus() {
  const { data, error } = await supabase.rpc("my_access_status");
  if (error) throw new PermissionError(error.message);
  const row = data?.[0];
  return row
    ? { status: row.status, isAdmin: row.is_admin ?? false, mustChangePassword: row.must_change_password ?? false, provider: row.provider ?? null }
    : { status: "pending", isAdmin: false, mustChangePassword: false, provider: null };
}

// Row shape is unchanged by the new provider/email_confirmed columns — this still
// just passes rows through as-is (see the convention note above), so RequestsTab
// reads row.provider/row.email_confirmed directly with no change needed here.
export async function listAccessRequests() {
  const { data, error } = await supabase.rpc("list_access_requests");
  if (error) throw new PermissionError(error.message);
  return data ?? [];
}

export async function listPasswordAccounts() {
  const { data, error } = await supabase.rpc("list_password_accounts");
  if (error) throw new PermissionError(error.message);
  return data ?? [];
}

// Self-service — called by the signed-in user themselves right after they set a
// new password (both the forced first-time flow and the voluntary "Change
// password" one), never by an admin on someone else's behalf.
export async function clearMyPasswordFlag() {
  const { error } = await supabase.rpc("clear_my_password_flag");
  if (error) throw new PermissionError(error.message);
}

async function functionsErrorMessage(error, fallback) {
  try {
    const body = await error.context?.json?.();
    return body?.error || fallback;
  } catch {
    // No context (e.g. a network-level failure before the function ran), or its
    // body wasn't JSON — either way, fall back to the generic message.
    return fallback;
  }
}

// Both call the admin-password-account Edge Function — the RPC-style PermissionError
// wrapping here just mirrors every other admin write in this module; the function
// itself (not this wrapper) is what actually enforces admin-only via is_app_admin().
// password: optional — admin can type a specific one instead of letting the
// Edge Function generate one; omitted/blank falls back to auto-generated.
export async function createPasswordAccount(email, assignments, password) {
  const { data, error } = await supabase.functions.invoke("admin-password-account", {
    body: { action: "create", email, assignments, password: password || undefined },
  });
  if (error) throw new PermissionError(await functionsErrorMessage(error, "Couldn't create the account."));
  return data; // { ok, email, tempPassword }
}

export async function resetPasswordAccount(userId) {
  const { data, error } = await supabase.functions.invoke("admin-password-account", {
    body: { action: "reset", userId },
  });
  if (error) throw new PermissionError(await functionsErrorMessage(error, "Couldn't reset the password."));
  return data; // { ok, email, tempPassword }
}

export async function approveUser(userId, assignments) {
  const { error } = await supabase.rpc("approve_user", { p_user: userId, p_assignments: assignments });
  if (error) throw new PermissionError(error.message);
}

export async function rejectUser(userId, note) {
  const { error } = await supabase.rpc("reject_user", { p_user: userId, p_note: note || null });
  if (error) throw new PermissionError(error.message);
}

// Returns 'invited' (no account yet — applied on first sign-in) or 'applied' (account
// already existed, access granted immediately) — the Access page's Invites tab shows
// a different confirmation message for each.
export async function upsertInvite(email, assignments) {
  const { data, error } = await supabase.rpc("upsert_invite", { p_email: email, p_assignments: assignments });
  if (error) throw new PermissionError(error.message);
  return data;
}

export async function listInvites() {
  const { data, error } = await supabase.rpc("list_invites");
  if (error) throw new PermissionError(error.message);
  return data ?? [];
}

export async function deleteInvite(email) {
  const { error } = await supabase.rpc("delete_invite", { p_email: email });
  if (error) throw new PermissionError(error.message);
}

export async function listAutoApproveDomains() {
  const { data, error } = await supabase.rpc("list_auto_approve_domains");
  if (error) throw new PermissionError(error.message);
  return data ?? [];
}

export async function addAutoApproveDomain(domain) {
  const { error } = await supabase.rpc("add_auto_approve_domain", { p_domain: domain });
  if (error) throw new PermissionError(error.message);
}

export async function removeAutoApproveDomain(domain) {
  const { error } = await supabase.rpc("remove_auto_approve_domain", { p_domain: domain });
  if (error) throw new PermissionError(error.message);
}

export async function adminListProgramsProjects() {
  const { data, error } = await supabase.rpc("admin_list_programs_projects");
  if (error) throw new PermissionError(error.message);
  return data ?? [];
}

export async function setAppAdmin(userId, isAdmin) {
  const { error } = await supabase.rpc("set_app_admin", { p_user: userId, p_is_admin: isAdmin });
  if (error) throw new PermissionError(error.message);
}

/** Public, no-auth read of a shared program by token — used by the /share/:token
    route. Returns null (not an error) when the token is wrong or sharing is off. */
export async function getSharedProgram(token) {
  const { data, error } = await supabase.rpc("get_shared_program", { p_token: token });
  if (error) throw new Error(error.message);
  if (!data) return null;
  const program = data.program ?? {};
  const projects = Array.isArray(data.projects) ? data.projects : [];
  return {
    program: {
      name: program.name ?? "",
      weekEnding: program.week_ending ?? "",
      rev: program.rev ?? 1,
      logos: { consultant: program.logo_consultant_url ?? "", client: program.logo_client_url ?? "" },
    },
    projects: projects.map((p, i) => ({
      id: `shared-${i}`,
      name: p.name ?? "",
      phase: p.phase ?? "",
      designStatus: p.design_status ?? null,
      health: p.program_health ?? "green",
      budgetHealth: p.budget_health ?? "green",
      riskHealth: p.risk_health ?? "green",
      nextMilestone: p.next_milestone ?? "",
      nextDate: p.next_date ?? "",
      phases: migratePhases(p.phases),
    })),
  };
}

/** Debounced per-row writes: patches to the same key within the window are merged into
    one call instead of overwriting each other (so two fast edits to different fields on
    the same row don't drop the earlier one). */
export function createPatchDebouncer(delay = 400) {
  const pending = new Map();
  const timers = new Map();
  function schedule(key, patch, save) {
    const merged = { ...(pending.get(key) || {}), ...patch };
    pending.set(key, merged);
    clearTimeout(timers.get(key));
    const t = setTimeout(() => {
      pending.delete(key);
      timers.delete(key);
      save(merged);
    }, delay);
    timers.set(key, t);
  }
  // Drop any pending write for `key` — call before deleting a row so a stale
  // debounced update can't fire against a row that no longer exists.
  schedule.cancel = (key) => {
    clearTimeout(timers.get(key));
    timers.delete(key);
    pending.delete(key);
  };
  return schedule;
}
