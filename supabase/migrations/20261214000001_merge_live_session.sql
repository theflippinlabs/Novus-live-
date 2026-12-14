-- Two history entries of the same LIVE (cut by a server restart) made into one: everything the
-- second part recorded moves to the first part, which keeps its id; the second entry is removed.
-- The merged statistics (stream_summaries) are written by the server, which merges them.
create or replace function public.merge_live_session(p_into text, p_from text) returns void
language plpgsql
set search_path = public
as $$
begin
  if p_into = p_from or not exists (select 1 from live_sessions where id = p_from) then
    return;
  end if;
  update live_events set session_id = p_into where session_id = p_from;
  update live_comments set session_id = p_into where session_id = p_from;
  update moderation_alerts set session_id = p_into where session_id = p_from;
  update moderation_actions set session_id = p_into where session_id = p_from;
  update ai_analyses set session_id = p_into where session_id = p_from;

  insert into viewer_session_stats as v (session_id, viewer_id, messages, warnings, alerts, max_risk, categories, flag, updated_at)
  select p_into, viewer_id, messages, warnings, alerts, max_risk, categories, flag, updated_at from viewer_session_stats where session_id = p_from
  on conflict (session_id, viewer_id) do update set
    messages = v.messages + excluded.messages,
    warnings = v.warnings + excluded.warnings,
    alerts = v.alerts + excluded.alerts,
    max_risk = greatest(v.max_risk, excluded.max_risk),
    categories = coalesce(v.categories, '{}'::jsonb) || coalesce(excluded.categories, '{}'::jsonb),
    flag = coalesce(excluded.flag, v.flag),
    updated_at = greatest(v.updated_at, excluded.updated_at);
  delete from viewer_session_stats where session_id = p_from;

  insert into donor_gifts as d (session_id, viewer_id, gift_name, username, display_name, avatar_url, gifts, diamonds, first_at, last_at)
  select p_into, viewer_id, gift_name, username, display_name, avatar_url, gifts, diamonds, first_at, last_at from donor_gifts where session_id = p_from
  on conflict (session_id, viewer_id, gift_name) do update set
    username = coalesce(excluded.username, d.username),
    display_name = coalesce(excluded.display_name, d.display_name),
    avatar_url = coalesce(excluded.avatar_url, d.avatar_url),
    gifts = d.gifts + excluded.gifts,
    diamonds = d.diamonds + excluded.diamonds,
    first_at = least(d.first_at, excluded.first_at),
    last_at = greatest(d.last_at, excluded.last_at);
  delete from donor_gifts where session_id = p_from;

  -- A video of the second part is kept when the first part has none.
  if not exists (select 1 from live_videos where session_id = p_into) then
    update live_videos set session_id = p_into where session_id = p_from;
    update live_video_subtitles set session_id = p_into where session_id = p_from;
  end if;

  update live_sessions s set
    ended_at = case when f.ended_at is null or s.ended_at is null then null else greatest(s.ended_at, f.ended_at) end,
    status = case when f.status = 'live' then 'live' else s.status end,
    room_id = coalesce(s.room_id, f.room_id)
  from live_sessions f where s.id = p_into and f.id = p_from;
  delete from stream_summaries where session_id = p_from;
  delete from live_sessions where id = p_from;
end;
$$;

revoke all on function public.merge_live_session(text, text) from public, anon, authenticated;
grant execute on function public.merge_live_session(text, text) to service_role;
