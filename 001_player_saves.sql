begin;

create table if not exists public.kaiga_player_saves (
  user_id uuid primary key references auth.users(id) on delete cascade,
  state jsonb not null,
  revision bigint not null check (revision >= 1),
  updated_at timestamptz not null default now(),
  last_write_id uuid not null,
  constraint kaiga_state_size check (octet_length(state::text) <= 524288)
);

alter table public.kaiga_player_saves enable row level security;
revoke all on public.kaiga_player_saves from public, anon, authenticated;
grant select on public.kaiga_player_saves to authenticated;

drop policy if exists kaiga_select_own on public.kaiga_player_saves;
create policy kaiga_select_own on public.kaiga_player_saves
  for select to authenticated using ((select auth.uid()) = user_id);

-- Only this RPC writes. The owner is derived from the verified session.
create or replace function public.kaiga_save(
  p_expected_revision bigint, p_state jsonb, p_write_id uuid
) returns jsonb
language plpgsql security definer set search_path = ''
as $$
declare
  owner_id uuid := auth.uid();
  saved public.kaiga_player_saves%rowtype;
begin
  if owner_id is null then
    raise exception 'authentication required' using errcode = '42501';
  end if;
  if p_expected_revision is null or p_expected_revision < 0 or p_write_id is null
     or p_state is null or jsonb_typeof(p_state) is distinct from 'object'
     or p_state->'version' is distinct from '1'::jsonb
     or jsonb_typeof(p_state->'people') is distinct from 'array'
     or jsonb_typeof(p_state->'ship') is distinct from 'object'
     or jsonb_typeof(p_state->'crew') is distinct from 'object'
     or jsonb_typeof(p_state->'sea') is distinct from 'object'
     or octet_length(p_state::text) > 524288 then
    raise exception 'invalid campaign or limit exceeded' using errcode = '22023';
  end if;

  if p_expected_revision = 0 then
    insert into public.kaiga_player_saves(user_id, state, revision, last_write_id)
    values(owner_id, p_state, 1, p_write_id)
    on conflict(user_id) do nothing returning * into saved;
  else
    update public.kaiga_player_saves as s
    set state=p_state, revision=s.revision+1, updated_at=clock_timestamp(), last_write_id=p_write_id
    where s.user_id=owner_id and s.revision=p_expected_revision
      and s.last_write_id<>p_write_id
    returning * into saved;
  end if;

  if not found then
    select * into saved from public.kaiga_player_saves where user_id=owner_id;
    if not found then
      return jsonb_build_object('status','conflict','revision',0,'state',null);
    end if;
  end if;
  if saved.last_write_id=p_write_id then
    return jsonb_build_object('status','saved','revision',saved.revision);
  end if;
  return jsonb_build_object('status','conflict','revision',saved.revision,'state',saved.state);
end;
$$;

revoke all on function public.kaiga_save(bigint,jsonb,uuid) from public, anon, authenticated;
grant execute on function public.kaiga_save(bigint,jsonb,uuid) to authenticated;
commit;
