-- TikTok room of each LIVE: the same LIVE seen again after a server restart or a dropped
-- connection (same room) continues its history entry instead of starting a new one.
alter table public.live_sessions add column if not exists room_id text;
