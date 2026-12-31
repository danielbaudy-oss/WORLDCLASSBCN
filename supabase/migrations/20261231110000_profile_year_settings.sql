-- Year 2027, step A (schema): per-year profile settings + leave limit counted per year.
-- Design: .agents/tasks/year-2027/design.md (sections 2.3, 3.1, 3.2, 6).
--
-- profile_year_settings: one row = the settings a person had in a CLOSED year (leave days, prep
-- hours, contract dates, rate, adjustment, role, status). profiles keeps the live year. Reading
-- rule (frontend, trigger, Atlas): a year that has a row for the person uses the row, a year
-- without a row uses profiles.
--
-- enforce_leave_allocation_limit(): a leave request now counts in the year of its start_date.
-- Used days = approved rows of that type with start_date in that year; limit = the saved row of
-- that person and year if it exists, else profiles. Until step B inserts rows, the limit is read
-- from profiles exactly as before. A date move on an approved row is let through only while the
-- row stays in the same year. The message keeps the LIMITE_PERMISO marker and names the year.
--
-- Safe to run twice (IF NOT EXISTS / DROP ... IF EXISTS / CREATE OR REPLACE). No data rows.
--
-- Undo (only on Daniel's decision, and only after undoing step D, 20261231110300):
--   1. run .agents/tasks/year-2027/backup/enforce_leave_allocation_limit.before.sql
--      (the live definition saved on 2026-12-31 before this change)
--   2. DROP TABLE public.profile_year_settings;   -- holds only copies of profiles values

create table if not exists public.profile_year_settings (
  id uuid primary key default gen_random_uuid(),
  profile_id uuid not null references public.profiles(id) on update cascade on delete cascade,
  year integer not null check (year between 2020 and 2100),
  role text not null,
  status text not null,
  expected_yearly_hours integer not null,
  hours_adjustment numeric not null default 0,
  annual_days integer not null,
  personal_days integer not null,
  school_days integer not null,
  med_appt_hours numeric not null,
  unpaid_days integer not null,
  prep_time_yearly numeric not null,
  contract_start date,
  contract_end date,
  created_at timestamptz not null default now(),
  constraint profile_year_settings_unique_year unique (profile_id, year)
);
alter table public.profile_year_settings enable row level security;
drop policy if exists "Admins manage profile year settings" on public.profile_year_settings;
create policy "Admins manage profile year settings" on public.profile_year_settings
  for all using ((select is_admin())) with check ((select is_admin()));
drop policy if exists "Employees read own profile year settings" on public.profile_year_settings;
create policy "Employees read own profile year settings" on public.profile_year_settings
  for select using (profile_id = (select auth.uid()));
drop trigger if exists audit_profile_year_settings on public.profile_year_settings;
create trigger audit_profile_year_settings
  after insert or update or delete on public.profile_year_settings
  for each row execute function audit_trigger_fn();

create or replace function public.enforce_leave_allocation_limit()
returns trigger language plpgsql security definer set search_path to 'public' as $function$
declare
  v_alloc integer;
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
  v_label := case new.type when 'Annual' then 'Vacaciones' when 'Personal' then 'D.R. Empleado' when 'School' then 'D.R. Empresa' end;
  select coalesce(sum(days),0) into v_used
    from holiday_requests
   where user_id = new.user_id and type = new.type and status = 'Approved' and id <> new.id
     and start_date >= make_date(v_year, 1, 1) and start_date < make_date(v_year + 1, 1, 1);
  if v_used + coalesce(new.days,0) > v_alloc then
    raise exception
      'LIMITE_PERMISO: % ya tiene % de % dias de % asignados en %. No se pueden asignar mas (limite: % dias).',
      coalesce(v_name,'El empleado'), v_used, v_alloc, v_label, v_year, v_alloc
      using errcode = 'check_violation';
  end if;
  return new;
end;
$function$;
