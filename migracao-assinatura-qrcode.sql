-- Checklist do espaço: assinatura do funcionário e cópia em PDF para o
-- morador (QR code). Rodar no SQL Editor do Supabase, depois de
-- migracao-festas.sql. Pode ser rodado mais de uma vez.
begin;

alter table public.party_inspections add column if not exists employee_signature text;

-- Bucket público: quem tem o link abre o PDF sem login. O nome do arquivo é
-- o id aleatório da vistoria, e só funcionários conseguem listar.
insert into storage.buckets (id, name, public)
values ('checklist-pdf', 'checklist-pdf', true)
on conflict (id) do nothing;

drop policy if exists "admins full access to checklist pdf" on storage.objects;
create policy "admins full access to checklist pdf" on storage.objects for all
  using (bucket_id = 'checklist-pdf' and public.is_admin())
  with check (bucket_id = 'checklist-pdf' and public.is_admin());
drop policy if exists "staff read checklist pdf" on storage.objects;
create policy "staff read checklist pdf" on storage.objects for select
  using (bucket_id = 'checklist-pdf' and public.is_staff());
-- Só o PDF da vistoria que a própria pessoa registrou, e sem poder trocar depois.
drop policy if exists "staff upload own checklist pdf" on storage.objects;
create policy "staff upload own checklist pdf" on storage.objects for insert
  with check (
    bucket_id = 'checklist-pdf'
    and exists (
      select 1 from public.party_inspections i
      where i.id::text || '.pdf' = objects.name and i.employee_id = auth.uid()
    )
  );

commit;
notify pgrst, 'reload schema';

select
  (select count(*) from information_schema.columns
    where table_name = 'party_inspections' and column_name = 'employee_signature') as assinatura,
  (select count(*) from storage.buckets where id = 'checklist-pdf') as qr_code;
