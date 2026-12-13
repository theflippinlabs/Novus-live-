-- One-off repair: gifts whose stored event had been moved into another space's session (same
-- TikTok message id in two spaces following the same account, fixed in the app on 2026-12-13)
-- were missing from that session's donor ledger. Each session's ledger is raised to at least
-- what its stored gift events add up to; nothing is lowered (a lower event sum only means some
-- of its events had been moved away, and the ledger already counted them).
insert into public.donor_gifts as d (session_id, viewer_id, gift_name, username, display_name, avatar_url, gifts, diamonds, first_at, last_at)
select
  e.session_id,
  e.payload->'viewer'->>'id',
  coalesce(e.payload->>'giftName', '?'),
  max(e.payload->'viewer'->>'username'),
  max(e.payload->'viewer'->>'displayName'),
  max(e.payload->'viewer'->>'avatarUrl'),
  sum(coalesce((e.payload->>'count')::bigint, 1)),
  sum(coalesce((e.payload->>'value')::numeric, 0) * coalesce((e.payload->>'count')::numeric, 1))::bigint,
  min(e.occurred_at),
  max(e.occurred_at)
from public.live_events e
where e.type = 'gift' and e.payload->'viewer'->>'id' is not null
group by 1, 2, 3
on conflict (session_id, viewer_id, gift_name) do update set
  username = coalesce(d.username, excluded.username),
  display_name = coalesce(d.display_name, excluded.display_name),
  avatar_url = coalesce(d.avatar_url, excluded.avatar_url),
  gifts = greatest(d.gifts, excluded.gifts),
  diamonds = greatest(d.diamonds, excluded.diamonds),
  first_at = least(d.first_at, excluded.first_at),
  last_at = greatest(d.last_at, excluded.last_at)
where excluded.diamonds > d.diamonds or excluded.gifts > d.gifts;
