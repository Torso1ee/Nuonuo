begin;
create table if not exists public.nuonuo_library (
  owner_id uuid primary key default auth.uid() references auth.users(id) on delete cascade,
  library text not null,
  revision integer not null default 1,
  snapshot jsonb not null,
  events jsonb not null default '[]'::jsonb check (jsonb_typeof(events) = 'array')
);
alter table public.nuonuo_library enable row level security;
revoke all on public.nuonuo_library from public, anon, authenticated;
grant select, insert, update on public.nuonuo_library to authenticated;
drop policy if exists nuonuo_owner on public.nuonuo_library;
create policy nuonuo_owner on public.nuonuo_library for all to authenticated
  using (owner_id = (select auth.uid())) with check (owner_id = (select auth.uid()));

-- Keep mobile writes small. A stale device must refresh before rating.
create or replace function public.nuonuo_rate(expected integer, event_data jsonb)
returns integer language sql security invoker set search_path = '' as $$
  update public.nuonuo_library
  set events = events || jsonb_build_array(event_data), revision = revision + 1
  where owner_id = auth.uid() and revision = expected
  returning revision;
$$;
revoke execute on function public.nuonuo_rate(integer,jsonb) from public, anon;
grant execute on function public.nuonuo_rate(integer,jsonb) to authenticated;
commit;
