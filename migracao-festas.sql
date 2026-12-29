-- Checklist dos espaços de festa (entrega e devolução ao morador).
-- Rodar uma única vez no SQL Editor do Supabase, antes de publicar o app.
begin;

-- Qualquer funcionário ativo, de qualquer equipe.
create or replace function public.is_staff()
returns boolean
language sql security definer stable set search_path = public
as $$
  select exists (select 1 from public.profiles where id = auth.uid() and active = true);
$$;

create table public.checklist_spaces (
  id uuid primary key default gen_random_uuid(),
  name text not null unique,
  terms text not null default '',  -- termo que o morador lê antes de assinar
  created_at timestamptz not null default now()
);

create table public.checklist_items (
  id uuid primary key default gen_random_uuid(),
  space_id uuid not null references public.checklist_spaces(id) on delete cascade,
  name text not null,
  quantity int not null default 1 check (quantity > 0),
  unit_value numeric(10,2) not null default 0 check (unit_value >= 0),
  -- "assets/..." = arquivo do próprio site; o resto = caminho no bucket checklist-photos
  photo_path text,
  is_utensil boolean not null default false,  -- só entra se o morador for usar os utensílios
  sort_order int not null default 0
);
create index idx_checklist_items_space on public.checklist_items(space_id, sort_order);

-- Uma festa. items e terms são cópias do dia da entrega: mudar a lista
-- depois não altera o que o morador assinou.
create table public.parties (
  id uuid primary key,
  space_id uuid references public.checklist_spaces(id) on delete set null,
  space_name text not null,
  terms text not null default '',
  items jsonb not null,  -- [{ id, name, quantity, unit_value, photo_path }]
  uses_utensils boolean not null,
  resident_name text not null,
  unit text not null,
  event_date date not null,
  start_time text not null,
  end_time text,
  created_by uuid not null default auth.uid() references public.profiles(id),
  created_at timestamptz not null default now(),
  closed_at timestamptz  -- preenchido pelo banco quando a devolução chega
);
create index idx_parties_created on public.parties(created_at desc);

-- Entrega e devolução: gravadas de uma vez, já finalizadas, e nunca
-- alteradas pelo funcionário.
create table public.party_inspections (
  id uuid primary key,
  party_id uuid not null references public.parties(id) on delete cascade,
  phase text not null check (phase in ('entrada', 'saida')),
  employee_id uuid not null references public.profiles(id),
  employee_name text not null,
  results jsonb not null,  -- { item_id: { status, kind, affected, note, photo_paths } }
  notes text not null default '',
  signature text,          -- imagem PNG (data URL)
  absent_reason text,      -- devolução sem o morador presente
  finished_at timestamptz not null,
  created_at timestamptz not null default now(),
  unique (party_id, phase),
  check (signature is not null or (phase = 'saida' and absent_reason is not null))
);

-- Quem assina pelo condomínio é sempre quem está logado, e só há devolução
-- de festa já entregue.
create or replace function public.prepare_party_inspection()
returns trigger
language plpgsql security definer set search_path = public
as $$
begin
  if auth.uid() is not null then
    new.employee_id := auth.uid();
    select full_name into new.employee_name from public.profiles where id = auth.uid();
  end if;
  if new.phase = 'saida' and not exists (
    select 1 from public.party_inspections where party_id = new.party_id and phase = 'entrada'
  ) then
    raise exception 'Esta festa não tem entrega registrada.' using errcode = '23503';
  end if;
  return new;
end;
$$;
create trigger trg_prepare_party_inspection
before insert on public.party_inspections
for each row execute function public.prepare_party_inspection();

create or replace function public.close_party()
returns trigger
language plpgsql security definer set search_path = public
as $$
begin
  update public.parties set closed_at = new.finished_at where id = new.party_id;
  return null;
end;
$$;
create trigger trg_close_party
after insert on public.party_inspections
for each row when (new.phase = 'saida') execute function public.close_party();

alter table public.checklist_spaces enable row level security;
alter table public.checklist_items enable row level security;
alter table public.parties enable row level security;
alter table public.party_inspections enable row level security;
grant select, insert, update, delete on
  public.checklist_spaces, public.checklist_items, public.parties, public.party_inspections
  to authenticated, service_role;

create policy "admins full access to checklist_spaces" on public.checklist_spaces for all
  using (public.is_admin()) with check (public.is_admin());
create policy "staff read checklist_spaces" on public.checklist_spaces for select
  using (public.is_staff());
create policy "admins full access to checklist_items" on public.checklist_items for all
  using (public.is_admin()) with check (public.is_admin());
create policy "staff read checklist_items" on public.checklist_items for select
  using (public.is_staff());
create policy "admins full access to parties" on public.parties for all
  using (public.is_admin()) with check (public.is_admin());
create policy "staff read parties" on public.parties for select
  using (public.is_staff());
create policy "staff insert parties" on public.parties for insert
  with check (public.is_staff() and created_by = auth.uid() and closed_at is null);
create policy "admins full access to party_inspections" on public.party_inspections for all
  using (public.is_admin()) with check (public.is_admin());
create policy "staff read party_inspections" on public.party_inspections for select
  using (public.is_staff());
create policy "staff insert party_inspections" on public.party_inspections for insert
  with check (public.is_staff() and employee_id = auth.uid());

-- Fotos: itens/{id}.jpg (cadastro, só o admin envia) e
-- festas/{party_id}/{id}.jpg (problemas encontrados).
insert into storage.buckets (id, name, public)
values ('checklist-photos', 'checklist-photos', false)
on conflict (id) do nothing;
create policy "admins full access to checklist photos" on storage.objects for all
  using (bucket_id = 'checklist-photos' and public.is_admin())
  with check (bucket_id = 'checklist-photos' and public.is_admin());
create policy "staff read checklist photos" on storage.objects for select
  using (bucket_id = 'checklist-photos' and public.is_staff());
create policy "staff upload party photos" on storage.objects for insert
  with check (
    bucket_id = 'checklist-photos' and public.is_staff()
    and (storage.foldername(name))[1] = 'festas'
  );

-- Bistrô: lista do "Checklist do Espaços" em PDF.
with s as (
  insert into public.checklist_spaces (name, terms) values ('Bistrô',
'O condômino que optar pela utilização dos utensílios declara-se responsável pela correta higienização de todos os itens utilizados, devolvendo-os em perfeitas condições de limpeza. Caso os utensílios não sejam devolvidos devidamente higienizados, será cobrada uma taxa adicional no valor de R$ 150,00.

Da mesma forma, caso seja necessária a higienização dos estofados em decorrência de manchas ou sujeiras ocasionadas durante o período da reserva, serão cobrados os custos correspondentes à limpeza especializada, no valor de R$ 600,00 por unidade do sofá e de R$ 40,00 por unidade para cadeiras e banquetas.')
  returning id
)
insert into public.checklist_items (space_id, sort_order, quantity, name, unit_value, is_utensil, photo_path)
select s.id, v.n, v.q, v.name, v.val, v.n > 36, 'assets/checklist/bistro-' || lpad(v.n::text, 2, '0') || '.jpg'
from s, (values
  (1, 2, 'Mesas bistrô preta', 1051.90),
  (2, 6, 'Mesas de jantar', 5700.00),
  (3, 24, 'Cadeiras de jantar', 2843.00),
  (4, 13, 'Banquetas altas para bistrô', 6340.00),
  (5, 5, 'Banquetas altas sem encosto', 4520.00),
  (6, 8, 'Cadeiras da bancada', 2696.86),
  (7, 1, 'Coifa', 10554.00),
  (8, 2, 'Cervejeiras', 5630.60),
  (9, 1, 'Forno elétrico', 7580.00),
  (10, 1, 'Pá de pizza', 284.29),
  (11, 1, 'Kit churrasco (garfo e faca)', 100.00),
  (12, 1, 'Abridor de vinho', 108.00),
  (13, 2, 'Sofás de 3 lugares', 25320.00),
  (14, 2, 'Mesas de centro', 5290.00),
  (15, 1, 'Forno para pizza', 2843.00),
  (16, 1, 'Cooktop', 6340.00),
  (17, 1, 'Micro-ondas', 6890.00),
  (18, 1, 'Churrasqueira com 4 espetos', 6179.00),
  (19, 1, 'Controle do ar-condicionado', 50.00),
  (20, 1, 'Suporte de copos descartáveis', 65.00),
  (21, 1, 'Máquina de gelo', 700.00),
  (22, 1, 'Purificador de água', 600.00),
  (23, 1, 'Geladeira com freezer', 6315.00),
  (24, 2, 'Lixeiras grandes', 1000.00),
  (25, 4, 'Espelhos grandes', 800.00),
  (26, 5, 'Lixeiras inox', 160.00),
  (27, 1, 'Interfone fixado na parede', 70.00),
  (28, 3, 'Dispensers de sabonete líquido', 50.00),
  (29, 3, 'Dispensers de papel toalha', 150.00),
  (30, 2, 'Dispensers de papel higiênico', 50.00),
  (31, 6, 'Almofadas off-white', 300.00),
  (32, 6, 'Almofadas caramelo', 300.00),
  (33, 1, 'Escultura', 7000.00),
  (34, 1, 'Quadro', 2359.99),
  (35, 1, 'Mesa de uso geral', 2696.86),
  (36, 2, 'Aparelhos de ar-condicionado', 9000.00),
  (37, 30, 'Taças de vinho (cristal)', 50.00),
  (38, 30, 'Taças de cerveja (vidro)', 50.00),
  (39, 30, 'Taças de champanhe (cristal)', 97.00),
  (40, 30, 'Copos', 20.00),
  (41, 30, 'Pratos grandes', 45.00),
  (42, 30, 'Pratos de sobremesa', 35.50),
  (43, 1, 'Pegador de massas', 20.00),
  (44, 1, 'Saca-rolha', 30.00),
  (45, 1, 'Garfo de churrasco', 50.00),
  (46, 1, 'Travessa grande', 245.20),
  (47, 1, 'Travessa média', 81.20),
  (48, 1, 'Tábua de carne (retangular)', 95.90),
  (49, 1, 'Kit churrasco (cabo vermelho)', 50.00),
  (50, 1, 'Abridor de garrafas', 30.00),
  (51, 30, 'Facas', 10.90),
  (52, 30, 'Garfos', 8.90),
  (53, 30, 'Colheres', 7.80),
  (54, 30, 'Colheres de sobremesa', 6.40),
  (55, 1, 'Kit de panelas', 800.00),
  (56, 1, 'Kit de facas', 40.00),
  (57, 1, 'Tábua de carne (com alça)', 75.00),
  (58, 1, 'Conjunto de conchas', 80.00),
  (59, 1, 'Ralador de inox', 20.00),
  (60, 2, 'Frigideiras wok', 100.00),
  (61, 1, 'Ralador de queijos', 30.00),
  (62, 1, 'Pegador universal', 20.00),
  (63, 3, 'Jarras de vidro', 60.00)
) as v(n, q, name, val);

commit;

select count(*) as itens_cadastrados from public.checklist_items;
