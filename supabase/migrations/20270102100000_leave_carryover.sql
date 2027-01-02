-- Días traspasados: Vacaciones days carried over by hand INTO a year, used before that year's own
-- days; the leave-limit trigger counts them. Design: .agents/tasks/leave-carryover/design.md.
--
-- leave_carryover: one row = the Vacaciones days an admin carried over INTO `year` for one person
-- (edit modal, field "Días traspasados de <year - 1>"). Nothing fills it automatically; the year
-- closing (close_due_years) neither reads nor writes it. No row = 0 days.
--
-- enforce_leave_allocation_limit(): for type Annual the limit of a year is that year's allocation
-- (saved row of a closed year, else profiles: unchanged) PLUS that year's leave_carryover days.
-- Personal and School unchanged. Without a row the function accepts, blocks and words its message
-- exactly as the previous version (20261231110000).
--
-- Safe to run twice (IF NOT EXISTS / DROP POLICY IF EXISTS / CREATE OR REPLACE). No data rows.
--
-- Undo (only on Daniel's decision; first redeploy the frontend of the previous release, which does
-- not read leave_carryover):
--   1. run .agents/tasks/leave-carryover/backup/enforce_leave_allocation_limit.before.sql
--   2. keep a copy of what was entered: select * from public.leave_carryover;  (also in audit_log)
--   3. drop table public.leave_carryover;

create table if not exists public.leave_carryover (
  id uuid primary key default gen_random_uuid(),
  profile_id uuid not null references public.profiles(id) on update cascade on delete cascade,
  year integer not null check (year between 2020 and 2100),
  days integer not null default 0 check (days between 0 and 365),
  created_at timestamptz not null default now(),
  constraint leave_carryover_unique_year unique (profile_id, year)
);
alter table public.leave_carryover enable row level security;
drop policy if exists "Admins manage leave carryover" on public.leave_carryover;
create policy "Admins manage leave carryover" on public.leave_carryover
  for all using ((select is_admin())) with check ((select is_admin()));
drop policy if exists "Employees read own leave carryover" on public.leave_carryover;
create policy "Employees read own leave carryover" on public.leave_carryover
  for select using (profile_id = (select auth.uid()));
revoke all on table public.leave_carryover from anon;
create or replace trigger audit_leave_carryover
  after insert or update or delete on public.leave_carryover
  for each row execute function audit_trigger_fn();

create or replace function public.enforce_leave_allocation_limit()
returns trigger language plpgsql security definer set search_path to 'public' as $function$
declare
  v_alloc integer;
  v_carry integer := 0;
  v_limit integer;
  v_used  numeric;
  v_name  text;
  v_label text;
  v_year  integer;
begin
  if new.status <> 'Approved' or new.type not in ('Annual','Personal','School') then
    return new;
  end if;
  -- A leave request counts in the year of its start_date.
  v_year := extract(year from new.start_date)::integer;
  -- Date move on an already-approved row of the same type, inside the same year, day count not
  -- grown: allowed. A move into another year is checked against that year.
  if tg_op = 'UPDATE'
     and old.status = 'Approved' and old.type = new.type
     and coalesce(new.days,0) <= coalesce(old.days,0)
     and extract(year from old.start_date)::integer = v_year then
    return new;
  end if;
  select name into v_name from profiles where id = new.user_id;
  -- Allocation of that year: the saved settings of a closed year when they exist, else the profile.
  select case new.type when 'Annual' then annual_days when 'Personal' then personal_days when 'School' then school_days end
    into v_alloc from profile_year_settings where profile_id = new.user_id and year = v_year;
  if v_alloc is null then
    select case new.type when 'Annual' then coalesce(annual_days, 31) when 'Personal' then coalesce(personal_days, 3) when 'School' then coalesce(school_days, 4) end
      into v_alloc from profiles where id = new.user_id;
  end if;
  if v_alloc is null then
    v_alloc := case new.type when 'Annual' then 31 when 'Personal' then 3 else 4 end;
  end if;
  -- Vacaciones: plus the days carried over into that year by an admin (leave_carryover).
  if new.type = 'Annual' then
    select coalesce(max(days), 0) into v_carry
      from leave_carryover where profile_id = new.user_id and year = v_year;
  end if;
  v_limit := v_alloc + v_carry;
  v_label := case new.type when 'Annual' then 'Vacaciones' when 'Personal' then 'D.R. Empleado' when 'School' then 'D.R. Empresa' end;
  select coalesce(sum(days),0) into v_used
    from holiday_requests
   where user_id = new.user_id and type = new.type and status = 'Approved' and id <> new.id
     and start_date >= make_date(v_year, 1, 1) and start_date < make_date(v_year + 1, 1, 1);
  if v_used + coalesce(new.days,0) > v_limit then
    if v_carry > 0 then
      raise exception
        'LIMITE_PERMISO: % ya tiene % de % dias de % asignados en % (% + % traspasados de %). No se pueden asignar mas (limite: % dias).',
        coalesce(v_name,'El empleado'), v_used, v_limit, v_label, v_year, v_alloc, v_carry, v_year - 1, v_limit
        using errcode = 'check_violation';
    end if;
    raise exception
      'LIMITE_PERMISO: % ya tiene % de % dias de % asignados en %. No se pueden asignar mas (limite: % dias).',
      coalesce(v_name,'El empleado'), v_used, v_alloc, v_label, v_year, v_alloc
      using errcode = 'check_violation';
  end if;
  return new;
end;
$function$;
