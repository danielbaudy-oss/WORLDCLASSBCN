-- Automatic year closing, part 2 (the schedule). Needs 20261231150000.
-- Design: .agents/tasks/year-close-auto/design.md.
--
-- pg_cron runs inside the database, without any user session. Every hour, at minute 0, it calls
-- close_due_years('cron'). The function decides by the Europe/Madrid date whether a year has
-- ended; in every other run it returns after one lookup. 1 January 00:00 in Madrid is
-- 31 December 23:00 UTC, which is one of the hourly runs, so the closing happens at midnight
-- Madrid time. A failed run is retried by the next hourly run; failures are recorded in
-- cron.job_run_details (status 'failed' and the error message).
--
-- Safe to run twice: cron.schedule() with an existing job name updates that job.
--
-- Undo: select cron.unschedule('year-close');
--       (the extension can stay; drop extension pg_cron removes it if nothing else uses it)
create extension if not exists pg_cron with schema pg_catalog;

select cron.schedule('year-close', '0 * * * *', $cron$select public.close_due_years('cron')$cron$);
