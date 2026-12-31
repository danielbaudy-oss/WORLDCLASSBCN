-- Year 2027, step C (data): the 2027 official public holidays for the Festivos/Puentes tab.
-- Design: .agents/tasks/year-2027/design.md (section 7). 14 new rows, no existing row is touched.
--
-- Sources (fetched 2026-12-31):
--   BOE: Resolución de 8 de octubre de 2026, de la Dirección General de Trabajo, por la que se
--        publica la relación de fiestas laborales para el año 2027 (BOE-A-2026-21254, BOE núm. 254,
--        13 October 2026), column Cataluña.
--        https://www.boe.es/diario_boe/txt.php?id=BOE-A-2026-21254
--   Generalitat de Catalunya: Ordre EMT/52/2026, de 25 de març, calendari oficial de festes
--        laborals a Catalunya per a l'any 2027 (DOGC núm. 9637, 1 April 2026,
--        CVE-DOGC-B-26089042-2026). Text read from
--        https://noticias.juridicas.com/base_datos/CCAA/994426-orden-emt-52-2026-de-25-mar-ca-cataluna-calendario-oficial-de-fiestas-laborales.html
--        (the DOGC / gencat pages returned no text to the fetch tool); same 12 dates as the BOE.
--   Ajuntament de Barcelona (the two local holidays):
--        https://ajuntament.barcelona.cat/calendarifestius/es/
--
-- Scope of each day:
--   national:           01-01 Año Nuevo, 01-06 Día de Reyes, 03-26 Viernes Santo, 05-01 Día del
--                       Trabajo, 10-12 Día de la Hispanidad, 11-01 Todos los Santos, 12-06 Día de la
--                       Constitución, 12-08 Inmaculada Concepción, 12-25 Navidad
--   Catalunya:          03-29 Lunes de Pascua, 06-24 Sant Joan, 09-11 Diada de Catalunya
--   Barcelona (local):  05-17 Segunda Pascua, 09-24 La Mercè
-- Not festivos in Catalunya in 2027 (BOE table): 25 March (Jueves Santo), 16 August, 26 December.
-- School closures and puentes for 2027 are NOT loaded (Daniel / Rocío add them in the tab).
-- The existing row "Vacaciones de Navidad" 2026-12-23 -> 2027-01-03 already covers 1-3 January 2027.
--
-- Guard against a second run: a row is inserted only if no row with the same start_date,
-- end_date and name exists.
--
-- Undo (only the rows this step created), or one by one in the Festivos tab:
--   DELETE FROM public.school_holidays
--    WHERE start_date = end_date AND type = 'Holiday'
--      AND (start_date, name) IN (
--        (date '2027-01-01', 'Año Nuevo'), (date '2027-01-06', 'Día de Reyes'), (date '2027-03-26', 'Viernes Santo'),
--        (date '2027-03-29', 'Lunes de Pascua'), (date '2027-05-01', 'Día del Trabajo'), (date '2027-05-17', 'Segunda Pascua'),
--        (date '2027-06-24', 'Sant Joan'), (date '2027-09-11', 'Diada de Catalunya'), (date '2027-09-24', 'La Mercè'),
--        (date '2027-10-12', 'Día de la Hispanidad'), (date '2027-11-01', 'Todos los Santos'), (date '2027-12-06', 'Día de la Constitución'),
--        (date '2027-12-08', 'Inmaculada Concepción'), (date '2027-12-25', 'Navidad'));

insert into public.school_holidays (start_date, end_date, name, type)
select v.d, v.d, v.name, 'Holiday'
from (values
  (date '2027-01-01', 'Año Nuevo'), (date '2027-01-06', 'Día de Reyes'), (date '2027-03-26', 'Viernes Santo'),
  (date '2027-03-29', 'Lunes de Pascua'), (date '2027-05-01', 'Día del Trabajo'), (date '2027-05-17', 'Segunda Pascua'),
  (date '2027-06-24', 'Sant Joan'), (date '2027-09-11', 'Diada de Catalunya'), (date '2027-09-24', 'La Mercè'),
  (date '2027-10-12', 'Día de la Hispanidad'), (date '2027-11-01', 'Todos los Santos'), (date '2027-12-06', 'Día de la Constitución'),
  (date '2027-12-08', 'Inmaculada Concepción'), (date '2027-12-25', 'Navidad')
) as v(d, name)
where not exists (select 1 from public.school_holidays h where h.start_date = v.d and h.end_date = v.d and h.name = v.name);
