-- Automatic year closing, part 1 (schema, functions, trigger, bookkeeping row for 2026).
-- Design: .agents/tasks/year-close-auto/design.md. Needs 20261231110000 (profile_year_settings).
--
-- What it automates (the manual steps B and D of the 2026 -> 2027 rollover):
--   phase 1 "snapshot": when a year has ended (Europe/Madrid), every profile's settings are copied
--            into profile_year_settings as that year, once, before any UPDATE on profiles can
--            change them.
--   phase 2 "reset":    Active people whose contract started during the closed year and who have
--            no contract end get the full-year allocation in profiles (31 / 3 / 4 days, 20 h visita
--            médica, 10 unpaid days; teachers' prep = 70 h x jornada % in force on 31 December;
--            other roles keep their prep value). Their closed-year row keeps the prorated values.
--
-- Who runs it:
--   pg_cron, every hour (20261231150100)          -> close_due_years('cron'):           phases 1 + 2
--   any admin opening the admin panel             -> ensure_years_closed():             phases 1 + 2
--   any UPDATE statement on profiles (trigger)    -> close_due_years('profile_update'): phase 1 only
-- Each phase runs once per year: year_closings holds one row per closed year (phase 1 done) and its
-- reset_at (phase 2 done). A later run changes nothing. Phase 2 touches a profile only while its six
-- allocation values still equal its saved row, so a value edited in between is never overwritten.
--
-- 2026 was closed by hand on 2026-12-31 (migrations 20261231110100 and 20261231110300). The row
-- inserted at the end of this file records that, so the automation starts with 2027 -> 2028 and
-- changes nothing at midnight tonight.
--
-- Safe to run twice (IF NOT EXISTS / DROP POLICY IF EXISTS / CREATE OR REPLACE / ON CONFLICT DO NOTHING).
--
-- Undo (in this order; no closed-year data is removed):
--   select cron.unschedule('year-close');                                  -- if 20261231150100 ran
--   drop trigger if exists profiles_year_close_guard on public.profiles;
--   drop function if exists public.ensure_years_closed();
--   drop function if exists public.profiles_year_close_guard();
--   drop function if exists public.close_due_years(text, boolean);
--   drop function if exists public.year_close_today();
--   drop table if exists public.year_closings;                             -- bookkeeping only
-- The frontend then shows "El cierre automático ... no se ha podido completar" in the admin panel
-- until the previous frontend files are redeployed.

-- ---------------------------------------------------------------------------------------------
-- Bookkeeping: one row per closed year.
-- ---------------------------------------------------------------------------------------------
create table if not exists public.year_closings (
  id uuid primary key default gen_random_uuid(),
  year integer not null check (year between 2020 and 2100),
  closed_at timestamptz not null default now(),   -- phase 1 (settings saved)
  source text not null,                           -- 'cron' | 'admin' | 'profile_update' | 'manual'
  profiles_saved integer not null default 0,      -- profile_year_settings rows written by phase 1
  reset_at timestamptz,                           -- phase 2 (full-year allocations); null = pending
  reset_source text,
  profiles_reset integer not null default 0,
  -- { "reset":  [ { profile_id, name, role, before: {six values}, after: {six values} } ],
  --   "review": [ { profile_id, name, reason: inactive | contract_end | changed | created_after } ] }
  details jsonb not null default '{}'::jsonb,
  constraint year_closings_year_key unique (year)
);

alter table public.year_closings enable row level security;

-- Admins read; nobody writes from a client (only close_due_years(), a SECURITY DEFINER function).
drop policy if exists "Admins read year closings" on public.year_closings;
create policy "Admins read year closings" on public.year_closings
  for select using ((select is_admin()));

revoke all on table public.year_closings from anon, authenticated;
grant select on table public.year_closings to authenticated;

create or replace trigger audit_year_closings
  after insert or update or delete on public.year_closings
  for each row execute function audit_trigger_fn();

-- ---------------------------------------------------------------------------------------------
-- The year boundary is Europe/Madrid (the database runs in UTC). Single place for that rule.
-- ---------------------------------------------------------------------------------------------
create or replace function public.year_close_today()
returns date
language sql
stable
set search_path to 'public'
as $function$
  select (now() at time zone 'Europe/Madrid')::date;
$function$;

-- ---------------------------------------------------------------------------------------------
-- The closing itself. Not callable by clients (see the REVOKE below).
--   p_source: who triggered it ('cron', 'admin', 'profile_update'); stored in year_closings.
--   p_reset:  true = phases 1 and 2; false = phase 1 only (the profiles trigger: a BEFORE trigger
--             on profiles must not update profiles rows itself).
-- Returns { initialised, current_year, closed_through, closed_now, reset_now, reset_pending }.
-- ---------------------------------------------------------------------------------------------
create or replace function public.close_due_years(p_source text default 'cron', p_reset boolean default true)
returns jsonb
language plpgsql
security definer
set search_path to 'public'
as $function$
declare
  v_today   date    := public.year_close_today();
  v_current integer := extract(year from v_today)::integer;
  v_last    integer;
  v_year    integer;
  v_saved   integer;
  v_closed  integer[] := '{}';
  v_resets  integer[] := '{}';
  v_reset   jsonb;
  v_review  jsonb;
  v_rate    numeric;
  v_prep    numeric;
  c         record;
  r         record;
begin
  if p_source is null or p_source not in ('cron', 'admin', 'profile_update') then
    raise exception 'close_due_years: origen no válido';
  end if;

  select max(year) into v_last from year_closings;
  -- No closed year on record: the starting point is unknown, so nothing is done (the admin panel
  -- shows it). The 2026 row at the end of this migration is the starting point.
  if v_last is null then
    return jsonb_build_object('initialised', false, 'current_year', v_current);
  end if;

  -- Fast path: nothing to do (every hourly run and every profiles UPDATE except the first of a year).
  if v_last >= v_current - 1
     and (not p_reset or not exists (select 1 from year_closings where reset_at is null)) then
    return jsonb_build_object(
      'initialised', true, 'current_year', v_current, 'closed_through', v_last,
      'closed_now', '[]'::jsonb, 'reset_now', '[]'::jsonb,
      'reset_pending', (select coalesce(jsonb_agg(year order by year), '[]'::jsonb) from year_closings where reset_at is null));
  end if;

  -- One closer at a time; whoever waited here re-reads the state and finds the work done.
  perform pg_advisory_xact_lock(20261231);
  select max(year) into v_last from year_closings;

  -- Phase 1: save the settings of every year that has ended and is not closed yet.
  for v_year in v_last + 1 .. v_current - 1 loop
    insert into profile_year_settings
      (profile_id, year, role, status, expected_yearly_hours, hours_adjustment, annual_days, personal_days,
       school_days, med_appt_hours, unpaid_days, prep_time_yearly, contract_start, contract_end)
    select p.id, v_year, p.role, p.status, p.expected_yearly_hours, p.hours_adjustment, p.annual_days, p.personal_days,
           p.school_days, p.med_appt_hours, p.unpaid_days, p.prep_time_yearly, p.contract_start, p.contract_end
      from profiles p
     -- a profile created after the year ended (Madrid time) was not part of that year
     where p.created_at < (make_date(v_year + 1, 1, 1)::timestamp at time zone 'Europe/Madrid')
    on conflict (profile_id, year) do nothing;
    get diagnostics v_saved = row_count;
    insert into year_closings (year, source, profiles_saved) values (v_year, p_source, v_saved);
    v_closed := v_closed || v_year;
  end loop;

  -- Phase 2: full-year allocation for the people who started during a closed year.
  if p_reset then
    for c in select year from year_closings where reset_at is null order by year loop
      v_reset := '[]'::jsonb;
      v_review := '[]'::jsonb;
      for r in
        select p.id, p.name, p.role, p.status, p.contract_end, p.expected_yearly_hours,
               p.annual_days, p.personal_days, p.school_days, p.med_appt_hours, p.unpaid_days, p.prep_time_yearly,
               (s.profile_id is not null) as has_saved_row,
               (s.profile_id is not null
                and p.annual_days = s.annual_days and p.personal_days = s.personal_days and p.school_days = s.school_days
                and p.med_appt_hours = s.med_appt_hours and p.unpaid_days = s.unpaid_days
                and p.prep_time_yearly = s.prep_time_yearly) as same_as_saved
          from profiles p
          left join profile_year_settings s on s.profile_id = p.id and s.year = c.year
         where p.contract_start between make_date(c.year, 1, 1) and make_date(c.year, 12, 31)
         order by p.name, p.id
      loop
        if r.status <> 'Active' then
          v_review := v_review || jsonb_build_object('profile_id', r.id, 'name', r.name, 'reason', 'inactive');
        elsif r.contract_end is not null then
          v_review := v_review || jsonb_build_object('profile_id', r.id, 'name', r.name, 'reason', 'contract_end');
        elsif not r.has_saved_row then
          v_review := v_review || jsonb_build_object('profile_id', r.id, 'name', r.name, 'reason', 'created_after');
        elsif not r.same_as_saved then
          -- edited between phase 1 and phase 2: the edit wins
          v_review := v_review || jsonb_build_object('profile_id', r.id, 'name', r.name, 'reason', 'changed');
        else
          -- jornada % in force on 31 December of the closed year: the last jornada period dated up
          -- to that day, else the profile's rate
          select j.yearly_hours into v_rate
            from jornada_segments j
           where j.profile_id = r.id and j.valid_from <= make_date(c.year, 12, 31)
           order by j.valid_from desc limit 1;
          v_rate := coalesce(v_rate, r.expected_yearly_hours);
          v_prep := case when r.role = 'teacher' then round(70 * least(1, v_rate / 1230.0), 1) else r.prep_time_yearly end;
          if (r.annual_days, r.personal_days, r.school_days, r.med_appt_hours, r.unpaid_days, r.prep_time_yearly)
             is distinct from (31, 3, 4, 20::numeric, 10, v_prep) then
            update profiles
               set annual_days = 31, personal_days = 3, school_days = 4, med_appt_hours = 20, unpaid_days = 10,
                   prep_time_yearly = v_prep
             where id = r.id;
            v_reset := v_reset || jsonb_build_object(
              'profile_id', r.id, 'name', r.name, 'role', r.role,
              'before', jsonb_build_object('annual_days', r.annual_days, 'personal_days', r.personal_days, 'school_days', r.school_days,
                                           'med_appt_hours', r.med_appt_hours, 'unpaid_days', r.unpaid_days, 'prep_time_yearly', r.prep_time_yearly),
              'after', jsonb_build_object('annual_days', 31, 'personal_days', 3, 'school_days', 4,
                                          'med_appt_hours', 20, 'unpaid_days', 10, 'prep_time_yearly', v_prep));
          end if;
        end if;
      end loop;
      update year_closings
         set reset_at = now(), reset_source = p_source, profiles_reset = jsonb_array_length(v_reset),
             details = jsonb_build_object('reset', v_reset, 'review', v_review)
       where year = c.year;
      v_resets := v_resets || c.year;
    end loop;
  end if;

  return jsonb_build_object(
    'initialised', true, 'current_year', v_current,
    'closed_through', (select max(year) from year_closings),
    'closed_now', to_jsonb(v_closed), 'reset_now', to_jsonb(v_resets),
    'reset_pending', (select coalesce(jsonb_agg(year order by year), '[]'::jsonb) from year_closings where reset_at is null));
end;
$function$;

-- ---------------------------------------------------------------------------------------------
-- Guard on profiles: the first UPDATE statement of a new year saves the ended year first
-- (phase 1), so no edit made for the new year can reach the closed year's row. If the closing
-- fails, the UPDATE fails too (nothing is lost; cron and the admin panel retry).
-- ---------------------------------------------------------------------------------------------
create or replace function public.profiles_year_close_guard()
returns trigger
language plpgsql
security definer
set search_path to 'public'
as $function$
begin
  perform public.close_due_years('profile_update', false);
  return null;
end;
$function$;

-- CREATE OR REPLACE TRIGGER (not DROP + CREATE): it does not take an exclusive lock on profiles, so
-- nobody reading profiles waits while this migration runs.
create or replace trigger profiles_year_close_guard
  before update on public.profiles
  for each statement execute function public.profiles_year_close_guard();

-- ---------------------------------------------------------------------------------------------
-- RPC for the admin panel: runs the closing if it is due and returns the state. Admins only.
-- ---------------------------------------------------------------------------------------------
create or replace function public.ensure_years_closed()
returns jsonb
language plpgsql
security definer
set search_path to 'public'
as $function$
begin
  if not (select is_admin()) then
    raise exception 'Solo administradores autorizados pueden consultar el cierre de año'
      using errcode = 'insufficient_privilege';
  end if;
  return public.close_due_years('admin', true);
end;
$function$;

-- Execute rights. New functions in public get EXECUTE for PUBLIC, anon, authenticated and
-- service_role by default; only ensure_years_closed() is meant for clients (signed-in users, and
-- it checks is_admin() itself). The others run as their owner from cron, the trigger and the RPC.
revoke all on function public.year_close_today() from public, anon, authenticated, service_role;
revoke all on function public.close_due_years(text, boolean) from public, anon, authenticated, service_role;
revoke all on function public.profiles_year_close_guard() from public, anon, authenticated, service_role;
revoke all on function public.ensure_years_closed() from public, anon, service_role;
grant execute on function public.ensure_years_closed() to authenticated;

-- ---------------------------------------------------------------------------------------------
-- Bookkeeping row for 2026 (closed by hand on 2026-12-31: step B saved 39 rows, step D reset five
-- people). No profile and no profile_year_settings row is touched. Inserted only if absent.
-- ---------------------------------------------------------------------------------------------
insert into public.year_closings
  (year, closed_at, source, profiles_saved, reset_at, reset_source, profiles_reset, details)
select
  2026,
  coalesce((select min(created_at) from public.profile_year_settings where year = 2026), now()),
  'manual',
  (select count(*) from public.profile_year_settings where year = 2026),
  timestamptz '2026-12-31 10:27:44+00',
  'manual',
  5,
  jsonb_build_object(
    'reset', (
      select coalesce(jsonb_agg(jsonb_build_object(
               'profile_id', s.profile_id, 'name', p.name, 'role', s.role,
               'before', jsonb_build_object('annual_days', s.annual_days, 'personal_days', s.personal_days, 'school_days', s.school_days,
                                            'med_appt_hours', s.med_appt_hours, 'unpaid_days', s.unpaid_days, 'prep_time_yearly', s.prep_time_yearly),
               'after', jsonb_build_object('annual_days', 31, 'personal_days', 3, 'school_days', 4,
                                           'med_appt_hours', 20, 'unpaid_days', 10, 'prep_time_yearly', v.prep))
             order by p.name, p.id), '[]'::jsonb)
        from (values
               ('25731a60-7fba-473e-b4bc-9464a360bd09'::uuid, 10.5::numeric),
               ('2ebd6b43-fdb4-4cb0-81fe-44a8c86b6188'::uuid, 49.0::numeric),
               ('f877ea55-86e5-466d-9464-5da01f7735a2'::uuid, 70::numeric),
               ('7491ba50-a7bc-415b-9009-1ccd335735df'::uuid, 56.0::numeric),
               ('71a9e6f9-7b64-4393-8bec-43c99592b537'::uuid, 42.0::numeric)
             ) as v(id, prep)
        join public.profile_year_settings s on s.profile_id = v.id and s.year = 2026
        join public.profiles p on p.id = v.id),
    'review', (
      select coalesce(jsonb_agg(jsonb_build_object(
               'profile_id', s.profile_id, 'name', p.name,
               'reason', case when s.status <> 'Active' then 'inactive' else 'contract_end' end)
             order by p.name, p.id), '[]'::jsonb)
        from public.profile_year_settings s
        join public.profiles p on p.id = s.profile_id
       where s.year = 2026
         and s.contract_start between date '2026-01-01' and date '2026-12-31'
         and (s.status <> 'Active' or s.contract_end is not null)))
on conflict (year) do nothing;
