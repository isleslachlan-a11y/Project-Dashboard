-- ============================================================
--  A-1: named, multi-line comment columns on actions, with a full dated/
--  authored history behind each one, plus an archive so a closed action's
--  comments survive roll_program_week()'s weekly hard-delete.
--
--  Adds 3 tables (action_comment_columns, action_comments, actions_archive),
--  1 view (action_comments_current), 1 trigger (on actions, before delete),
--  4 functions (can_read_action_comment, can_write_action_comment,
--  soft_delete_action_comment, archive_action_before_delete).
--
--  Nothing existing is touched: no change to actions/projects/programs
--  columns, no change to roll_program_week(), actions_read/actions_write,
--  or any other function/policy from a prior migration.
--
--  Idempotent, single transaction. Run once in the Supabase SQL editor,
--  after 0013_project_contacts.sql.
-- ============================================================

begin;

-- ---------- 1. action_comment_columns ----------
create table if not exists action_comment_columns (
  id          uuid primary key default gen_random_uuid(),
  program_id  uuid not null references programs(id) on delete cascade,
  key         text not null,
  label       text not null,
  sort        int not null default 0,
  visible_to  text not null default 'internal' check (visible_to in ('everyone', 'internal')),
  editable_by text not null default 'internal' check (editable_by in ('everyone', 'internal', 'external')),
  archived    boolean not null default false,
  created_at  timestamptz not null default now(),
  -- No update trigger -- this repo's existing convention for a bare
  -- updated_at column with nothing to auto-touch it yet (e.g.
  -- projects.updated_at is the same: default now(), never trigger-maintained).
  updated_at  timestamptz not null default now(),
  constraint action_comment_columns_program_key unique (program_id, key)
);
create index if not exists action_comment_columns_program_id_idx on action_comment_columns(program_id);

-- Seed every existing program with one "Comments" column, internal-only --
-- safe to re-run (on conflict does nothing once seeded).
insert into action_comment_columns (program_id, key, label, sort, visible_to, editable_by)
select p.id, 'comments', 'Comments', 0, 'internal', 'internal'
from programs p
on conflict (program_id, key) do nothing;

-- ---------- 2. action_comments ----------
-- Append-only: the CURRENT value of a column is its latest non-deleted row
-- (action_comments_current, below). No UPDATE/DELETE policy for normal users
-- -- soft_delete_action_comment() is the only way to remove one.
create table if not exists action_comments (
  id          uuid primary key default gen_random_uuid(),
  action_id   uuid not null references actions(id) on delete cascade,
  column_id   uuid not null references action_comment_columns(id) on delete cascade,
  body        text not null check (length(trim(body)) > 0),
  author_id   uuid references auth.users(id) default auth.uid(),
  -- Snapshot, not a live join to auth.users/app_users -- this app has no
  -- "display name" anywhere today (every profile surface uses the user's
  -- own session email), so the snapshot is that same email, taken at write
  -- time, so history reads correctly even if nothing else changes.
  author_name text,
  created_at  timestamptz not null default now(),
  deleted_at  timestamptz,
  deleted_by  uuid references auth.users(id),
  -- Same snapshot rationale as author_name above -- the history UI shows
  -- "Removed by <admin>" and has no other readable identity to show.
  deleted_by_name text
);
create index if not exists action_comments_action_column_idx
  on action_comments(action_id, column_id, created_at desc);

-- ---------- 3. action_comments_current ----------
-- Also carries project_id (via actions) so db.js can filter this exactly
-- like actions/register_items (.in("project_id", projectIds)) in the same
-- parallel batch, with no extra round trip to resolve action -> project first.
create or replace view action_comments_current with (security_invoker = true) as
select distinct on (ac.action_id, ac.column_id)
  ac.id as comment_id, ac.action_id, ac.column_id, ac.body,
  ac.author_id, ac.author_name, ac.created_at, a.project_id
from action_comments ac
join actions a on a.id = ac.action_id
where ac.deleted_at is null
order by ac.action_id, ac.column_id, ac.created_at desc;

-- ---------- 4. actions_archive ----------
-- No FK on action_id -- the source row is gone by the time this is written.
create table if not exists actions_archive (
  id              uuid primary key default gen_random_uuid(),
  action_id       uuid not null,
  project_id      uuid not null,
  program_id      uuid not null,
  archived_at     timestamptz not null default now(),
  archived_reason text not null default 'deleted',
  action          jsonb not null,
  comments        jsonb not null default '[]'::jsonb
);
create index if not exists actions_archive_project_id_idx on actions_archive(project_id);

-- ---------- 5. archive_action_before_delete trigger ----------
-- BEFORE DELETE fires while the row (and its action_comments, FK'd ON DELETE
-- CASCADE) are still fully intact -- Postgres only cascades to children once
-- the parent row is actually removed, which happens after BEFORE triggers
-- run -- so every comment (including soft-deleted) can be captured here.
-- security definer, owned by the same role that owns actions_archive, so
-- the insert bypasses actions_archive's own RLS the same way
-- roll_program_week()'s unconditional delete from actions already bypasses
-- actions_read/actions_write today (table owners bypass their own RLS by
-- default) -- not a new mechanism, the one this schema already relies on.
-- Fires for EVERY delete of an actions row, so it catches both
-- roll_program_week()'s weekly archival of closed actions and a manual
-- db.deleteAction() call, with zero changes to either.
create or replace function archive_action_before_delete()
returns trigger language plpgsql security definer set search_path = '' as $$
declare
  v_program_id uuid;
  v_comments   jsonb;
begin
  select pr.program_id into v_program_id from public.projects pr where pr.id = old.project_id;
  select coalesce(jsonb_agg(to_jsonb(c)), '[]'::jsonb) into v_comments
    from public.action_comments c where c.action_id = old.id;

  insert into public.actions_archive (action_id, project_id, program_id, archived_reason, action, comments)
  values (old.id, old.project_id, v_program_id, 'deleted', to_jsonb(old), v_comments);

  return old;
end;
$$;

drop trigger if exists trg_archive_action_before_delete on actions;
create trigger trg_archive_action_before_delete
  before delete on actions
  for each row execute function archive_action_before_delete();

-- ---------- 6. RLS helpers ----------
-- Factored out of the policies on purpose: a later external-collaborator role
-- can `create or replace function` these two to OR in a collaborator branch
-- for visible_to/editable_by = 'everyone', without ever touching a
-- `create policy` statement. 'everyone'/'external' are already valid values
-- per the check constraints above; only 'internal' is actually reachable today.
create or replace function can_read_action_comment(p_action_id uuid, p_column_id uuid)
returns boolean language sql stable security definer set search_path = '' as $$
  select exists (
      select 1 from public.actions a
      where a.id = p_action_id and public.can_view_project(a.project_id)
    )
    and exists (
      select 1 from public.action_comment_columns c
      where c.id = p_column_id and c.visible_to in ('everyone', 'internal')
    );
$$;

create or replace function can_write_action_comment(p_action_id uuid, p_column_id uuid)
returns boolean language sql stable security definer set search_path = '' as $$
  select exists (
      select 1 from public.actions a
      where a.id = p_action_id and public.can_edit_project(a.project_id)
    )
    and exists (
      select 1 from public.action_comment_columns c
      where c.id = p_column_id and c.editable_by in ('everyone', 'internal')
    );
$$;

grant execute on function can_read_action_comment(uuid, uuid)  to authenticated;
grant execute on function can_write_action_comment(uuid, uuid) to authenticated;

-- ---------- 7. RLS ----------
alter table action_comment_columns enable row level security;
alter table action_comments         enable row level security;
alter table actions_archive         enable row level security;

drop policy if exists action_comment_columns_read  on action_comment_columns;
drop policy if exists action_comment_columns_write on action_comment_columns;
create policy action_comment_columns_read on action_comment_columns for select
  using (exists (
    select 1 from projects pr where pr.program_id = action_comment_columns.program_id and can_view_project(pr.id)
  ));
create policy action_comment_columns_write on action_comment_columns for all
  using (is_program_lead(program_id) or is_app_admin())
  with check (is_program_lead(program_id) or is_app_admin());

drop policy if exists action_comments_read   on action_comments;
drop policy if exists action_comments_insert on action_comments;
create policy action_comments_read on action_comments for select
  using (can_read_action_comment(action_id, column_id));
create policy action_comments_insert on action_comments for insert
  with check (can_write_action_comment(action_id, column_id));
-- No update/delete policy -- soft_delete_action_comment() is the only path.

drop policy if exists actions_archive_read on actions_archive;
create policy actions_archive_read on actions_archive for select
  using (can_view_project(project_id));
-- No insert/update/delete policy -- only the security-definer trigger writes here.

-- ---------- 8. soft_delete_action_comment ----------
create or replace function soft_delete_action_comment(p_comment_id uuid, p_deleter_name text)
returns void language plpgsql security invoker set search_path = '' as $$
declare
  v_action_id  uuid;
  v_project_id uuid;
  v_program_id uuid;
begin
  select action_id into v_action_id from public.action_comments where id = p_comment_id;
  if v_action_id is null then
    raise exception 'not_found';
  end if;

  select project_id into v_project_id from public.actions where id = v_action_id;
  select program_id into v_program_id from public.projects where id = v_project_id;

  if not (public.is_program_lead(v_program_id) or public.is_app_admin()) then
    raise exception 'not_permitted';
  end if;

  update public.action_comments
     set deleted_at = now(), deleted_by = auth.uid(), deleted_by_name = p_deleter_name
   where id = p_comment_id;
end;
$$;

grant execute on function soft_delete_action_comment(uuid, text) to authenticated;

commit;
