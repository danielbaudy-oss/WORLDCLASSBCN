-- Year 2027, step D (data): 2027 leave allocation of the five Active people whose stored days were
-- prorated for a 2026 part-year contract. APPLIED LAST: after steps A-C, after the frontend
-- (APP_VERSION 20261231a) and after the class-helper edge function are deployed, because from this
-- point profiles holds 2027 values and only the new code reads 2026 from profile_year_settings.
-- Design: .agents/tasks/year-2027/design.md (sections 4, 6, 8). Needs step B (the 2026 rows).
--
-- Rule (Daniel, 2026-12-31): people whose contract started during 2026 count for the complete
-- 2027 at the same jornada percentage. Leave days depend only on the contract window, so they go
-- back to the role defaults for a full year: 31 / 3 / 4 days, 20 h visita médica, 10 unpaid days.
-- Teachers' prep hours = 70 h x jornada % (expected_yearly_hours / 1230, capped at 100 %).
--
--   Person (id)                                              Before (annual/personal/school/med h/unpaid/prep h)  After
--   Josue Quiña     25731a60-7fba-473e-b4bc-9464a360bd09      6 / 1 / 1 /  4 / 2 /  2                             31 / 3 / 4 / 20 / 10 / 10.5
--   LUCÍA MARTÍNEZ  2ebd6b43-fdb4-4cb0-81fe-44a8c86b6188      6 / 1 / 1 /  4 / 2 / 10.1                           31 / 3 / 4 / 20 / 10 / 49.0
--   Maja Prząda     f877ea55-86e5-466d-9464-5da01f7735a2     10 / 1 / 1 /  6 / 3 / 70   (admin)                   31 / 3 / 4 / 20 / 10 / 70 (prep not used for admins)
--   VERÓNICA        7491ba50-a7bc-415b-9009-1ccd335735df     26 / 3 / 3 / 17 / 9 / 21.8                           31 / 3 / 4 / 20 / 10 / 56.0
--   Zilia           71a9e6f9-7b64-4393-8bec-43c99592b537      4 / 3 / 1 /  3 / 1 /  7.3                           31 / 3 / 4 / 20 / 10 / 42.0
--
-- Not touched: Inactive profiles (ALEXANDRA DINU, JOSUE QUINA keep their prorated 2026 values),
-- SILVIA (contract ended 2026-06-30), everyone with a full-year 2026 contract.
--
-- Guard against a second run: a row is updated only while its six values still equal its saved
-- 2026 row, so a second run (or a run after someone edited the person) changes nothing.
-- Old values are also recorded by the audit_profiles trigger.
--
-- Undo:
--   UPDATE public.profiles p
--      SET (annual_days, personal_days, school_days, med_appt_hours, unpaid_days, prep_time_yearly)
--        = (s.annual_days, s.personal_days, s.school_days, s.med_appt_hours, s.unpaid_days, s.prep_time_yearly)
--     FROM public.profile_year_settings s
--    WHERE s.profile_id = p.id AND s.year = 2026
--      AND p.id IN ('25731a60-7fba-473e-b4bc-9464a360bd09', '2ebd6b43-fdb4-4cb0-81fe-44a8c86b6188',
--                   'f877ea55-86e5-466d-9464-5da01f7735a2', '7491ba50-a7bc-415b-9009-1ccd335735df',
--                   '71a9e6f9-7b64-4393-8bec-43c99592b537');

update public.profiles p
set annual_days = 31, personal_days = 3, school_days = 4, med_appt_hours = 20, unpaid_days = 10,
    prep_time_yearly = case when p.role = 'teacher'
                            then round(70 * least(1, p.expected_yearly_hours / 1230.0), 1)
                            else p.prep_time_yearly end
from public.profile_year_settings s
where s.profile_id = p.id and s.year = 2026
  and p.status = 'Active'
  and p.contract_start between date '2026-01-01' and date '2026-12-31'
  and p.contract_end is null
  and p.annual_days = s.annual_days and p.personal_days = s.personal_days and p.school_days = s.school_days
  and p.med_appt_hours = s.med_appt_hours and p.unpaid_days = s.unpaid_days and p.prep_time_yearly = s.prep_time_yearly;
