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
