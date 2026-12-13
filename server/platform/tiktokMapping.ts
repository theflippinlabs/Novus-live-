import { randomUUID } from "node:crypto";
import type { LiveEvent, ViewerRef } from "../../shared/types";

// Maps payloads from the unofficial `tiktok-live-connector` library to Novus'
// normalized events. Every field is read defensively: the library reverse-engineers
// TikTok's web client, so shapes can drift without notice.

type Raw = Record<string, unknown> | null | undefined;
type Draft = Omit<LiveEvent, "sessionId" | "platform">;

const str = (v: unknown): string | undefined => (typeof v === "string" && v.trim() ? v : typeof v === "number" || typeof v === "bigint" ? String(v) : undefined);
const num = (v: unknown): number | undefined => {
  const n = typeof v === "string" ? Number(v) : typeof v === "number" ? v : NaN;
  return Number.isFinite(n) ? n : undefined;
};
const obj = (v: unknown): Record<string, unknown> | undefined => (v && typeof v === "object" ? (v as Record<string, unknown>) : undefined);

function avatar(user: Record<string, unknown>): string | undefined {
  const pic = obj(user.profilePicture) ?? obj(user.avatarThumb);
  const list = (pic?.url ?? pic?.urls ?? pic?.urlList) as unknown;
  const first = Array.isArray(list) ? list.find((u) => typeof u === "string" && u.startsWith("https://")) : undefined;
  return typeof first === "string" && first.length <= 500 ? first : undefined;
}

export function mapViewer(raw: Raw): ViewerRef | null {
  const user = obj(raw?.user) ?? obj(raw);
  if (!user) return null;
  const username = str(user.uniqueId) ?? str(user.displayId) ?? str(user.nickname);
  if (!username) return null;
  const id = str(user.userId) ?? str(user.id) ?? username;
  return {
    id: `tt:${id}`.slice(0, 128),
    username: username.replace(/^@/, "").slice(0, 64),
    displayName: str(user.nickname)?.slice(0, 80),
    avatarUrl: avatar(user),
  };
}

function base(raw: Raw): { id: string; timestamp: number } {
  const common = obj(raw?.common);
  const msgId = str(common?.msgId) ?? str(raw?.msgId);
  return { id: `tt:${msgId ?? randomUUID()}`, timestamp: Date.now() };
}

export function mapChat(raw: Raw): Draft | null {
  const viewer = mapViewer(raw);
  // tiktok-live-connector v2 decodes TikTok's v3 protobuf, where the text is `content` (older: `comment`).
  const text = (str(raw?.content) ?? str(raw?.comment))?.slice(0, 500);
  if (!viewer || !text) return null;
  return { ...base(raw), type: "comment", viewer, text } as Draft;
}

/** One gift event; streakable gifts (giftType 1) are counted only on their final event. */
export function mapGift(raw: Raw): Draft | null {
  const g = readGift(raw);
  if (!g) return null;
  if (g.streakable && !g.end) return null;
  return giftDraft(raw, g, g.repeat);
}

type GiftInfo = { viewer: ViewerRef; giftName: string; value: number | undefined; streakable: boolean; end: boolean; repeat: number; key: string };

function readGift(raw: Raw): GiftInfo | null {
  const viewer = mapViewer(raw);
  if (!viewer) return null;
  const details = obj(raw?.giftDetails) ?? obj(raw?.gift);
  const giftType = num(details?.giftType) ?? num(details?.type);
  const giftId = str(raw?.giftId) ?? str(details?.id) ?? "";
  const giftName = (str(details?.giftName) ?? str(details?.name) ?? `Gift ${giftId}`).slice(0, 64);
  return {
    viewer,
    giftName,
    value: num(details?.diamondCount),
    streakable: giftType === 1,
    end: raw?.repeatEnd === true || raw?.repeatEnd === 1,
    repeat: Math.max(1, Math.min(100_000, num(raw?.repeatCount) ?? 1)),
    // One combo: same viewer, same gift, same TikTok group id.
    key: `${viewer.id}|${giftId || giftName}|${str(raw?.groupId) ?? ""}`,
  };
}

function giftDraft(raw: Raw, g: GiftInfo, count: number): Draft {
  return { ...base(raw), type: "gift", viewer: g.viewer, giftName: g.giftName, count, value: g.value } as Draft;
}

/**
 * Combos ("streaks") of streakable gifts: TikTok sends one event per step with the running
 * total, and a last one marked as the end. Counting only that end event lost the whole combo
 * whenever it never arrived (connection drop, LIVE ended, TikTok skipping it). Here every combo
 * is followed: its total is counted at the end, or when it has been idle for a while, or when
 * the connection closes — and a later end event only adds what was not counted yet.
 */
export class GiftStreaks {
  private open = new Map<string, Streak>();
  /** Counts ready to send that did not come out of observe() (a combo replaced by a new one). */
  private ready: Draft[] = [];

  constructor(private now: () => number = Date.now) {}

  observe(raw: Raw): Draft | null {
    const g = readGift(raw);
    if (!g) return null;
    if (!g.streakable) return giftDraft(raw, g, g.repeat);
    let s = this.open.get(g.key);
    // A smaller running total means TikTok started a new combo under the same key.
    if (s && g.repeat < s.seen) {
      const left = emit(s);
      if (left) this.ready.push(left);
      s = undefined;
    }
    s ??= { raw, info: g, seen: 0, counted: 0, at: 0 };
    s.raw = raw;
    s.info = g;
    s.seen = Math.max(s.seen, g.repeat);
    s.at = this.now();
    this.open.set(g.key, s);
    if (!g.end) return null;
    this.open.delete(g.key);
    return emit(s);
  }

  /** Uncounted gifts of combos with no news for `idleMs` (every open combo, with 0). */
  flush(idleMs: number): Draft[] {
    const out = this.ready.splice(0);
    const t = this.now();
    for (const [key, s] of this.open) {
      if (t - s.at < idleMs) continue;
      const d = emit(s);
      if (d) out.push(d);
      // Kept two minutes, so a late step or end of the same combo only adds the difference.
      if (idleMs === 0 || t - s.at >= 120_000) this.open.delete(key);
    }
    return out;
  }
}

type Streak = { raw: Raw; info: GiftInfo; seen: number; counted: number; at: number };

/** The gifts of a combo not counted yet (null when none). */
function emit(s: Streak): Draft | null {
  const count = s.seen - s.counted;
  if (count <= 0) return null;
  s.counted = s.seen;
  const d = giftDraft(s.raw, s.info, count);
  // One combo can be counted in several parts: each part gets its own id.
  return { ...d, id: `${d.id}:${s.counted}` } as Draft;
}

export function mapViewerCount(raw: Raw): Draft | null {
  // `total` is the current audience in the v3 protobuf; `totalUser` is cumulative.
  const count = num(raw?.viewerCount) ?? num(raw?.total) ?? num(raw?.totalUser);
  if (count === undefined) return null;
  return { ...base(raw), type: "viewer_count", count: Math.max(0, Math.round(count)) } as Draft;
}

export function mapJoin(raw: Raw): Draft | null {
  const viewer = mapViewer(raw);
  return viewer ? ({ ...base(raw), type: "join", viewer } as Draft) : null;
}

export function mapFollow(raw: Raw): Draft | null {
  const viewer = mapViewer(raw);
  return viewer ? ({ ...base(raw), type: "follow", viewer } as Draft) : null;
}
