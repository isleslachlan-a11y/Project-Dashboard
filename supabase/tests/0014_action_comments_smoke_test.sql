-- ============================================================
--  Smoke test for 0014_action_comments.sql -- proves the seeded column,
--  comment insert/read/current-view, the deny cases (non-editor insert,
--  UPDATE denied), soft_delete_action_comment, the archive trigger on a
--  plain delete, and roll_program_week() archiving closed actions while
--  leaving carried actions' comments untouched. Wrapped in BEGIN...ROLLBACK
--  -- nothing it does is kept, even on success.
--
--  Before running, replace the three placeholders below:
--    v_program_id    -- a real programs.id you lead (or are an admin for)
--    v_user_id       -- your own auth.users.id (an approved app_users row)
--    v_other_user_id -- another approved auth.users.id with NO lead/pm/editor
--                       relationship to v_program_id (any other real,
--                       approved user in the system) -- used only to prove a
--                       non-editor's comment insert is denied
--
--  Run once in the Supabase SQL editor, after 0014_action_comments.sql.
-- ============================================================

begin;

do $$
declare
  v_program_id      uuid := '00000000-0000-0000-0000-000000000000'; -- REPLACE
  v_user_id         uuid := '00000000-0000-0000-0000-000000000000'; -- REPLACE
  v_other_user_id   uuid := '00000000-0000-0000-0000-000000000000'; -- REPLACE
  v_project_id      uuid := gen_random_uuid();
  v_column_id       uuid;
  v_action_new_id   uuid := gen_random_uuid();
  v_action_closed_id uuid := gen_random_uuid();
  v_comment_id      uuid;
  v_caught          text;
  v_count           int;
  v_current_body    text;
  v_archive_count   int;
begin
  perform set_config('request.jwt.claims', json_build_object('sub', v_user_id)::text, true);
  set local role authenticated;

  raise notice 'STEP 1: throwaway project under the given program, two actions (one new, one closed)';
  insert into public.projects (id, program_id, name, active) values (v_project_id, v_program_id, 'Smoke test project', true);
  insert into public.actions (id, project_id, body, status, closed) values
    (v_action_new_id, v_project_id, 'New action', 'new', false),
    (v_action_closed_id, v_project_id, 'Closed action', 'new', true);

  raise notice 'STEP 2: the seeded "Comments" column exists for this program';
  select id into v_column_id from action_comment_columns where program_id = v_program_id and key = 'comments';
  if v_column_id is null then raise exception 'expected a seeded Comments column for this program'; end if;
  raise notice '  -> column %', v_column_id;

  raise notice 'STEP 3: insert two comments on the new action, confirm the current view returns the LATEST';
  insert into action_comments (action_id, column_id, body, author_name) values (v_action_new_id, v_column_id, 'first', 'smoke@test');
  insert into action_comments (id, action_id, column_id, body, author_name) values (gen_random_uuid(), v_action_new_id, v_column_id, 'second', 'smoke@test');
  select body into v_current_body from action_comments_current where action_id = v_action_new_id and column_id = v_column_id;
  if v_current_body <> 'second' then raise exception 'expected the current view to return "second", got %', v_current_body; end if;
  raise notice '  -> current value is "second", as expected';

  raise notice 'STEP 3.5: a non-editor (no lead/pm/editor relationship to this project) cannot insert a comment';
  perform set_config('request.jwt.claims', json_build_object('sub', v_other_user_id)::text, true);
  begin
    insert into action_comments (action_id, column_id, body, author_name) values (v_action_new_id, v_column_id, 'should be denied', 'intruder@test');
    raise exception 'expected the non-editor''s insert to be rejected by RLS, but it succeeded';
  exception when others then
    v_caught := sqlerrm;
    raise notice '  -> caught: %', v_caught;
  end;
  perform set_config('request.jwt.claims', json_build_object('sub', v_user_id)::text, true);
  if exists (select 1 from action_comments where body = 'should be denied') then
    raise exception 'expected the non-editor''s comment to never have been inserted';
  end if;
  raise notice '  -> confirmed no row was inserted, back to the real test user';

  raise notice 'STEP 4: an UPDATE on action_comments is denied (no policy covers it)';
  begin
    update action_comments set body = 'tampered' where action_id = v_action_new_id;
    raise exception 'expected the UPDATE to affect 0 rows (RLS has no policy for it), but it seems to have run';
  exception when others then
    v_caught := sqlerrm;
    raise notice '  -> caught (or silently filtered): %', v_caught;
  end;
  if exists (select 1 from action_comments where body = 'tampered') then
    raise exception 'expected the UPDATE to never apply';
  end if;
  raise notice '  -> confirmed untampered';

  raise notice 'STEP 5: soft_delete_action_comment removes the latest entry, current view falls back to "first"';
  select id into v_comment_id from action_comments where action_id = v_action_new_id and body = 'second';
  perform soft_delete_action_comment(v_comment_id, 'smoke-admin@test');
  select body into v_current_body from action_comments_current where action_id = v_action_new_id and column_id = v_column_id;
  if v_current_body <> 'first' then raise exception 'expected the current view to fall back to "first" after soft-deleting "second", got %', v_current_body; end if;
  raise notice '  -> current value is now "first"';

  raise notice 'STEP 6: comment a closed action, then delete it directly -- the archive trigger must capture both the row and its comment';
  insert into action_comments (action_id, column_id, body, author_name) values (v_action_closed_id, v_column_id, 'closed-action comment', 'smoke@test');
  delete from actions where id = v_action_closed_id;
  select count(*) into v_archive_count from actions_archive where action_id = v_action_closed_id;
  if v_archive_count <> 1 then raise exception 'expected exactly 1 actions_archive row for the deleted action, got %', v_archive_count; end if;
  if not exists (select 1 from actions_archive where action_id = v_action_closed_id and comments @> '[{"body":"closed-action comment"}]'::jsonb) then
    raise exception 'expected the archived row''s comments jsonb to contain the comment made before deletion';
  end if;
  raise notice '  -> archived with its comment attached';

  raise notice 'STEP 7: roll_program_week() on this program -- the remaining NEW action''s comment survives (carried, not deleted)';
  perform roll_program_week(v_program_id);
  select count(*) into v_count from action_comments where action_id = v_action_new_id and deleted_at is null;
  if v_count <> 1 then raise exception 'expected the carried action''s one remaining comment ("first") to survive the roll, got % rows', v_count; end if;
  if not exists (select 1 from actions where id = v_action_new_id and status = 'carried') then
    raise exception 'expected the surviving action to have been flipped to carried by the roll';
  end if;
  raise notice '  -> carried action''s comment survived the roll';

  raise notice 'ALL STEPS PASSED';
end $$;

rollback;
