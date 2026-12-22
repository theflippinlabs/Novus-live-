import type { LiveEvent } from "../../shared/types";
import { GiftStreaks, mapChat, mapFollow, mapJoin, mapViewerCount } from "./tiktokMapping";

/** A gift combo with no new step for this long is counted (its end event may never come). */
const STREAK_IDLE_MS = 10_000;
import { tiktokSafetyAdapter } from "./safetyEvents";
import { findStreamUrl, streamHosts } from "../video/streamUrl";

/*
 * Follows one TikTok account and streams its LIVE chat into Novus.
 *
 * ⚠️ Uses the UNOFFICIAL community library `tiktok-live-connector` (reverse-engineered,
 * not authorized by TikTok, may break or conflict with TikTok's Terms). It is enabled
 * because the owner explicitly chose it. It is READ-ONLY: it never logs in, never
 * sends messages and never performs moderation actions. (The separate, opt-in
 * "Send in chat" button uses the room id it found — see server/chat/EulerChat.ts.)
 */

type Draft = Omit<LiveEvent, "sessionId" | "platform">;

export interface LiveConnectionLike {
  connect(): Promise<unknown>;
  disconnect(): unknown;
  on(event: string, handler: (data: unknown) => void): unknown;
  /** TikTok room id of the LIVE, once connected. */
  readonly roomId?: string;
  /** Video stream URL of the LIVE (from the room info; `fresh` fetches it again). */
  streamUrl?(fresh?: boolean): Promise<string | null>;
}

export type ConnectionFactory = (username: string) => Promise<LiveConnectionLike>;

export interface WatcherSink {
  /** Push normalized events for the TikTok session. */
  push(events: Draft[]): Promise<void>;
  /** Connector reached TikTok but the account is not live. */
  waiting(detail: string): void;
  /** Something went wrong (network, signing, rate limit…). */
  error(message: string): void;
  /** Heartbeat: the connector is alive. */
  alive(): void;
}

/*
 * Every room connects through this one queue. The Euler fallback below flips the library's
 * process-wide RoomIdRouteConfig, so two rooms connecting at once must never overlap
 * (an overlap once left TikTok's own lookups disabled for every account).
 */
let connectQueue: Promise<unknown> = Promise.resolve();
const CONNECT_SLOT_MS = 30_000;

export function serialized<T>(fn: () => Promise<T>): Promise<T> {
  const run = connectQueue.then(fn, fn);
  // Hold the slot until this attempt settles, but never longer than CONNECT_SLOT_MS.
  connectQueue = Promise.race([run.catch(() => undefined), new Promise((r) => setTimeout(r, CONNECT_SLOT_MS).unref?.())]);
  return run;
}

interface RoomIdConfig {
  skipFetchRoomInfoFromHtmlRoute: boolean;
  skipFetchRoomInfoFromApiLiveRoute: boolean;
  /** Present on the library's config: kept on (no Euler call) except for Novus' own rate-limited lookup. */
  skipFetchRoomIdFromEulerRoute?: boolean;
}

/*
 * Euler quota savers. Every signed connection counts against Euler's daily quota, and
 * without the bulk LIVE check every followed account is tried one by one, every minute.
 *
 * - Dead rooms: after a LIVE ends, TikTok keeps serving cloud servers a cached page that
 *   points at the ended room. Connecting to it again only spends quota (twice silent = dead),
 *   so a room that showed no activity is not signed again; a new LIVE has a new room id.
 * - Euler's room-id lookup (for that same stale-page case) runs at most every few minutes
 *   per account instead of on every poll.
 * - TikTok's own room-id lookups are free; the library's Euler fallback is switched off for
 *   them (it ran on every poll of every account TikTok does not answer for). Euler is asked
 *   only by the rate-limited lookup below, shared by every space following the account.
 * - A handle TikTok and Euler both say does not exist is looked up again only hourly.
 * - Once Euler says the day's quota is spent, nobody signs until a probe gets through.
 */
const DEAD_ROOM_MS = 12 * 3600_000;
const EULER_LOOKUP_MS = 5 * 60_000;
const UNKNOWN_HANDLE_MS = 60 * 60_000;
/** TikTok answered "offline" (true most of the time): its page is double-checked with Euler less often. */
const OFFLINE_RECHECK_MS = 10 * 60_000;
const QUOTA_PAUSE_MS = 30 * 60_000;
const deadRooms = new Map<string, Map<string, number>>();
const lastEulerLookup = new Map<string, number>();
let quotaPausedUntil = 0;

const accountKey = (username: string) => username.replace(/^@/, "").trim().toLowerCase();

/** This account's room was connected to and showed no LIVE activity: do not sign it again. */
export function markDeadRoom(username: string, roomId: string | undefined, now = Date.now()): void {
  if (!roomId) return;
  const key = accountKey(username);
  const rooms = deadRooms.get(key) ?? new Map<string, number>();
  for (const [id, at] of rooms) if (now - at > DEAD_ROOM_MS) rooms.delete(id);
  rooms.set(roomId, now);
  deadRooms.set(key, rooms);
}

/** Until when Euler's daily quota is known to be spent (0 when it is not). */
export const quotaPausedUntilMs = (): number => quotaPausedUntil;

/** Test helper: forget dead rooms, lookup times and the quota pause. */
export function resetConnectState(): void {
  deadRooms.clear();
  lastEulerLookup.clear();
  quotaPausedUntil = 0;
}

const isUnknownHandle = (err: unknown): boolean => /does not serve the handle|user_not_found/i.test(describeError(err));
const noRoomId = (err: unknown): boolean => /Failed to retrieve Room ID from all sources/i.test(describeError(err));

const isDayQuota = (err: unknown): boolean => /rate_limit_account_day|reached the rate limit for your plan/i.test(describeError(err));

export class QuotaPausedError extends Error {
  constructor(until: number) {
    super(`Euler Stream daily quota reached — new LIVE connections resume after ${new Date(until).toISOString().slice(11, 16)} UTC`);
    this.name = "QuotaPausedError";
  }
}

const notLive = (roomId: string) => Object.assign(new Error(`The requested user isn't online (room ${roomId} already showed no activity)`), { name: "UserOfflineError" });

// TikTok often serves cloud servers a cached profile page that still points at the
// previous (ended) room, so the library reports "offline" during a real LIVE.
// Before believing it, ask Euler Stream for the current room id and retry once.
export async function connectWithFallback(
  conn: { connect(roomId?: string): Promise<unknown>; fetchRoomId(): Promise<string>; roomId: string },
  cfg: RoomIdConfig,
  username: string,
  log?: (m: string) => void,
  now: () => number = Date.now,
): Promise<unknown> {
  const key = accountKey(username);
  if (quotaPausedUntil > now()) throw new QuotaPausedError(quotaPausedUntil);
  const dead = deadRooms.get(key);
  for (const [id, at] of dead ?? []) if (now() - at > DEAD_ROOM_MS) dead!.delete(id);

  const signed = async (roomId?: string) => {
    try {
      const result = await conn.connect(roomId);
      if (quotaPausedUntil) log?.("[tiktok] Euler Stream quota available again");
      quotaPausedUntil = 0;
      return result;
    } catch (err) {
      if (isDayQuota(err)) {
        if (quotaPausedUntil <= now()) log?.(`[tiktok] Euler Stream daily quota reached — pausing new LIVE connections for ${QUOTA_PAUSE_MS / 60_000} min`);
        quotaPausedUntil = now() + QUOTA_PAUSE_MS;
      }
      throw err;
    }
  };

  const eulerRetry = async (stale: string | undefined, err: unknown, every = EULER_LOOKUP_MS): Promise<unknown> => {
    if (now() - (lastEulerLookup.get(key) ?? -Infinity) < every) throw err;
    lastEulerLookup.set(key, now());
    let fresh: string | undefined;
    const hasEulerSwitch = "skipFetchRoomIdFromEulerRoute" in cfg;
    try {
      cfg.skipFetchRoomInfoFromHtmlRoute = true;
      cfg.skipFetchRoomInfoFromApiLiveRoute = true;
      if (hasEulerSwitch) cfg.skipFetchRoomIdFromEulerRoute = false;
      fresh = await conn.fetchRoomId();
    } catch (e) {
      // A handle that does not exist (renamed, deleted): no point asking every 5 minutes.
      if (isUnknownHandle(e)) lastEulerLookup.set(key, now() + UNKNOWN_HANDLE_MS - EULER_LOOKUP_MS);
      log?.(`[tiktok] @${username}: offline per TikTok (room ${stale || "none"}); Euler lookup failed: ${describeError(e)}`);
      throw err;
    } finally {
      cfg.skipFetchRoomInfoFromHtmlRoute = false;
      cfg.skipFetchRoomInfoFromApiLiveRoute = false;
      if (hasEulerSwitch) cfg.skipFetchRoomIdFromEulerRoute = true;
    }
    if (!fresh || fresh === stale || dead?.has(fresh)) throw err;
    log?.(`[tiktok] @${username}: TikTok page had stale room ${stale}; retrying with room ${fresh}`);
    return signed(fresh);
  };

  // Always start from TikTok's own (free) lookups enabled, Euler's off.
  cfg.skipFetchRoomInfoFromHtmlRoute = false;
  cfg.skipFetchRoomInfoFromApiLiveRoute = false;
  if ("skipFetchRoomIdFromEulerRoute" in cfg) cfg.skipFetchRoomIdFromEulerRoute = true;
  // A known dead room: find TikTok's room id first (the connection would look it up anyway)
  // and do not sign it again.
  let roomId: string | undefined;
  if (dead?.size) {
    roomId = await conn.fetchRoomId().catch(() => undefined);
    if (roomId && dead.has(roomId)) return eulerRetry(roomId, notLive(roomId), OFFLINE_RECHECK_MS);
  }
  try {
    return await signed(roomId);
  } catch (err) {
    // Offline per TikTok (maybe a stale page), or TikTok did not answer at all: Euler, rate-limited.
    if (!isOffline(err) && !noRoomId(err)) throw err;
    return eulerRetry(conn.roomId, err, isOffline(err) ? OFFLINE_RECHECK_MS : EULER_LOOKUP_MS);
  }
}

export function defaultConnectionFactory(signApiKey?: string, log?: (m: string) => void, session?: { sessionId: string; ttTargetIdc: string }): ConnectionFactory {
  return async (username) => {
    const mod = await import("tiktok-live-connector");
    // Euler's room-id fallback only through connectWithFallback's rate-limited lookup.
    mod.RoomIdRouteConfig.skipFetchRoomIdFromEulerRoute = true;
    const conn = new mod.TikTokLiveConnection(username, {
      ...(signApiKey ? { signApiKey } : {}),
      processInitialData: false,
      enableExtendedGiftInfo: false,
    });
    return {
      on: (event, handler) => conn.on(event as never, handler as never),
      disconnect: () => conn.disconnect(),
      connect: () => serialized(() => connectWithFallback(conn, mod.RoomIdRouteConfig, username, log)),
      get roomId() {
        return conn.roomId || undefined;
      },
      // Pull URLs are signed and expire: a reconnecting recorder asks for fresh ones. TikTok's
      // room/info answer sometimes comes back without them: then the other room-info sources
      // (Euler Stream's, TikTok's api-live, the LIVE page) are tried in turn.
      streamUrl: async (fresh) => {
        const sources: [string, () => Promise<unknown>][] = [
          // A logged-in TikTok session (if configured): TikTok gives the stream to it.
          ...(session
            ? ([
                [
                  "session",
                  async () => {
                    const authed = new mod.TikTokLiveConnection(username, { ...(signApiKey ? { signApiKey } : {}), session: { cookie: { type: "cookie", value: session } } } as never);
                    return authed.fetchRoomInfo(conn.roomId || undefined);
                  },
                ],
              ] as [string, () => Promise<unknown>][])
            : []),
          ["room-info", async () => (fresh || !conn.roomInfo ? await conn.fetchRoomInfo() : conn.roomInfo)],
          ["euler", () => mod.fetchRoomInfoFromEulerRoute({ apiClient: conn.apiClient, webClient: conn.webClient, uniqueId: username } as never)],
          ["api-live", () => mod.fetchRoomInfoFromApiLiveRoute({ webClient: conn.webClient, uniqueId: username } as never)],
          ["live-page", () => mod.fetchRoomInfoFromHtmlRoute({ webClient: conn.webClient, uniqueId: username } as never)],
        ];
        const failures: string[] = [];
        for (const [name, fetch] of sources) {
          try {
            const answer = await fetch();
            const url = findStreamUrl(answer);
            if (url) return url;
            const hosts = streamHosts(answer);
            const data = (answer as { data?: Record<string, unknown> } | null)?.data ?? (answer as Record<string, unknown> | null);
            const said = (answer as { code?: unknown; message?: unknown; data?: { prompts?: unknown } } | null) ?? {};
            const prompts = said.data?.prompts;
            const note =
              typeof said.message === "string"
                ? `${String(said.code ?? "")} ${said.message}`.trim().slice(0, 160)
                : prompts !== undefined
                  ? `TikTok: ${JSON.stringify(prompts).slice(0, 160)}`
                  : "";
            failures.push(`${name}: no stream URL (${[note, hosts.length ? `hosts ${hosts.join(",")}` : `no video URL; keys ${Object.keys(data ?? {}).slice(0, 12).join(",")}`].filter(Boolean).join("; ")})`);
          } catch (e) {
            failures.push(`${name}: ${describeError(e).slice(0, 140)}`);
          }
        }
        throw new Error(failures.join(" | "));
      },
    };
  };
}

/** The library emits `{ info, exception }` objects as well as plain Errors. */
export const describeError = (e: unknown): string => {
  const o = e as { name?: string; message?: string; info?: string; exception?: unknown };
  if (o && typeof o === "object" && "exception" in o) return `${o.info ?? "error"}: ${describeError(o.exception)}`;
  if (e instanceof Error) {
    const nested = (e as { config?: { requestErrs?: unknown[] } }).config?.requestErrs;
    const extra = Array.isArray(nested) && nested.length ? ` [${nested.map((n) => (n instanceof Error ? n.message : String(n)).slice(0, 120)).join(" | ")}]` : "";
    return `${e.name}: ${e.message}${extra}`.slice(0, 400);
  }
  try {
    return JSON.stringify(e).slice(0, 200);
  } catch {
    return String(e);
  }
};

const isOffline = (err: unknown): boolean => {
  const e = err as { name?: string; message?: string; constructor?: { name?: string } };
  const text = `${e?.name ?? ""} ${e?.constructor?.name ?? ""} ${e?.message ?? ""}`.toLowerCase();
  return text.includes("offline") || text.includes("not live") || text.includes("isn't online") || text.includes("not online");
};

export interface WatcherOptions {
  pollMs: number;
  errorBackoffMs: number;
  log?: (m: string) => void;
  /**
   * A connection only counts as a LIVE once the room shows real activity (viewer count, chat,
   * gifts…) after this delay — the burst replayed right at connect time does not count.
   */
  confirmAfterMs?: number;
  /** No activity within this window after connecting: not a LIVE (TikTok pointed at a dead room). */
  confirmWindowMs?: number;
  /** A running LIVE that sends nothing for this long is over (TikTok did not send "stream end"). */
  silenceMs?: number;
  /**
   * Streamers often restart their LIVE (a new room) right after it ends: during this window
   * after a LIVE ended, the account is checked every `quickRetryMs` instead of every `pollMs`,
   * so the first gifts of the new LIVE are not missed.
   */
  restartWatchMs?: number;
  /**
   * Cheap "is this account LIVE?" asked before connecting (the bulk LIVE check): false skips
   * the connection attempt until the next poll; null (unknown) connects as usual.
   */
  liveGate?: (username: string) => Promise<boolean | null>;
}

const DEFAULTS = { confirmAfterMs: 5_000, confirmWindowMs: 90_000, silenceMs: 4 * 60_000, quickRetryMs: 15_000, restartWatchMs: 10 * 60_000 };

export class TikTokLiveWatcher {
  private username: string | null = null;
  private conn: LiveConnectionLike | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private confirmTimer: ReturnType<typeof setTimeout> | null = null;
  private silenceTimer: ReturnType<typeof setInterval> | null = null;
  private live = false;
  private loggedOffline = false;
  private generation = 0;
  private queue: Promise<void> = Promise.resolve();
  private lastActivity = 0;
  /** The last connection stayed silent: the next one comes sooner (once in a row). */
  private silentRetry = false;
  /** When the last confirmed LIVE ended (0: none yet). */
  private endedAt = 0;
  private opts: WatcherOptions & typeof DEFAULTS;

  constructor(
    private factory: ConnectionFactory,
    private sink: WatcherSink,
    opts: WatcherOptions = { pollMs: 60_000, errorBackoffMs: 180_000 },
  ) {
    this.opts = { ...DEFAULTS, ...opts };
  }

  get watching(): string | null {
    return this.username;
  }

  /** True only once the LIVE is confirmed by real room activity. */
  get isLive(): boolean {
    return this.live;
  }

  /** Video stream URL of the confirmed LIVE (null when not live or not offered). */
  private lastStreamUrlLog = 0;

  async streamUrl(fresh = false): Promise<string | null> {
    const conn = this.live ? this.conn : null;
    if (!conn?.streamUrl) return null;
    try {
      return await conn.streamUrl(fresh);
    } catch (e) {
      // Asked again every few seconds while it fails: say why at most every 5 minutes.
      if (Date.now() - this.lastStreamUrlLog > 5 * 60_000) {
        this.lastStreamUrlLog = Date.now();
        this.opts.log?.(`[video] @${this.username}: no stream URL (${describeError(e)})`);
      }
      return null;
    }
  }

  /** Room id of the LIVE being followed (undefined when not live). */
  get roomId(): string | undefined {
    return this.live ? this.conn?.roomId : undefined;
  }

  watch(username: string): void {
    this.stop();
    this.username = username.replace(/^@/, "").trim();
    this.endedAt = 0;
    void this.attempt(this.generation);
  }

  stop(): void {
    this.generation += 1;
    this.clearTimers();
    this.dropConnection();
    if (this.live) {
      this.live = false;
      this.enqueue([endMarker()]);
    }
    this.username = null;
  }

  private clearTimers(): void {
    if (this.timer) clearTimeout(this.timer);
    if (this.confirmTimer) clearTimeout(this.confirmTimer);
    if (this.silenceTimer) clearInterval(this.silenceTimer);
    this.timer = this.confirmTimer = this.silenceTimer = null;
  }

  private dropConnection(): void {
    const conn = this.conn;
    this.conn = null;
    if (conn) {
      try {
        void Promise.resolve(conn.disconnect()).catch(() => undefined);
      } catch {
        /* already closed */
      }
    }
  }

  private schedule(gen: number, ms: number): void {
    if (gen !== this.generation) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.attempt(gen), ms);
  }

  /** Serialize pushes so session start/end and events stay in order. */
  private enqueue(events: Draft[]): void {
    this.queue = this.queue.then(() => this.sink.push(events)).catch((e) => this.opts.log?.(`[tiktok] push failed: ${e instanceof Error ? e.message : e}`));
  }

  /** Delay before the next "is it LIVE?" check: sooner right after a LIVE ended (a restart is likely). */
  private pollDelay(): number {
    return this.endedAt && Date.now() - this.endedAt < this.opts.restartWatchMs ? Math.min(this.opts.quickRetryMs, this.opts.pollMs) : this.opts.pollMs;
  }

  private async attempt(gen: number): Promise<void> {
    const username = this.username;
    if (!username || gen !== this.generation) return;
    // Not LIVE according to the shared bulk check: no connection attempt, no provider call.
    if (this.opts.liveGate && !this.silentRetry) {
      const live = await this.opts.liveGate(username).catch(() => null);
      if (gen !== this.generation) return;
      if (live === false) {
        this.loggedOffline = true;
        this.sink.waiting(`Waiting for @${username} to go LIVE`);
        this.schedule(gen, this.pollDelay());
        return;
      }
    }
    let conn: LiveConnectionLike;
    try {
      conn = await this.factory(username);
    } catch (e) {
      this.sink.error(`TikTok connector unavailable: ${e instanceof Error ? e.message : String(e)}`);
      this.schedule(gen, this.opts.errorBackoffMs);
      return;
    }
    if (gen !== this.generation) return;

    // Events wait here until the LIVE is confirmed, then open the session together.
    let pending: Draft[] = [];
    let connectedAt = 0;
    const confirm = () => {
      if (this.live || this.conn !== conn || gen !== this.generation) return;
      if (this.confirmTimer) clearTimeout(this.confirmTimer);
      this.confirmTimer = null;
      this.live = true;
      this.loggedOffline = false;
      this.silentRetry = false;
      this.lastActivity = Date.now();
      this.sink.alive();
      this.opts.log?.(`[tiktok] @${username} is LIVE (activity confirmed ${Math.round((Date.now() - connectedAt) / 1000)}s after connecting)`);
      this.enqueue([{ id: `tt:start:${Date.now()}`, timestamp: Date.now(), type: "stream_status", status: "started", title: `@${username} LIVE`, roomId: conn.roomId || undefined } as Draft, ...pending]);
      pending = [];
      this.silenceTimer = setInterval(() => {
        if (this.live && this.conn === conn && Date.now() - this.lastActivity > this.opts.silenceMs) {
          this.opts.log?.(`[tiktok] @${username}: no activity for ${Math.round(this.opts.silenceMs / 60_000)} min — closing the LIVE`);
          ended();
        }
      }, Math.min(30_000, this.opts.silenceMs / 4));
    };

    const deliver = (ev: Draft) => {
      if (this.live) {
        this.lastActivity = Date.now();
        this.enqueue([ev]);
        return;
      }
      // Gifts are kept even past the cap: they are money, not chatter.
      if (pending.length < 500 || ev.type === "gift") pending.push(ev);
      if (Date.now() - connectedAt >= this.opts.confirmAfterMs) confirm();
    };
    const on = (event: string, map: (raw: never) => Draft | null) =>
      conn.on(event, (raw) => {
        // Only this attempt's connection counts: stragglers after the LIVE ended
        // (a last viewer count, a late comment) must not open a new, empty session.
        if (gen !== this.generation || this.conn !== conn) return;
        const ev = map(raw as never);
        if (ev) deliver(ev);
      });
    // Gift combos are counted even when TikTok never sends their end (see GiftStreaks).
    const streaks = new GiftStreaks();
    const flushStreaks = (idleMs: number) => {
      for (const ev of streaks.flush(idleMs)) deliver(ev);
    };
    const streakTimer = setInterval(() => {
      if (gen !== this.generation || this.conn !== conn) return clearInterval(streakTimer);
      flushStreaks(STREAK_IDLE_MS);
    }, 5_000);
    streakTimer.unref?.();
    on("chat", mapChat);
    on("gift", (raw) => streaks.observe(raw as never));
    on("member", mapJoin);
    on("follow", mapFollow);
    on("roomUser", mapViewerCount);
    // Safety events (TikTok warnings, restrictions, suspensions…) from the same connection.
    for (const name of tiktokSafetyAdapter.events) on(name, (raw) => tiktokSafetyAdapter.map(name, raw) as Draft | null);
    // Likes are not stored but prove the room is alive.
    conn.on("like", () => {
      if (gen !== this.generation || this.conn !== conn) return;
      if (this.live) this.lastActivity = Date.now();
      else if (Date.now() - connectedAt >= this.opts.confirmAfterMs) confirm();
    });
    const ended = () => {
      if (gen !== this.generation || this.conn !== conn) return;
      // Combos still open when the LIVE ends are counted before the end marker.
      clearInterval(streakTimer);
      flushStreaks(0);
      const wasLive = this.live;
      this.live = false;
      this.clearTimers();
      this.dropConnection();
      if (wasLive) {
        this.endedAt = Date.now();
        this.enqueue([endMarker()]);
        this.opts.log?.(`[tiktok] @${username} LIVE ended / disconnected — watching for the next one`);
      }
      this.schedule(gen, this.pollDelay());
    };
    conn.on("streamEnd", ended);
    conn.on("disconnected", ended);
    conn.on("error", (e) => {
      if (this.live) this.opts.log?.(`[tiktok] connection error: ${describeError(e)}`);
    });

    try {
      await conn.connect();
    } catch (e) {
      if (gen !== this.generation) return;
      if (isOffline(e)) {
        this.silentRetry = false;
        if (!this.loggedOffline) this.opts.log?.(`[tiktok] @${username} not live (${describeError(e)}) — checking every ${Math.round(this.opts.pollMs / 1000)}s`);
        this.loggedOffline = true;
        this.sink.waiting(`Waiting for @${username} to go LIVE`);
        this.schedule(gen, this.pollDelay());
      } else if (e instanceof QuotaPausedError) {
        // Already logged once when the quota ran out; wait for the pause to end.
        this.loggedOffline = false;
        this.sink.error(e.message);
        this.schedule(gen, Math.max(this.opts.errorBackoffMs, quotaPausedUntilMs() - Date.now() + Math.random() * 60_000));
      } else {
        const msg = e instanceof Error ? e.message : String(e);
        this.loggedOffline = false;
        this.opts.log?.(`[tiktok] connect failed: ${describeError(e)}`);
        this.sink.error(msg.slice(0, 200));
        this.schedule(gen, this.opts.errorBackoffMs);
      }
      return;
    }
    if (gen !== this.generation) {
      void Promise.resolve(conn.disconnect()).catch(() => undefined);
      return;
    }
    this.conn = conn;
    connectedAt = Date.now();
    this.sink.waiting(`Checking that @${username} is really LIVE…`);
    this.confirmTimer = setTimeout(() => {
      if (this.live || this.conn !== conn || gen !== this.generation) return;
      // TikTok pointed at a room that shows no activity: not a LIVE. Look again later.
      this.opts.log?.(`[tiktok] @${username}: connected but the room shows no activity — not counted as a LIVE`);
      // Silent twice in a row: TikTok is pointing at an ended room; do not pay to connect to it again.
      if (this.silentRetry) markDeadRoom(username, conn.roomId);
      this.dropConnection();
      this.sink.waiting(`Waiting for @${username} to go LIVE`);
      // A silent first connection is often a LIVE whose events never reached us: a fresh
      // connection soon after usually gets them. Only once in a row (each try is a provider call).
      this.schedule(gen, this.silentRetry ? this.opts.pollMs : this.opts.quickRetryMs);
      this.silentRetry = !this.silentRetry;
    }, this.opts.confirmWindowMs);
  }
}

const endMarker = (): Draft => ({ id: `tt:end:${Date.now()}`, timestamp: Date.now(), type: "stream_status", status: "ended" }) as Draft;
