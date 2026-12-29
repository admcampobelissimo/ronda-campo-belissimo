-- ============================================================
-- PORTARIA — livro de ocorrências por turno
-- Rodar UMA vez no SQL Editor do Supabase (Dashboard > SQL Editor >
-- New query). Não altera nem apaga nada das rondas existentes.
-- ============================================================
begin;

-- O que a equipe preenche no app: o checklist de ronda (todas as atuais)
-- ou o livro de ocorrências por turno (portaria).
alter table public.teams
  add column report_type text not null default 'ronda'
  check (report_type in ('ronda', 'ocorrencias'));

-- Um relatório por turno de cada porteiro. Turno encerrado sem nenhuma
-- linha em shift_occurrences = turno "sem ocorrências".
create table public.shift_reports (
  id uuid primary key,
  team_id uuid not null references public.teams(id),
  employee_id uuid not null references public.profiles(id),
  shift text not null check (shift in ('diurno', 'noturno')),
  started_at timestamptz not null,
  finished_at timestamptz,
  created_at timestamptz not null default now()
);

create table public.shift_occurrences (
  id uuid primary key,
  report_id uuid not null references public.shift_reports(id) on delete cascade,
  occurred_at timestamptz not null,
  location text not null,
  category text not null,
  severity text not null check (severity in ('baixa', 'media', 'alta')),
  description text not null,
  people jsonb not null default '[]',        -- [{ name, kind, unit }]
  action_taken text,
  notified text,
  status text not null default 'pendente' check (status in ('pendente', 'resolvido')),
  photo_paths text[] not null default '{}',  -- caminhos no bucket ronda-photos
  created_at timestamptz not null default now()
);

create index idx_shift_reports_team on public.shift_reports(team_id, started_at desc);
create index idx_shift_reports_employee on public.shift_reports(employee_id);
create index idx_shift_occurrences_report on public.shift_occurrences(report_id);

alter table public.shift_reports enable row level security;
alter table public.shift_occurrences enable row level security;
grant select, insert, update, delete on public.shift_reports, public.shift_occurrences to authenticated, service_role;

create policy "admins full access to shift_reports" on public.shift_reports for all
  using (public.is_admin()) with check (public.is_admin());
create policy "operacional read own team shift_reports" on public.shift_reports for select
  using (team_id = public.current_team_id());
create policy "operacional insert own shift_reports" on public.shift_reports for insert
  with check (employee_id = auth.uid() and team_id = public.current_team_id());
-- Depois de encerrado, o relatório do turno não pode mais ser alterado
-- pelo porteiro (só pelo administrador).
create policy "operacional update own open shift_reports" on public.shift_reports for update
  using (employee_id = auth.uid() and finished_at is null)
  with check (employee_id = auth.uid() and team_id = public.current_team_id());

create policy "admins full access to shift_occurrences" on public.shift_occurrences for all
  using (public.is_admin()) with check (public.is_admin());
create policy "operacional read own team shift_occurrences" on public.shift_occurrences for select
  using (exists (
    select 1 from public.shift_reports r
    where r.id = report_id and r.team_id = public.current_team_id()
  ));
create policy "operacional insert own shift_occurrences" on public.shift_occurrences for insert
  with check (exists (
    select 1 from public.shift_reports r
    where r.id = report_id and r.employee_id = auth.uid() and r.finished_at is null
  ));
create policy "operacional update own shift_occurrences" on public.shift_occurrences for update
  using (exists (
    select 1 from public.shift_reports r
    where r.id = report_id and r.employee_id = auth.uid() and r.finished_at is null
  ))
  with check (exists (
    select 1 from public.shift_reports r
    where r.id = report_id and r.employee_id = auth.uid() and r.finished_at is null
  ));
create policy "operacional delete own shift_occurrences" on public.shift_occurrences for delete
  using (exists (
    select 1 from public.shift_reports r
    where r.id = report_id and r.employee_id = auth.uid() and r.finished_at is null
  ));

-- As fotos usam o bucket ronda-photos, com o nome occ-{id}.jpg, e por isso
-- já estão cobertas pelas regras de Storage existentes.

commit;
