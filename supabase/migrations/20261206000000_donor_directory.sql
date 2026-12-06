-- The donor directory computed in the database: totals, retention status counts and room list
-- over every donor of the period, and the ledger rows of only the top donors (by diamonds) that
-- match the search and status. A large space (100,000+ ledger rows) no longer ships its whole
-- ledger to the server, which timed out and left the donor rankings empty.
-- Status rule, the same as server/analytics/donors.ts: usual gap = median days between the LIVEs
-- where they gave (7 when one LIVE); lost after max(30, 3 × usual) days without a gift, to win
-- back after max(7, 1.5 × usual), new when the first gift is less than 14 days old.
create or replace function public.donor_directory(
  p_tenant text,
  p_since timestamptz default null,
  p_account text default null,
  p_accounts text[] default null,
  p_search text default null,
  p_status text default null,
  p_limit int default 100
)
returns json
language sql
stable
set search_path = public
as $$
  with base as (
    select d.viewer_id, d.username, d.display_name, d.avatar_url, s.account, d.session_id, d.gift_name, d.gifts, d.diamonds, d.first_at, d.last_at
    from public.donor_gifts d
    join public.live_sessions s on s.id = d.session_id
    where s.tenant = p_tenant
      and s.source <> 'demo'
      and (p_since is null or d.last_at >= p_since)
      and (p_account is null or s.account = p_account)
      and (p_accounts is null or s.account = any (p_accounts))
  ),
  sess as (
    select viewer_id, session_id, min(first_at) as at from base group by viewer_id, session_id
  ),
  gaps as (
    select viewer_id, extract(epoch from at - lag(at) over (partition by viewer_id order by at)) / 86400.0 as g from sess
  ),
  med as (
    select viewer_id, array_agg(g order by g) filter (where g is not null) as arr from gaps group by viewer_id
  ),
  v as (
    select viewer_id,
      sum(diamonds) as diamonds, sum(gifts) as gifts, min(first_at) as first_at, max(last_at) as last_at,
      (array_agg(username order by last_at desc))[1] as username,
      (array_agg(display_name order by last_at desc))[1] as display_name,
      (array_agg(avatar_url order by last_at desc))[1] as avatar_url
    from base group by viewer_id
  ),
  st as (
    select v.*,
      case
        when floor(extract(epoch from now() - v.last_at) / 86400) > greatest(30, 3 * coalesce(round((m.arr[floor(cardinality(m.arr) / 2)::int + 1])::numeric, 1), 7)) then 'lost'
        when floor(extract(epoch from now() - v.last_at) / 86400) > greatest(7, 1.5 * coalesce(round((m.arr[floor(cardinality(m.arr) / 2)::int + 1])::numeric, 1), 7)) then 'cooling'
        when now() - v.first_at <= interval '14 days' then 'new'
        else 'active'
      end as status
    from v left join med m using (viewer_id)
  ),
  matched as (
    select viewer_id, diamonds, gifts from st
    where (p_status is null or status = p_status)
      and (p_search is null or strpos(lower(coalesce(username, viewer_id)), lower(p_search)) > 0 or strpos(lower(coalesce(display_name, '')), lower(p_search)) > 0)
  ),
  top as (
    select viewer_id from matched order by diamonds desc, gifts desc, viewer_id limit greatest(1, least(p_limit, 5000))
  )
  select json_build_object(
    'donors', (select count(*) from st),
    'diamonds', (select coalesce(sum(diamonds), 0) from base),
    'gifts', (select coalesce(sum(gifts), 0) from base),
    'lives', (select count(distinct session_id) from base),
    'status', (select json_build_object(
      'new', count(*) filter (where status = 'new'), 'active', count(*) filter (where status = 'active'),
      'cooling', count(*) filter (where status = 'cooling'), 'lost', count(*) filter (where status = 'lost')) from st),
    'accounts', (select coalesce(json_agg(a order by a), '[]'::json) from (select distinct account as a from base where account is not null) x),
    'matched', (select count(*) from matched),
    -- The top donors' names (latest seen), then their ledger rows without them.
    'viewers', (select coalesce(json_agg(json_build_array(st.viewer_id, st.username, st.display_name, st.avatar_url)), '[]'::json)
      from st join top t using (viewer_id)),
    'rows', (select coalesce(json_agg(json_build_array(
        b.viewer_id, b.account, b.session_id, b.gift_name, b.gifts, b.diamonds,
        (extract(epoch from b.first_at) * 1000)::bigint, (extract(epoch from b.last_at) * 1000)::bigint)), '[]'::json)
      from base b join top t using (viewer_id))
  )
$$;

revoke all on function public.donor_directory(text, timestamptz, text, text[], text, text, int) from public, anon, authenticated;
grant execute on function public.donor_directory(text, timestamptz, text, text[], text, text, int) to service_role;
