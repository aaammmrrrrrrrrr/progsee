-- ============================================================
--  فيكس إت — v1 — سكيما كاملة
--  شغّل الملف ده كله مرة واحدة في Supabase → SQL Editor → Run.
--  ملاحظة مهمة: أول جزء بيمسح الجداول القديمة، فمتشغّلهوش على
--  مشروع فيه داتا انت محتاجها. ده مقصود عشان تقدر تعيد التشغيل.
-- ============================================================

-- ---------- 0) تنظيف النسخة القديمة ----------
drop trigger if exists on_auth_user_created on auth.users;
drop function if exists public.handle_new_user() cascade;
drop function if exists public.transition_order(uuid, text) cascade;
drop function if exists public.my_role() cascade;
drop function if exists public.guard_profile_update() cascade;
drop function if exists public.touch_updated_at() cascade;
drop table if exists public.order_events cascade;
drop table if exists public.order_photos cascade;
drop table if exists public.orders cascade;
drop table if exists public.profiles cascade;

-- ---------- 1) profiles: بيانات كل مستخدم (عميل أو فني) ----------
create table public.profiles (
  id          uuid primary key references auth.users(id) on delete cascade,
  full_name   text not null check (char_length(trim(full_name)) between 1 and 80),
  phone       text check (phone is null or phone ~ '^\+?[0-9]{8,15}$'),
  role        text not null default 'customer' check (role in ('customer', 'technician')),
  specialties text[] not null default '{}'
              check (specialties <@ array['electrical','plumbing','ac','appliances','carpentry','painting','locks','other']::text[]),
  created_at  timestamptz not null default now()
);

comment on table public.profiles is 'كل مستخدم: الاسم، الموبايل، ونوعه عميل ولا فني، وتخصصات الفني.';

-- ---------- 2) orders: طلبات الصيانة ----------
create table public.orders (
  id           uuid primary key default gen_random_uuid(),
  customer_id  uuid not null references public.profiles(id) on delete cascade,
  technician_id uuid references public.profiles(id) on delete set null,
  category     text not null check (category in ('electrical','plumbing','ac','appliances','carpentry','painting','locks','other')),
  description  text not null check (char_length(trim(description)) between 10 and 2000),
  address      text not null check (char_length(trim(address)) between 5 and 300),
  preferred_at timestamptz,
  status       text not null default 'open'
               check (status in ('open','accepted','in_progress','done','cancelled')),
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now(),
  constraint orders_technician_consistency check (
    (status <> 'open' or technician_id is null)
    and (status in ('open','cancelled') or technician_id is not null)
  )
);

comment on table public.orders is 'طلب الصيانة نفسه: نوع العطل، الوصف، العنوان، والحالة.';

create index orders_open_idx on public.orders (category, created_at desc) where status = 'open';
create index orders_customer_idx on public.orders (customer_id, created_at desc);
create index orders_technician_idx on public.orders (technician_id, created_at desc);

-- ---------- 3) order_photos: صور الطلب (الملفات نفسها في Storage) ----------
create table public.order_photos (
  id         uuid primary key default gen_random_uuid(),
  order_id   uuid not null references public.orders(id) on delete cascade,
  path       text not null,
  created_at timestamptz not null default now(),
  unique (order_id, path)
);

comment on table public.order_photos is 'مسارات صور الطلب جوه bucket اسمه order-photos.';

create index order_photos_order_idx on public.order_photos (order_id);

-- ---------- 4) order_events: سجل كل تغيير في حالة الطلب ----------
create table public.order_events (
  id          bigint generated always as identity primary key,
  order_id    uuid not null references public.orders(id) on delete cascade,
  actor_id    uuid references public.profiles(id) on delete set null,
  from_status text,
  to_status   text not null,
  note        text,
  created_at  timestamptz not null default now()
);

comment on table public.order_events is 'مين عمل إيه في الطلب وامتى، بيتكتب من السيرفر بس.';

create index order_events_order_idx on public.order_events (order_id, created_at);

-- ---------- 5) دوال مساعدة ----------

-- تحديث updated_at لوحده
create function public.touch_updated_at() returns trigger
language plpgsql as $$
begin
  new.updated_at = now();
  return new;
end;
$$;

create trigger orders_touch_updated_at
before update on public.orders
for each row execute function public.touch_updated_at();

-- نوع المستخدم الحالي (بتتخطى RLS عشان تستخدم جوه الـ policies بدون recursion)
create function public.my_role() returns text
language sql stable security definer set search_path = public as $$
  select role from public.profiles where id = auth.uid();
$$;

-- إنشاء profile أوتوماتيك مع كل حساب جديد
create function public.handle_new_user() returns trigger
language plpgsql security definer set search_path = public as $$
declare
  v_name        text;
  v_role        text;
  v_phone       text;
  v_specialties text[] := '{}';
begin
  v_name := nullif(trim(coalesce(new.raw_user_meta_data->>'full_name', '')), '');
  if v_name is null then
    v_name := coalesce(split_part(new.email, '@', 1), 'مستخدم');
  end if;

  v_role := case when new.raw_user_meta_data->>'role' = 'technician' then 'technician' else 'customer' end;

  v_phone := nullif(trim(coalesce(new.raw_user_meta_data->>'phone', '')), '');
  if v_phone is not null and v_phone !~ '^\+?[0-9]{8,15}$' then
    v_phone := null;
  end if;

  if jsonb_typeof(new.raw_user_meta_data->'specialties') = 'array' then
    select coalesce(array_agg(value), '{}') into v_specialties
    from jsonb_array_elements_text(new.raw_user_meta_data->'specialties') as t(value);
    v_specialties := array(
      select s from unnest(v_specialties) as s
      where s in ('electrical','plumbing','ac','appliances','carpentry','painting','locks','other')
    );
  end if;

  insert into public.profiles (id, full_name, phone, role, specialties)
  values (new.id, v_name, v_phone, v_role, case when v_role = 'technician' then v_specialties else '{}' end);

  return new;
end;
$$;

create trigger on_auth_user_created
after insert on auth.users
for each row execute function public.handle_new_user();

-- منع تغيير النوع أو الـ id بعد التسجيل
create function public.guard_profile_update() returns trigger
language plpgsql as $$
begin
  if new.id <> old.id then
    raise exception 'CANNOT_CHANGE_ID';
  end if;
  if new.role <> old.role then
    raise exception 'CANNOT_CHANGE_ROLE';
  end if;
  if new.role = 'customer' and coalesce(array_length(new.specialties, 1), 0) > 0 then
    raise exception 'CUSTOMER_HAS_NO_SPECIALTIES';
  end if;
  return new;
end;
$$;

create trigger profiles_guard
before update on public.profiles
for each row execute function public.guard_profile_update();

-- ---------- 6) الـ RPC الوحيد اللي بيغيّر حالة الطلب ----------
-- العميل أو الفني بينادي الدالة دي، والكلاينت عمره ما بيكتب status مباشرة.
create function public.transition_order(p_order_id uuid, p_action text)
returns public.orders
language plpgsql security definer set search_path = public as $$
declare
  v_uid        uuid := auth.uid();
  v_order      public.orders;
  v_old_status text;
begin
  if v_uid is null then
    raise exception 'NOT_AUTHENTICATED';
  end if;

  select * into v_order from public.orders where id = p_order_id for update;
  if not found then
    raise exception 'ORDER_NOT_FOUND';
  end if;

  v_old_status := v_order.status;

  if p_action = 'accept' then
    if v_order.status <> 'open' then raise exception 'ORDER_NOT_OPEN'; end if;
    if v_order.customer_id = v_uid then raise exception 'CANNOT_ACCEPT_OWN_ORDER'; end if;
    if public.my_role() <> 'technician' then raise exception 'NOT_A_TECHNICIAN'; end if;
    if not exists (
      select 1 from public.profiles p where p.id = v_uid and v_order.category = any (p.specialties)
    ) then
      raise exception 'CATEGORY_MISMATCH';
    end if;
    update public.orders set status = 'accepted', technician_id = v_uid
    where id = v_order.id returning * into v_order;

  elsif p_action = 'start' then
    if v_order.technician_id is distinct from v_uid then raise exception 'NOT_YOUR_ORDER'; end if;
    if v_order.status <> 'accepted' then raise exception 'BAD_STATUS'; end if;
    update public.orders set status = 'in_progress'
    where id = v_order.id returning * into v_order;

  elsif p_action = 'finish' then
    if v_order.technician_id is distinct from v_uid then raise exception 'NOT_YOUR_ORDER'; end if;
    if v_order.status <> 'in_progress' then raise exception 'BAD_STATUS'; end if;
    update public.orders set status = 'done'
    where id = v_order.id returning * into v_order;

  elsif p_action = 'cancel' then
    if v_order.status not in ('open', 'accepted') then raise exception 'BAD_STATUS'; end if;
    if v_uid <> v_order.customer_id and v_order.technician_id is distinct from v_uid then
      raise exception 'NOT_YOUR_ORDER';
    end if;
    update public.orders set status = 'cancelled'
    where id = v_order.id returning * into v_order;

  else
    raise exception 'BAD_ACTION';
  end if;

  insert into public.order_events (order_id, actor_id, from_status, to_status)
  values (v_order.id, v_uid, v_old_status, v_order.status);

  return v_order;
end;
$$;

-- ---------- 7) تشغيل RLS على كل جدول ----------
alter table public.profiles     enable row level security;
alter table public.orders       enable row level security;
alter table public.order_photos enable row level security;
alter table public.order_events enable row level security;

-- profiles: بتشوف بياناتك، أو بيانات الفني اللي جاي لك، أو العميل اللي انت رايح له
create policy profiles_select on public.profiles
for select to authenticated
using (
  id = auth.uid()
  or exists (
    select 1 from public.orders o
    where o.technician_id = profiles.id and o.customer_id = auth.uid()
  )
  or exists (
    select 1 from public.orders o
    where o.customer_id = profiles.id and o.technician_id = auth.uid()
  )
);

create policy profiles_update_own on public.profiles
for update to authenticated
using (id = auth.uid())
with check (id = auth.uid());

-- orders: العميل بيعمل طلب باسمه بس وحالته open. القراءة: طلباتك أو المتاحة لو انت فني.
create policy orders_insert_customer on public.orders
for insert to authenticated
with check (
  customer_id = auth.uid()
  and status = 'open'
  and technician_id is null
  and public.my_role() = 'customer'
);

create policy orders_select on public.orders
for select to authenticated
using (
  customer_id = auth.uid()
  or technician_id = auth.uid()
  or (status = 'open' and public.my_role() = 'technician')
);

-- مفيش policy للتحديث أو الحذف: الحالة بتتغير من transition_order بس.

-- order_photos: بتشوفها لو شايف الطلب، وبتضيفها لو انت صاحب الطلب ولسه open
create policy order_photos_select on public.order_photos
for select to authenticated
using (exists (select 1 from public.orders o where o.id = order_photos.order_id));

create policy order_photos_insert on public.order_photos
for insert to authenticated
with check (
  exists (
    select 1 from public.orders o
    where o.id = order_photos.order_id and o.customer_id = auth.uid() and o.status = 'open'
  )
);

-- order_events: قراءة بس، والكتابة من الـ RPC
create policy order_events_select on public.order_events
for select to authenticated
using (exists (select 1 from public.orders o where o.id = order_events.order_id));

-- ---------- 8) Storage: bucket خاص للصور ----------
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('order-photos', 'order-photos', false, 5242880,
        array['image/jpeg','image/png','image/webp','image/heic','image/heif'])
on conflict (id) do update
  set public = false,
      file_size_limit = 5242880,
      allowed_mime_types = array['image/jpeg','image/png','image/webp','image/heic','image/heif'];

drop policy if exists order_photos_storage_insert on storage.objects;
create policy order_photos_storage_insert on storage.objects
for insert to authenticated
with check (
  bucket_id = 'order-photos'
  and exists (
    select 1 from public.orders o
    where o.id::text = (storage.foldername(name))[1]
      and o.customer_id = auth.uid()
      and o.status = 'open'
  )
);

drop policy if exists order_photos_storage_select on storage.objects;
create policy order_photos_storage_select on storage.objects
for select to authenticated
using (
  bucket_id = 'order-photos'
  and exists (
    select 1 from public.orders o
    where o.id::text = (storage.foldername(name))[1]
      and (
        o.customer_id = auth.uid()
        or o.technician_id = auth.uid()
        or (o.status = 'open' and public.my_role() = 'technician')
      )
  )
);

-- ---------- 9) الصلاحيات ----------
revoke all on public.profiles, public.orders, public.order_photos, public.order_events from anon;

grant usage on schema public to anon, authenticated;
grant select, insert, update on public.profiles to authenticated;
grant select, insert on public.orders to authenticated;
grant select, insert on public.order_photos to authenticated;
grant select on public.order_events to authenticated;

revoke execute on function public.handle_new_user() from anon, authenticated, public;
revoke execute on function public.guard_profile_update() from anon, authenticated, public;
revoke execute on function public.touch_updated_at() from anon, authenticated, public;
revoke execute on function public.transition_order(uuid, text) from anon, public;
grant execute on function public.transition_order(uuid, text) to authenticated;
revoke execute on function public.my_role() from anon, public;
grant execute on function public.my_role() to authenticated;

-- ============================================================
--  خلاص. الجداول والدوال والـ bucket جاهزين.
-- ============================================================
