import type { AnalyticsSummary, GiftStats } from "../../shared/types";

/*
 * One LIVE seen in two parts (the server restarted, or the connection dropped and came back to
 * the same TikTok room): the statistics of the part saved before (`base`) and of the running part
 * (`cur`) added up into one summary, so its history entry keeps everything.
 * Counts are added; peaks take the highest; lists are merged by key and re-ranked.
 */
export function mergeSummaries(base: AnalyticsSummary, cur: AnalyticsSummary): AnalyticsSummary {
  const sum = <T extends Record<string, number>>(a: T, b: T): T => {
    const out = { ...a };
    for (const k of Object.keys(b) as (keyof T)[]) out[k] = ((a[k] ?? 0) + (b[k] ?? 0)) as T[keyof T];
    return out;
  };
  const byKey = <T>(list: T[], key: (x: T) => string, add: (a: T, b: T) => T): T[] => {
    const m = new Map<string, T>();
    for (const x of list) {
      const k = key(x);
      const prev = m.get(k);
      m.set(k, prev ? add(prev, x) : x);
    }
    return [...m.values()];
  };
  const peak = !base.peak ? cur.peak : !cur.peak ? base.peak : cur.peak.messages > base.peak.messages ? cur.peak : base.peak;
  const avg = (a: number | null, b: number | null) => (a === null ? b : b === null ? a : Math.round((a + b) / 2));
  // The whole LIVE: from the start of the earlier part to the end of the later one.
  const startOf = (a: AnalyticsSummary) => a.session?.startedAt;
  const starts = [startOf(base), startOf(cur)].filter((v): v is number => v !== undefined);
  const start = starts.length ? Math.min(...starts) : undefined;
  const endOf = (a: AnalyticsSummary) => (a.session ? a.session.startedAt + a.durationMs : undefined);
  const ends = [endOf(base), endOf(cur)].filter((v): v is number => v !== undefined);
  const durationMs = start !== undefined && ends.length ? Math.max(cur.durationMs, base.durationMs, Math.max(...ends) - start) : Math.max(cur.durationMs, base.durationMs);
  // The entry is the earlier part's (same id when the running session continues it).
  const session =
    base.session && cur.session && base.session.id !== cur.session.id
      ? { ...base.session, status: cur.session.status, endedAt: cur.session.endedAt ?? base.session.endedAt }
      : (cur.session ?? base.session);
  return {
    ...cur,
    session,
    durationMs,
    totals: sum(base.totals, cur.totals),
    peak,
    buckets: byKey([...base.buckets, ...cur.buckets], (b) => String(b.t), (_a, b) => b).sort((a, b) => a.t - b.t),
    topParticipants: byKey(
      [...base.topParticipants, ...cur.topParticipants],
      (p) => p.viewer.id,
      (a, b) => ({ viewer: b.viewer, messages: a.messages + b.messages, maxRisk: Math.max(a.maxRisk, b.maxRisk) }),
    )
      .sort((a, b) => b.messages - a.messages)
      .slice(0, 8),
    topQuestions: byKey(
      [...base.topQuestions, ...cur.topQuestions],
      (q) => q.question.trim().toLowerCase(),
      (a, b) => ({
        ...b,
        count: a.count + b.count,
        askers: [...new Set([...a.askers, ...b.askers])],
        firstAskedAt: Math.min(a.firstAskedAt, b.firstAskedAt),
        lastAskedAt: Math.max(a.lastAskedAt, b.lastAskedAt),
        answered: a.answered || b.answered,
      }),
    )
      .sort((a, b) => b.count - a.count)
      .slice(0, 6),
    topTopics: byKey([...base.topTopics, ...cur.topTopics], (t) => t.topic, (a, b) => ({ ...b, count: a.count + b.count }))
      .sort((a, b) => b.count - a.count)
      .slice(0, 8),
    categoryCounts: sum(base.categoryCounts as Record<string, number>, cur.categoryCounts as Record<string, number>),
    avgResponseTimeMs: avg(base.avgResponseTimeMs, cur.avgResponseTimeMs),
    audience:
      base.audience && cur.audience
        ? {
            peakViewers: Math.max(base.audience.peakViewers, cur.audience.peakViewers),
            peakAt: cur.audience.peakViewers > base.audience.peakViewers ? cur.audience.peakAt : base.audience.peakAt,
            avgViewers: avg(base.audience.avgViewers, cur.audience.avgViewers),
            joins: base.audience.joins + cur.audience.joins,
            follows: base.audience.follows + cur.audience.follows,
            // The same viewers are often seen in both parts: the larger part, not the sum.
            seenViewers: Math.max(base.audience.seenViewers, cur.audience.seenViewers),
          }
        : (cur.audience ?? base.audience),
    gifts: base.gifts && cur.gifts ? mergeGifts(base.gifts, cur.gifts) : (cur.gifts ?? base.gifts),
    incidents: base.incidents || cur.incidents ? [...(cur.incidents ?? []), ...(base.incidents ?? [])].slice(0, 20) : undefined,
    moderationLog: base.moderationLog || cur.moderationLog ? [...(base.moderationLog ?? []), ...(cur.moderationLog ?? [])].slice(-60) : undefined,
  };
}

function mergeGifts(a: GiftStats, b: GiftStats): GiftStats {
  const top = new Map(a.top.map((g) => [g.viewer.id, { ...g }]));
  let shared = 0;
  for (const g of b.top) {
    const prev = top.get(g.viewer.id);
    if (prev) shared += 1;
    top.set(g.viewer.id, prev ? { viewer: g.viewer, gifts: prev.gifts + g.gifts, diamonds: prev.diamonds + g.diamonds } : { ...g });
  }
  const names = new Map(a.byName.map((g) => [g.name, { ...g }]));
  for (const g of b.byName) {
    const prev = names.get(g.name);
    names.set(g.name, prev ? { name: g.name, count: prev.count + g.count, diamonds: prev.diamonds + g.diamonds } : { ...g });
  }
  return {
    total: a.total + b.total,
    diamonds: a.diamonds + b.diamonds,
    // Donors of both parts, without counting twice those seen in both top lists.
    senders: Math.max(a.senders, b.senders, a.senders + b.senders - shared),
    top: [...top.values()].sort((x, y) => y.diamonds - x.diamonds || y.gifts - x.gifts).slice(0, 15),
    byName: [...names.values()].sort((x, y) => y.diamonds - x.diamonds || y.count - x.count).slice(0, 20),
  };
}
