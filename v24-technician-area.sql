-- ============================================================
--  فيكس إت — v24 — محافظة ومنطقة الفني
--  Supabase → SQL Editor → New query → الصق الكل → Run.
--  آمن إنه يتشغّل أكتر من مرة.
-- ============================================================

alter table public.profiles add column if not exists governorate_id int references public.governorates(id) on delete set null;
alter table public.profiles add column if not exists area_id int references public.areas(id) on delete set null;

comment on column public.profiles.governorate_id is 'محافظة الفني';
comment on column public.profiles.area_id is 'منطقة الفني';

-- الفني يعدّل بياناته
drop policy if exists profiles_update_own on public.profiles;
create policy profiles_update_own on public.profiles
for update to authenticated
using (id = auth.uid())
with check (id = auth.uid());
