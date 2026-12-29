-- ============================================================
-- EQUIPES — novo tipo "Ronda e Portaria" (a equipe faz os dois)
-- Rodar no SQL Editor do Supabase, depois de migracao-portaria.sql.
-- Não altera nenhuma equipe existente.
-- ============================================================
begin;
alter table public.teams drop constraint if exists teams_report_type_check;
alter table public.teams add constraint teams_report_type_check
  check (report_type in ('ronda', 'ocorrencias', 'ambos'));
commit;
