-- One donor's ledger rows (every LIVE and gift type), for the donor sheet and its PDF.
create or replace function public.donor_ledger(p_tenant text, p_viewer text, p_since timestamptz default null, p_accounts text[] default null)
returns json
language sql
stable
set search_path = public
as $$
  select coalesce(json_agg(json_build_array(
    d.viewer_id, d.username, d.display_name, d.avatar_url, s.account, d.session_id, d.gift_name, d.gifts, d.diamonds,
    (extract(epoch from d.first_at) * 1000)::bigint, (extract(epoch from d.last_at) * 1000)::bigint)), '[]'::json)
  from public.donor_gifts d
  join public.live_sessions s on s.id = d.session_id
  where d.viewer_id = p_viewer
    and s.tenant = p_tenant
    and s.source <> 'demo'
    and (p_since is null or d.last_at >= p_since)
    and (p_accounts is null or s.account = any (p_accounts))
$$;

create index if not exists donor_gifts_viewer on public.donor_gifts (viewer_id);

revoke all on function public.donor_ledger(text, text, timestamptz, text[]) from public, anon, authenticated;
grant execute on function public.donor_ledger(text, text, timestamptz, text[]) to service_role;
