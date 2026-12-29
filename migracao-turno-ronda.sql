-- ============================================================
-- RONDA — pessoas do turno e horários de início e fim
-- Rodar UMA vez no SQL Editor do Supabase, ANTES de publicar a versão
-- do app que pede esses dados. Não altera as rondas já registradas.
-- ============================================================
alter table public.rondas
  add column if not exists shift_team text[],
  add column if not exists shift_started_at timestamptz,
  add column if not exists shift_ended_at timestamptz;
