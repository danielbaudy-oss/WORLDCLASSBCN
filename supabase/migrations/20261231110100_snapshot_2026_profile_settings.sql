-- Year 2027, step B (data, run once): save every profile's current settings as year 2026.
-- Design: .agents/tasks/year-2027/design.md (sections 3.1, 6). Needs step A (20261231110000).
--
-- 39 rows expected (one per profile, Active and Inactive). The values equal profiles at the moment
-- of the insert, so nothing changes for any reader. From here on 2026 is read from these rows and
-- profiles holds the live year (2027 from 1 January).
--
-- Guard against a second run: inserts only while no 2026 row exists; ON CONFLICT DO NOTHING.
-- The audit trigger audit_profile_year_settings records the 39 INSERTs.
--
-- Undo (copies only; undo step D first): DELETE FROM public.profile_year_settings WHERE year = 2026;
--
-- Next rollover (end of 2027): the same statement with 2027 instead of 2026.

insert into public.profile_year_settings
  (profile_id, year, role, status, expected_yearly_hours, hours_adjustment, annual_days, personal_days,
   school_days, med_appt_hours, unpaid_days, prep_time_yearly, contract_start, contract_end)
select id, 2026, role, status, expected_yearly_hours, hours_adjustment, annual_days, personal_days,
       school_days, med_appt_hours, unpaid_days, prep_time_yearly, contract_start, contract_end
from public.profiles
where not exists (select 1 from public.profile_year_settings where year = 2026)
on conflict (profile_id, year) do nothing;
