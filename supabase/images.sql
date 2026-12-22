begin;
insert into storage.buckets(id, name, public)
values ('nuonuo-images', 'nuonuo-images', false)
on conflict (id) do nothing;
do $$ begin
  if not exists (select 1 from storage.buckets where id='nuonuo-images' and public=false) then
    raise exception 'A private nuonuo-images bucket is required';
  end if;
end $$;
drop policy if exists nuonuo_image_read on storage.objects;
drop policy if exists nuonuo_image_insert on storage.objects;
create policy nuonuo_image_read on storage.objects for select to authenticated
using (bucket_id='nuonuo-images' and split_part(name,'/',1)=(select auth.uid())::text);
create policy nuonuo_image_insert on storage.objects for insert to authenticated
with check (bucket_id='nuonuo-images' and split_part(name,'/',1)=(select auth.uid())::text);
commit;
