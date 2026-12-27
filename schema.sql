-- 회의기록 사이트의 저장소. 로그인한 사람은 자기 기록만 읽고 쓸 수 있다.

create table public.meetings (
  id uuid primary key,
  user_id uuid not null default auth.uid() references auth.users on delete cascade,
  title text not null,
  kind text not null check (kind in ('MEETING', 'LECTURE', 'CONVERSATION')),
  started_at timestamptz not null,
  duration_ms bigint not null,
  audio_path text not null,
  status text not null default 'RECORDED' check (status in ('RECORDED', 'TRANSCRIBING', 'COMPLETED', 'FAILED')),
  remote_file_id text,
  remote_transcription_id text,
  error_message text,
  segments jsonb not null default '[]',
  speaker_names jsonb not null default '{}',
  summary text,
  summary_error text
);

create index on public.meetings (user_id, started_at desc);

alter table public.meetings enable row level security;
revoke all on table public.meetings from anon, authenticated;
grant select, insert, update, delete on table public.meetings to authenticated;

create policy "own meetings: read" on public.meetings for select to authenticated
  using ((select auth.uid()) = user_id);
create policy "own meetings: add" on public.meetings for insert to authenticated
  with check ((select auth.uid()) = user_id);
create policy "own meetings: change" on public.meetings for update to authenticated
  using ((select auth.uid()) = user_id) with check ((select auth.uid()) = user_id);
create policy "own meetings: remove" on public.meetings for delete to authenticated
  using ((select auth.uid()) = user_id);

-- 음성 파일. 경로는 "<내 id>/<회의 id>.<확장자>"
insert into storage.buckets (id, name, public, file_size_limit) values ('recordings', 'recordings', false, 52428800);

create policy "own recordings: read" on storage.objects for select to authenticated
  using (bucket_id = 'recordings' and (storage.foldername(name))[1] = (select auth.uid())::text);
create policy "own recordings: add" on storage.objects for insert to authenticated
  with check (bucket_id = 'recordings' and (storage.foldername(name))[1] = (select auth.uid())::text);
create policy "own recordings: remove" on storage.objects for delete to authenticated
  using (bucket_id = 'recordings' and (storage.foldername(name))[1] = (select auth.uid())::text);

-- ---------- 아래는 2026-12-25에 더한 것: 폰·맥 앱과 연동 ----------

-- 앱(iPhone, 맥, 안드로이드)과 웹의 기록을 같게 맞추려고 schema.sql에 더하는 것. 한 번만 실행한다.

-- 앱은 처음에 글만 올린다. 음성은 사용자가 켰을 때만 올라간다.
alter table public.meetings alter column audio_path drop not null;

-- 제목·글·정리를 마지막으로 고친 시각. 기기끼리 다르면 더 늦은 쪽이 남는다.
alter table public.meetings
  add column updated_at timestamptz not null default date_trunc('milliseconds', now());

-- 지운 기록의 번호. 다른 기기에서도 지우고, 다시 올라오지 않게 막는다. 내용은 남기지 않는다.
create table public.deleted_meetings (
  id uuid not null,
  user_id uuid not null references auth.users on delete cascade,
  deleted_at timestamptz not null default now(),
  primary key (user_id, id)
);
alter table public.deleted_meetings enable row level security;
revoke all on table public.deleted_meetings from anon, authenticated;
grant select on table public.deleted_meetings to authenticated;
create policy "own deletions: read" on public.deleted_meetings for select to authenticated
  using ((select auth.uid()) = user_id);

create function public.meeting_before_write() returns trigger
language plpgsql set search_path = '' as $$
begin
  if tg_op = 'INSERT' then
    -- 이미 지운 기록이면 조용히 넣지 않는다.
    if exists (select from public.deleted_meetings where id = new.id) then return null; end if;
    return new;
  end if;
  -- 웹은 고친 시각을 보내지 않으므로 여기서 적는다. 앱이 보낸 시각은 그대로 둔다.
  if new.updated_at = old.updated_at
    and (new.title, new.kind, new.segments, new.speaker_names, new.summary)
      is distinct from (old.title, old.kind, old.segments, old.speaker_names, old.summary) then
    new.updated_at := greatest(date_trunc('milliseconds', now()), old.updated_at + interval '1 millisecond');
  end if;
  return new;
end $$;
create trigger meeting_before_write before insert or update on public.meetings
  for each row execute function public.meeting_before_write();

create function public.meeting_after_delete() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  -- 계정을 통째로 지울 때는 남기지 않는다.
  insert into public.deleted_meetings (id, user_id)
    select old.id, old.user_id where exists (select from auth.users where id = old.user_id)
    on conflict do nothing;
  return null;
end $$;
create trigger meeting_after_delete after delete on public.meetings
  for each row execute function public.meeting_after_delete();

revoke execute on function public.meeting_before_write(), public.meeting_after_delete() from public, anon, authenticated;

-- "내 다른 기기에서도 API 키 쓰기"를 켠 사람의 키. 줄이 있으면 켜진 것이고, 끄면 줄을 지운다.
-- null은 아직 넣지 않은 키, 빈 글은 지운 키다. 한 번만 실행한다.
create table public.api_keys (
  user_id uuid primary key default auth.uid() references auth.users on delete cascade,
  soniox text check (length(soniox) <= 500),
  claude text check (length(claude) <= 500)
);
alter table public.api_keys enable row level security;
revoke all on table public.api_keys from anon, authenticated;
grant select, insert, update, delete on table public.api_keys to authenticated;
create policy "own keys" on public.api_keys for all to authenticated
  using ((select auth.uid()) = user_id) with check ((select auth.uid()) = user_id);

-- 한 사람당 저장 한도: 기록 1,000개, 음성 합계 300MB. unlimited_users에 넣은 사람은 한도가 없다. 한 번만 실행한다.
create schema private;
grant usage on schema private to authenticated;

create table private.unlimited_users (user_id uuid primary key references auth.users on delete cascade);
alter table private.unlimited_users enable row level security;

create function private.limit_meetings() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if (select count(*) from public.meetings where user_id = new.user_id) >= 1000
    and not exists (select from private.unlimited_users where user_id = new.user_id) then
    raise exception '기록은 한 사람당 1,000개까지 저장할 수 있어요. 오래된 기록을 지워 주세요.';
  end if;
  return new;
end $$;
create trigger meeting_limit before insert on public.meetings
  for each row execute function private.limit_meetings();

-- 올리기 전에는 새 파일의 크기를 알 수 없어, 이미 올린 양이 300MB보다 적으면 한 개를 더 받는다.
create function private.has_audio_room() returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (select from private.unlimited_users where user_id = (select auth.uid()))
    or (select coalesce(sum((metadata->>'size')::bigint), 0) < 300 * 1024 * 1024 from storage.objects
      where bucket_id = 'recordings' and (storage.foldername(name))[1] = (select auth.uid())::text);
$$;

revoke execute on function private.limit_meetings(), private.has_audio_room() from public;
grant execute on function private.has_audio_room() to authenticated;

alter policy "own recordings: add" on storage.objects
  with check (bucket_id = 'recordings' and (storage.foldername(name))[1] = (select auth.uid())::text and (select private.has_audio_room()));
