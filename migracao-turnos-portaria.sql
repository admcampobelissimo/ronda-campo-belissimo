-- ============================================================
-- PORTARIA — nomes de quem está no turno e turno 13:00 às 21:24
-- Rodar no SQL Editor do Supabase ANTES de publicar a versão do app que
-- pede esses dados. Não altera os turnos já registrados.
-- ============================================================
begin;
alter table public.shift_reports add column if not exists shift_team text[];
alter table public.shift_reports drop constraint if exists shift_reports_shift_check;
alter table public.shift_reports add constraint shift_reports_shift_check
  check (shift in ('diurno', 'noturno', 'intermediario'));
commit;
