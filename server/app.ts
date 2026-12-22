import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import express, { type NextFunction, type Request, type Response } from "express";
import { createHmac, randomUUID } from "node:crypto";
import { gzip } from "node:zlib";
import { promisify } from "node:util";
import { z, type ZodType } from "zod";
import {
  actionRequestSchema,
  catchUpRequestSchema,
  demoSpeedSchema,
  demoStartSchema,
  flagRequestSchema,
  ingestBatchSchema,
  loginSchema,
  MAX_PROFILES,
  memberCreateSchema,
  memberUpdateSchema,
  trackSchema,
  signupSchema,
  checkoutSchema,
  changePlanSchema,
  videoPackSchema,
  commentsToggleSchema,
  leadSchema,
  adminConfigSchema,
  copilotAskSchema,
  copilotReplySchema,
  copilotSendSchema,
  profileSchema,
  statsAskSchema,
  pushEndpointSchema,
  pushPrefsUpdateSchema,
  pushSubscribeSchema,
  pushNativeSubscribeSchema,
  recoverCompleteSchema,
  recoverSchema,
  recordingSchema,
  sendChatSchema,
  settingsPatchSchema,
  tiktokConnectSchema,
} from "../shared/schemas";
import { PERMISSIONS, type ActionType, type ChatLine, type DemoSpeed, type Leaderboard, type LiveEvent, type LiveSafetyEvent, type SafetyCounts, type Me, type Permission, type Settings, type ViewerFlag } from "../shared/types";
import type { Config } from "./config";
import { RecordingError } from "./core/LiveRecorder";
import { MAIN_ROOM, tiktokRoomId, type Room, type RoomRegistry } from "./core/Rooms";
import { ChatSendError, EulerChatSender } from "./chat/EulerChat";
import { chatCsv, chatTxt, HistoryService } from "./history/History";
import { buildReportPdf } from "./reports/pdf";
import { buildDonorPdf } from "./reports/donorPdf";
import { OWNER_TENANT } from "./persistence/Repository";
import { BillingError, BillingService } from "./billing/Billing";
import { MemoryBillingStore } from "./billing/Store";
import { aiCostSummary, funnel, saasMetrics, workspaceEconomics } from "./billing/Metrics";
import { AnthropicCostReport } from "./billing/AnthropicCost";
import { ResendMailer, type Mailer } from "./mail/Mailer";
import { recoveryMail } from "./mail/templates";
import { privacyPage, supportPage } from "./legal/privacy";
import { deriveInsights } from "./analytics/insights";
import { buildDonors, directoryFromData, directoryFromLedger, donorsCsv, maskDirectory } from "./analytics/donors";
import { buildLeaderboard, mergeSpaceHistories } from "./analytics/leaderboard";
import { goalProgress } from "./analytics/goals";
import { DEFAULT_PREFS, type PushOwner, type PushService } from "./push/Push";
import { testMessage } from "./push/messages";
import { accessKeys, AUTH_COOKIE, authKey, matchKey, rateLimit, readCookie, requireJson, safeEqual, securityHeaders, sessionCookieValue } from "./http/security";
import { can, canSeeAccount, TeamError, TeamStore, type MemberInput, type Principal } from "./team/Team";
import { spawn } from "node:child_process";
import { mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import type { Translator } from "./ai/Translator";
import { buildPlaylist, videoInfo, videoParts } from "./video/playlist";
import { openLocal, segmentPath, type VideoStore } from "./video/VideoStore";
import { SubtitleService, toSrt } from "./video/Subtitles";
import { LiveRelay } from "./video/LiveRelay";
import { monthKey } from "./billing/Entitlements";

export interface AppDeps {
  config: Pick<Config, "accessToken" | "ingestToken" | "production" | "webDir" | "trustProxy" | "apiRateLimitPerMinute" | "ingestRateLimitPerMinute"> &
    Partial<Pick<Config, "reportTimeZone" | "publicUrl" | "accessTokens" | "sessionSecret" | "supportEmail" | "supabaseUrl" | "elevenLabsApiKey">>;
  /** Single-space mode (tests, open access): every key opens these rooms. */
  rooms?: RoomRegistry;
  /** "Send in chat" through Euler Stream OAuth (optional). */
  chat?: EulerChatSender;
  /** One separate space per access key: the owner's first. Overrides `rooms`/`chat`. */
  spaces?: Space[];
  /** Plans, subscriptions, entitlements and usage (defaults to an in-memory, unrestricted setup). */
  billing?: BillingService;
  /** Build the space of a new self-serve workspace (signup). */
  provisionSpace?: (id: string) => Promise<Space>;
  /** Transactional e-mail (lost founder code); off when not configured. */
  mailer?: Mailer;
  /** The real Anthropic bill for the admin dashboard; off when not configured. */
  aiCost?: AnthropicCostReport;
  /** Web push notifications (LIVE started, critical alerts, LIVE summary). */
  push?: PushService;
  /** LIVE video (option): ffmpeg available, and where videos are stored. */
  video?: { ready: boolean; store: VideoStore };
  /** Tests: stands in for the speech-to-text HTTP call. */
  subtitlesHttp?: typeof fetch;
}

/** One person's Novus: their own followed accounts, settings, history and "Send in chat" account. */
export interface Space {
  id: string;
  rooms: RoomRegistry;
  chat: EulerChatSender;
  /** Agency team (members with their own access codes and permissions). */
  team?: TeamStore;
  /** French / English translation of chat and subtitles (the space's metered AI). */
  translator?: Translator;
}

class HttpError extends Error {
  constructor(
    public status: number,
    public code: string,
    public details?: unknown,
  ) {
    super(code);
  }
}

function parse<T>(schema: ZodType<T>, data: unknown): T {
  const r = schema.safeParse(data ?? {});
  if (!r.success) throw new HttpError(400, "invalid_input", r.error.issues.map((i) => ({ path: i.path.join("."), message: i.message })));
  return r.data;
}

const gzipAsync = promisify(gzip);

type Handler = (req: Request, res: Response) => Promise<unknown> | unknown;
const h = (fn: Handler) => (req: Request, res: Response, next: NextFunction) => {
  Promise.resolve(fn(req, res))
    .then((body) => {
      if (!res.headersSent) res.json(body ?? { ok: true });
    })
    .catch(next);
};

const param = (req: Request, name: string): string => {
  const v = req.params[name];
  if (typeof v !== "string" || v.length > 200) throw new HttpError(400, "invalid_param");
  return v;
};

/** Which room a request targets: `X-Novus-Room` header (API) or `?room=` (EventSource). */
function roomOf(rooms: RoomRegistry, req: Request): Room {
  const raw = req.headers["x-novus-room"] ?? req.query.room;
  const id = typeof raw === "string" && raw.length <= 80 ? raw : MAIN_ROOM;
  const room = rooms.get(id);
  if (!room) throw new HttpError(404, "room_not_found");
  return room;
}

const mainOnly = (room: Room): Room => {
  if (room.kind !== "main") throw new HttpError(409, "demo_main_room_only");
  return room;
};

/**
 * A viewer's TikTok picture for a PDF: only from TikTok's image servers (https), small, and
 * only JPEG/PNG (what PDFKit reads; TikTok often serves WebP, then the PDF shows initials).
 */
export async function tiktokAvatar(url: string | undefined, fetchImpl: typeof fetch = fetch): Promise<Buffer | undefined> {
  if (!url) return undefined;
  try {
    const u = new URL(url);
    if (u.protocol !== "https:" || !/(^|\.)(tiktokcdn(-[a-z]+)?\.com|ibyteimg\.com|byteimg\.com)$/i.test(u.hostname)) return undefined;
    const res = await fetchImpl(u, { signal: AbortSignal.timeout(3000), redirect: "error" });
    if (!res.ok) return undefined;
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > 2_000_000) return undefined;
    const jpeg = buf[0] === 0xff && buf[1] === 0xd8;
    const png = buf.subarray(0, 4).toString("hex") === "89504e47";
    return jpeg || png ? buf : undefined;
  } catch {
    return undefined;
  }
}

export function createApp({ config, rooms: singleRooms, chat: singleChat, spaces: spaceList, billing: billingDep, provisionSpace, mailer = new ResendMailer({}), aiCost = new AnthropicCostReport({}), push, video, subtitlesHttp }: AppDeps) {
  // The hashed app bundle currently served (e.g. "index-0YX36Sc8.js"): lets installed apps notice a new version.
  const build = (() => {
    try {
      return /\/assets\/(index-[\w-]+\.js)/.exec(readFileSync(join(resolve(config.webDir), "index.html"), "utf8"))?.[1];
    } catch {
      return undefined;
    }
  })();
  const spaces: Space[] =
    spaceList ??
    (singleRooms ? [{ id: OWNER_TENANT, rooms: singleRooms, chat: singleChat ?? new EulerChatSender({}, singleRooms.main.runtime.repository) }] : []);
  if (!spaces.length) throw new Error("createApp needs rooms or spaces");
  const owner = spaces[0];
  const keys = accessKeys(config.accessToken, config.accessTokens, owner.id);
  // Team sessions are signed with a server secret (never sent to the browser).
  const sessionSecret = config.sessionSecret ?? (config.accessToken ? sessionCookieValue(`team:${config.accessToken}`) : randomUUID());
  const billing = billingDep ?? new BillingService({ store: new MemoryBillingStore() });
  const ctxFor = (s: Space) => ({ ...s, team: s.team ?? new TeamStore(s.id, s.rooms.main.runtime.repository, sessionSecret), history: new HistoryService(s.rooms.main.runtime.repository, s.rooms) });
  type SpaceCtx = ReturnType<typeof ctxFor>;
  const byId = new Map<string, SpaceCtx>(spaces.map((s) => [s.id, ctxFor(s)]));
  // Teams load once; auth waits for them so members are not logged out right after a restart.
  const teamsReady = Promise.all([...byId.values()].map((s) => s.team.init())).catch((e) => console.error("[novus] team load failed", e));
  /** A self-serve workspace's space, created at signup. */
  const addSpace = async (space: Space) => {
    const c = ctxFor(space);
    await c.team.init();
    byId.set(space.id, c);
    return c;
  };
  /** Founder session of a self-serve workspace: signed over its founder code hash. */
  const workspaceCookie = (id: string, codeHash: string) => `w.${id}.${createHmac("sha256", sessionSecret).update(`novus-ws-v1:${id}:${codeHash}`).digest("base64url")}`;

  /** Who is logged in and in which space (null: not logged in). */
  const whoIs = (req: Request): { space: SpaceCtx; principal: Principal } | null => {
    if (!keys.length) {
      const space = byId.get(owner.id)!;
      return { space, principal: { kind: "founder", spaceId: space.id } };
    }
    const key = authKey(req, keys);
    if (key) {
      // In single-space mode every key opens the owner's space.
      const space = spaceList ? byId.get(key.tenant) : byId.get(owner.id);
      return space ? { space, principal: { kind: "founder", spaceId: space.id } } : null;
    }
    const cookie = readCookie(req, AUTH_COOKIE);
    if (cookie?.startsWith("w.")) {
      const id = cookie.split(".")[1] ?? "";
      const ws = billing.workspace(id);
      const space = byId.get(id);
      if (ws?.founderCodeHash && space && safeEqual(cookie, workspaceCookie(id, ws.founderCodeHash))) return { space, principal: { kind: "founder", spaceId: id } };
      return null;
    }
    if (cookie?.startsWith("m.")) {
      const space = byId.get(cookie.split(".")[1] ?? "");
      const member = space?.team.memberFromCookie(cookie);
      if (space && member) return { space, principal: { kind: "member", spaceId: space.id, member } };
    }
    return null;
  };
  const ctx = (req: Request) => {
    const c = (req.res?.locals as { who?: ReturnType<typeof whoIs> } | undefined)?.who ?? whoIs(req);
    if (!c) throw new HttpError(401, "unauthorized");
    return c;
  };
  /** The space of the logged-in person. */
  const sp = (req: Request) => ctx(req).space;
  const principal = (req: Request) => ctx(req).principal;
  /** Refuse unless the logged-in person has this permission. */
  const need = (req: Request, perm: Permission) => {
    if (!can(principal(req), perm)) throw new HttpError(403, "forbidden");
  };
  /** The platform owner (the server's own APP_ACCESS_TOKEN): admin dashboards and config. */
  const isAdmin = (req: Request) => {
    const c = ctx(req);
    return c.principal.kind === "founder" && c.space.id === owner.id;
  };
  const adminOnly = (req: Request) => {
    if (!isAdmin(req)) throw new HttpError(403, "forbidden");
  };
  /**
   * Donor amounts (diamonds, gift counts) and the rooms where donors give are withheld from
   * customer spaces, for legal reasons: only the platform owner's space sees them.
   */
  const donorAmountsHidden = (req: Request) => sp(req).id !== owner.id;
  /** `?scope=platform`: the data of every space (rankings, donors). Only for the platform owner. */
  const platformScope = (req: Request) => {
    if (req.query.scope !== "platform") return false;
    adminOnly(req);
    return true;
  };
  const founderOnly = (req: Request) => {
    if (principal(req).kind !== "founder") throw new HttpError(403, "forbidden");
  };
  /** The requested room, if this person may see it (a member can be limited to some streamers). */
  const roomIn = (req: Request): Room => {
    const room = roomOf(sp(req).rooms, req);
    if (room.kind === "tiktok" && !canSeeAccount(principal(req), room.username)) throw new HttpError(404, "room_not_found");
    return room;
  };
  const visibleRooms = (req: Request) => {
    const p = principal(req);
    return sp(req).rooms.summaries().filter((r) => r.kind !== "tiktok" || canSeeAccount(p, r.username));
  };
  const snapshotOf = (room: Room, req: Request) => ({ ...room.runtime.snapshot(), room: room.id, rooms: visibleRooms(req), build });
  /** Adding or removing followed accounts: needs "manage_accounts" over every streamer. */
  const needAllAccounts = (req: Request) => {
    need(req, "manage_accounts");
    const p = principal(req);
    if (p.kind === "member" && p.member.accounts) throw new HttpError(403, "forbidden");
  };
  /** Which permission a settings change needs (the language alone is free). */
  const checkSettingsPatch = (req: Request, patch: Partial<Settings>) => {
    const keys = Object.keys(patch) as (keyof Settings)[];
    const accountKeys: (keyof Settings)[] = ["tiktokProfiles", "tiktokGroups", "tiktokUsername"];
    if (keys.some((k) => accountKeys.includes(k))) needAllAccounts(req);
    if (patch.tiktokManual) {
      need(req, "manage_accounts");
      // A member limited to some streamers may only switch the mode of those.
      const p = principal(req);
      if (p.kind === "member" && p.member.accounts) {
        const before = new Set(sp(req).rooms.settings.tiktokManual ?? []);
        const after = new Set(patch.tiktokManual.map((u) => u.toLowerCase()));
        const changed = [...new Set([...before, ...after])].filter((u) => before.has(u) !== after.has(u));
        if (changed.some((u) => !canSeeAccount(p, u))) throw new HttpError(403, "forbidden");
      }
    }
    if (patch.tiktokVideo) {
      need(req, "manage_accounts");
      const before = new Set(sp(req).rooms.settings.tiktokVideo ?? []);
      const after = new Set(patch.tiktokVideo.map((u) => u.toLowerCase()));
      const changed = [...new Set([...before, ...after])].filter((u) => before.has(u) !== after.has(u));
      const p = principal(req);
      if (p.kind === "member" && p.member.accounts && changed.some((u) => !canSeeAccount(p, u))) throw new HttpError(403, "forbidden");
      // Switching video on needs the video option (and a server able to record).
      if ([...after].some((u) => !before.has(u))) {
        if (!effective(req).entitlements.recording) throw planLimit("plan_video_option");
        if (!video?.ready) throw new HttpError(503, "video_unavailable");
      }
    }
    if (patch.tiktokGoals) {
      need(req, "manage_accounts");
      // A member limited to some streamers may only change the goals of those.
      const p = principal(req);
      const before = sp(req).rooms.settings.tiktokGoals ?? {};
      const changed = [...new Set([...Object.keys(before), ...Object.keys(patch.tiktokGoals)])].filter((u) => JSON.stringify(before[u] ?? null) !== JSON.stringify(patch.tiktokGoals![u] ?? null));
      if (changed.some((u) => !canSeeAccount(p, u))) throw new HttpError(403, "forbidden");
    }
    if (patch.tiktokTiers) {
      need(req, "manage_accounts");
      const p = principal(req);
      const before = sp(req).rooms.settings.tiktokTiers ?? {};
      const changed = [...new Set([...Object.keys(before), ...Object.keys(patch.tiktokTiers)])].filter((u) => JSON.stringify(before[u] ?? null) !== JSON.stringify(patch.tiktokTiers![u] ?? null));
      // The space-wide tiers ("*") are for those who see every streamer.
      if (changed.some((u) => (u === "*" ? p.kind === "member" && p.member.accounts !== null : !canSeeAccount(p, u)))) throw new HttpError(403, "forbidden");
    }
    if (keys.some((k) => k !== "language" && k !== "tiktokManual" && k !== "tiktokVideo" && k !== "tiktokGoals" && k !== "tiktokTiers" && !accountKeys.includes(k))) need(req, "settings");
  };
  /** A LIVE of the history, if this person may see its streamer (and it is within the plan's history window). */
  const historyDetail = async (req: Request, id: string) => {
    const detail = await sp(req).history.detail(id);
    if (!detail || !canSeeAccount(principal(req), detail.entry.account)) return null;
    if (detail.entry.startedAt < historyCutoff(req)) throw planLimit("history_retention");
    return detail;
  };
  const setAuthCookie = (res: Response, value: string) =>
    res.cookie(AUTH_COOKIE, value, { httpOnly: true, sameSite: "strict", secure: config.production, maxAge: 30 * 24 * 3600 * 1000, path: "/" });
  const billingError = (e: unknown) => (e instanceof BillingError ? new HttpError(e.status, e.code) : e);
  /** 402 with the reason, so the app can show the right upgrade prompt. */
  const planLimit = (code: string) => new HttpError(402, code);
  const effective = (req: Request) => billing.effective(sp(req).id);
  /** Adding followed accounts beyond the plan's creator limit is refused (existing ones are kept). */
  const checkCreatorCount = (req: Request, next: number) => {
    const current = sp(req).rooms.settings.tiktokProfiles?.length ?? 0;
    if (next > current && next > effective(req).entitlements.creator_limit) throw planLimit(effective(req).access === "restricted" ? "workspace_restricted" : "plan_limit_creators");
  };
  /** An export (PDF, CSV, conversation): counted against the plan's monthly allowance. */
  const useExport = (req: Request) => {
    if (!billing.allowed(sp(req).id, "export")) throw planLimit("plan_limit_exports");
    billing.meterAdd(sp(req).id, "exports");
  };
  /** LIVEs older than the plan's history window are kept but not shown. */
  const historyCutoff = (req: Request) => Date.now() - effective(req).entitlements.history_retention_days * 24 * 3600 * 1000;
  const requestOrigin = (req: Request) => config.publicUrl ?? `${config.production ? "https" : req.protocol}://${req.get("host")}`;
  const teamError = (e: unknown) => (e instanceof TeamError ? new HttpError(e.status, e.code) : e);
  // The token-protected connector ingestion and /health belong to the owner's main room.
  const { runtime, tiktok } = owner.rooms.main;
  /** OAuth redirect back to this app: PUBLIC_URL when set, else the request's own origin. */
  const oauthRedirect = (req: Request) => {
    const origin = config.publicUrl ?? `${config.production ? "https" : req.protocol}://${req.get("host")}`;
    return `${origin}/api/chat-sender/callback`;
  };
  const chatError = (e: unknown) => (e instanceof ChatSendError ? new HttpError(e.status, e.code) : e);
  const timeZone = config.reportTimeZone ?? "Europe/Paris";
  let logo: Buffer | null | undefined;
  const reportLogo = () => {
    if (logo === undefined) {
      const file = join(resolve(config.webDir), "icons", "icon-192.png");
      logo = existsSync(file) ? readFileSync(file) : null;
    }
    return logo ?? undefined;
  };
  /** Language of an export: `?lang=` from the app, else the saved setting. */
  const langOf = (req: Request): "en" | "fr" => (req.query.lang === "fr" || req.query.lang === "en" ? req.query.lang : sp(req).rooms.settings.language);
  /**
   * Exports with `?translate=1`: each message also in the export's language (`?lang=`), for the
   * first EXPORT_TRANSLATE_MAX messages (the plan's AI allowance applies).
   */
  const EXPORT_TRANSLATE_MAX = 3000;
  const withTranslation = async (req: Request, lines: ChatLine[]): Promise<ChatLine[]> => {
    const tr = sp(req).translator;
    if (req.query.translate !== "1" || !tr?.available()) return lines;
    const head = lines.slice(0, EXPORT_TRANSLATE_MAX);
    const out = await tr.translate(head.map((l) => l.text), langOf(req)).catch(() => head.map((l) => l.text));
    const same = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();
    return lines.map((l, i) => (i < head.length && out[i] && !same(out[i], l.text) ? { ...l, translation: out[i] } : l));
  };
  /** ASCII file name from a LIVE title and its start date. */
  const fileName = (title: string, startedAt: number, ext: string) => {
    const slug = title.normalize("NFKD").replace(/[^\w.-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || "live";
    return `novus-live-${slug}-${new Date(startedAt).toISOString().slice(0, 10)}.${ext}`;
  };
  const app = express();
  app.disable("x-powered-by");
  if (config.trustProxy) app.set("trust proxy", 1);
  // LIVE videos are played straight from Supabase storage (signed links).
  const storageOrigin = (() => {
    try {
      return config.supabaseUrl ? [new URL(config.supabaseUrl).origin] : [];
    } catch {
      return [];
    }
  })();
  app.use(securityHeaders(storageOrigin));

  // Stripe webhooks need the raw body for signature verification (before any JSON parser).
  app.post("/api/billing/webhook", express.raw({ type: "*/*", limit: "1mb" }), (req, res) => {
    billing
      .handleWebhook(req.body as Buffer, req.headers["stripe-signature"] as string | undefined)
      .then((r) => res.json({ received: true, duplicate: r.duplicate }))
      .catch((e) => {
        if (e instanceof BillingError) return res.status(e.status).json({ error: e.code });
        console.error("[billing] webhook failed", e);
        res.status(500).json({ error: "webhook_failed" });
      });
  });

  const api = express.Router();
  api.use(rateLimit("api", config.apiRateLimitPerMinute));
  api.use(requireJson);
  api.use(express.json({ limit: "64kb", strict: true }));

  // ---------------------------------------------------------------- public
  api.get("/health", h(() => ({ ok: true, build, session: runtime.session?.status ?? "idle", ai: runtime.aiQueue.status().state })));

  api.get(
    "/auth/status",
    h(async (req) => {
      await teamsReady;
      return { required: keys.length > 0, authenticated: Boolean(whoIs(req)) };
    }),
  );

  api.post(
    "/auth/login",
    rateLimit("login", 10),
    h(async (req, res) => {
      const { key } = parse(loginSchema, req.body);
      if (!keys.length) return { ok: true };
      await teamsReady;
      const matched = matchKey(key, keys);
      // A founder's code (server or self-serve workspace), or a team member's own code.
      let value = matched ? sessionCookieValue(matched.key) : undefined;
      if (!value) {
        const ws = billing.findByFounderCode(key);
        if (ws?.founderCodeHash && byId.has(ws.id)) value = workspaceCookie(ws.id, ws.founderCodeHash);
      }
      if (!value) {
        for (const s of byId.values()) {
          const member = s.team.findByCode(key);
          if (member) value = s.team.cookieFor(member);
        }
      }
      if (!value) throw new HttpError(401, "invalid_key");
      res.cookie(AUTH_COOKIE, value, {
        httpOnly: true,
        sameSite: "strict",
        secure: config.production,
        maxAge: 30 * 24 * 3600 * 1000,
        path: "/",
      });
      return { ok: true };
    }),
  );

  // Lost founder code: a one-time link by e-mail (when configured), else the support contact.
  api.post(
    "/auth/recover",
    rateLimit("recover", 3),
    h(async (req) => {
      const { email, lang: asked } = parse(recoverSchema, req.body);
      if (!mailer.enabled) return { email: false, support: config.supportEmail ?? null };
      const origin = requestOrigin(req);
      const lang = asked ?? (req.get("accept-language")?.toLowerCase().startsWith("fr") ? "fr" : "en");
      // Same answer whether or not the e-mail has a workspace; sending happens in the background.
      void billing
        .startRecovery(email)
        .then((found) =>
          Promise.all(found.map(({ workspace, token }) => mailer.send({ to: email, ...recoveryMail({ lang, workspace: workspace.name, link: `${origin}/recover#${token}` }) }))),
        )
        .catch((e) => console.warn(`[auth] recovery e-mail failed: ${e instanceof Error ? e.message : e}`));
      return { email: true, support: config.supportEmail ?? null };
    }),
  );
  api.post(
    "/auth/recover/complete",
    rateLimit("recover-complete", 10),
    h(async (req, res) => {
      const { token } = parse(recoverCompleteSchema, req.body);
      let done;
      try {
        done = await billing.completeRecovery(token);
      } catch (e) {
        throw billingError(e);
      }
      if (byId.has(done.workspace.id)) setAuthCookie(res, workspaceCookie(done.workspace.id, done.workspace.founderCodeHash!));
      return { code: done.code, name: done.workspace.name };
    }),
  );

  api.post(
    "/auth/logout",
    h((_req, res) => {
      res.clearCookie(AUTH_COOKIE, { path: "/" });
      return { ok: true };
    }),
  );

  // OAuth return from Euler/TikTok. Public on purpose: the browser comes back from another
  // site, so the SameSite=Strict login cookie is absent. It is protected by the one-time,
  // unguessable `state` that only an authenticated /chat-sender/connect call can create.
  api.get("/chat-sender/callback", rateLimit("oauth", 20), async (req, res) => {
    const code = typeof req.query.code === "string" ? req.query.code.slice(0, 2000) : "";
    const state = typeof req.query.state === "string" ? req.query.state.slice(0, 200) : "";
    let result = "connected";
    if (!code || !state) result = typeof req.query.error === "string" ? "denied" : "failed";
    else {
      try {
        // The one-time state tells which space started this connection.
        const space = spaces.find((x) => x.chat.hasState(state));
        if (!space) throw new ChatSendError("chat_session_expired", 400);
        await space.chat.complete(code, state);
      } catch (e) {
        console.warn(`[chat] OAuth callback failed: ${e instanceof Error ? e.message : e}`);
        result = e instanceof ChatSendError && e.code === "chat_session_expired" ? "expired" : "failed";
      }
    }
    res.setHeader("Cache-Control", "no-store");
    res.redirect(303, `/?chat=${result}`);
  });

  // ---------------------------------------------------------------- public billing (pricing page, signup)
  api.get("/billing/plans", h(() => billing.publicPricing()));
  api.post(
    "/billing/track",
    rateLimit("track", 120),
    h((req) => {
      const ev = parse(trackSchema, req.body);
      billing.track({ ...ev, workspaceId: whoIs(req)?.space.id });
      return { ok: true };
    }),
  );
  api.post(
    "/billing/signup",
    rateLimit("signup", 3),
    h(async (req, res) => {
      const input = parse(signupSchema, req.body);
      if (!provisionSpace || !billing.stripeEnabled) throw new HttpError(503, "billing_not_configured");
      if (input.founding && !(input.plan === "agency" && input.cycle === "month" && billing.foundingAvailable())) throw new HttpError(409, "founding_sold_out");
      let created;
      try {
        created = await billing.signup({ name: input.name, email: input.email, plan: input.plan });
      } catch (e) {
        throw billingError(e);
      }
      await addSpace(await provisionSpace(created.workspace.id));
      // Logged in right away as the founder; the code is shown once so they can log in elsewhere.
      res.cookie(AUTH_COOKIE, workspaceCookie(created.workspace.id, created.workspace.founderCodeHash!), { httpOnly: true, sameSite: "strict", secure: config.production, maxAge: 30 * 24 * 3600 * 1000, path: "/" });
      let url: string | undefined;
      try {
        url = (await billing.startCheckout(created.workspace.id, { plan: input.plan, cycle: input.cycle, founding: input.founding, origin: requestOrigin(req), source: input.source, anonId: input.anonId })).url;
      } catch (e) {
        throw billingError(e);
      }
      return { workspaceId: created.workspace.id, code: created.code, checkoutUrl: url };
    }),
  );
  api.post(
    "/billing/lead",
    rateLimit("lead", 3),
    h((req) => {
      const lead = parse(leadSchema, req.body);
      console.log(`[billing] enterprise lead from ${lead.company} (${lead.creators} creators)`);
      void billing.recordLead(lead);
      return { ok: true };
    }),
  );

  // ---------------------------------------------------------------- connector ingestion (token-protected)
  const ingest = express.Router();
  ingest.use(rateLimit("ingest", config.ingestRateLimitPerMinute));
  ingest.use((req, _res, next) => {
    if (!config.ingestToken) return next(new HttpError(503, "ingest_disabled"));
    const auth = req.headers.authorization ?? "";
    const token = auth.startsWith("Bearer ") ? auth.slice(7) : "";
    if (!token || !safeEqual(token, config.ingestToken)) return next(new HttpError(401, "invalid_ingest_token"));
    next();
  });
  ingest.post(
    "/events",
    h(async (req) => {
      const platformHeader = String(req.headers["x-novus-platform"] ?? "tiktok");
      const platform = platformHeader === "external" ? "external" : "tiktok";
      let body;
      try {
        body = parse(ingestBatchSchema, req.body);
      } catch (err) {
        if (platform === "tiktok") tiktok.fail("Connector sent invalid events");
        throw err;
      }
      const now = Date.now();
      const events = body.events.map((e) => ({
        ...e,
        id: e.id ? `${platform}:${e.id}` : `${platform}:${randomUUID()}`,
        // Never trust far-future/past timestamps from a connector.
        timestamp: e.timestamp && Math.abs(e.timestamp - now) < 10 * 60_000 ? e.timestamp : now,
      })) as unknown as LiveEvent[];
      const accepted = await runtime.ingestExternal(events, platform);
      return { accepted };
    }),
  );
  ingest.post(
    "/heartbeat",
    h(() => {
      tiktok.noteHeartbeat();
      return { ok: true, state: tiktok.state() };
    }),
  );
  api.use("/ingest", ingest);

  // ---------------------------------------------------------------- authenticated app API
  api.use((req, res, next) => {
    void teamsReady.then(() => {
      const who = whoIs(req);
      if (!who) return next(new HttpError(401, "unauthorized"));
      res.locals.who = who;
      next();
    });
  });

  // ---------------------------------------------------------------- who am I & team
  api.get(
    "/auth/me",
    h((req): Me => {
      const p = principal(req);
      return p.kind === "founder"
        ? { kind: "founder", teamEnabled: keys.length > 0, permissions: [...PERMISSIONS], accounts: null, admin: isAdmin(req) }
        : { kind: "member", teamEnabled: true, member: p.member, permissions: p.member.permissions, accounts: p.member.accounts };
    }),
  );
  const needTeam = (req: Request) => {
    if (!keys.length) throw new HttpError(409, "team_requires_access_code");
    need(req, "team");
  };
  api.get(
    "/team",
    h((req) => {
      needTeam(req);
      return { members: sp(req).team.list() };
    }),
  );
  api.post(
    "/team",
    h(async (req) => {
      needTeam(req);
      const input = parse(memberCreateSchema, req.body);
      const seats = sp(req).team.list().filter((m) => !m.disabled).length;
      if (seats >= effective(req).entitlements.team_seat_limit) throw planLimit("plan_limit_seats");
      try {
        return await sp(req).team.create(principal(req), input as MemberInput);
      } catch (e) {
        throw teamError(e);
      }
    }),
  );
  api.patch(
    "/team/:id",
    h(async (req) => {
      needTeam(req);
      const patch = parse(memberUpdateSchema, req.body);
      try {
        return { member: await sp(req).team.update(principal(req), param(req, "id"), patch as Partial<MemberInput>) };
      } catch (e) {
        throw teamError(e);
      }
    }),
  );
  api.post(
    "/team/:id/code",
    h(async (req) => {
      needTeam(req);
      try {
        return await sp(req).team.regenerate(principal(req), param(req, "id"));
      } catch (e) {
        throw teamError(e);
      }
    }),
  );
  api.delete(
    "/team/:id",
    h(async (req) => {
      needTeam(req);
      try {
        await sp(req).team.remove(principal(req), param(req, "id"));
        return { ok: true };
      } catch (e) {
        throw teamError(e);
      }
    }),
  );

  // ---------------------------------------------------------------- billing (customer)
  api.get(
    "/billing/me",
    h((req) => {
      const space = sp(req);
      const p = principal(req);
      return billing.me(space.id, { creators: space.rooms.settings.tiktokProfiles?.length ?? 0, seats: space.team.list().filter((m) => !m.disabled).length, isFounder: p.kind === "founder" });
    }),
  );
  api.put(
    "/billing/profile",
    h(async (req) => {
      founderOnly(req);
      const { name } = parse(profileSchema, req.body);
      try {
        await billing.rename(sp(req).id, name);
      } catch (e) {
        throw billingError(e);
      }
      return { ok: true };
    }),
  );
  // The founder changes their own code: other devices are logged out, this one stays in.
  api.post(
    "/billing/founder-code",
    h(async (req, res) => {
      founderOnly(req);
      let done;
      try {
        done = await billing.resetFounderCode(sp(req).id, "founder");
      } catch (e) {
        throw billingError(e);
      }
      setAuthCookie(res, workspaceCookie(done.workspace.id, done.workspace.founderCodeHash!));
      return { code: done.code };
    }),
  );
  api.post(
    "/billing/checkout",
    h(async (req) => {
      founderOnly(req);
      const input = parse(checkoutSchema, req.body);
      try {
        return await billing.startCheckout(sp(req).id, { ...input, origin: requestOrigin(req) });
      } catch (e) {
        throw billingError(e);
      }
    }),
  );
  api.post(
    "/billing/portal",
    h(async (req) => {
      founderOnly(req);
      try {
        return await billing.portal(sp(req).id, `${requestOrigin(req)}/?view=billing`);
      } catch (e) {
        throw billingError(e);
      }
    }),
  );
  api.post(
    "/billing/change-plan",
    h(async (req) => {
      founderOnly(req);
      const { plan, cycle } = parse(changePlanSchema, req.body);
      try {
        await billing.changePlan(sp(req).id, plan, cycle);
      } catch (e) {
        throw billingError(e);
      }
      return { ok: true };
    }),
  );

  // Video option: add, change (pack) or remove (null) — Stripe prorates, its webhook activates it.
  api.post(
    "/billing/video",
    h(async (req) => {
      founderOnly(req);
      const { pack } = parse(videoPackSchema, req.body);
      try {
        await billing.setVideoPack(sp(req).id, pack);
      } catch (e) {
        throw billingError(e);
      }
      return { ok: true };
    }),
  );

  // ---------------------------------------------------------------- admin (platform owner only)
  api.get(
    "/admin/overview",
    h(async (req) => {
      adminOnly(req);
      const sizes = (id: string) => {
        const s = byId.get(id);
        return { creators: s?.rooms.settings.tiktokProfiles?.length ?? 0, seats: s?.team.list().filter((m) => !m.disabled).length ?? 0 };
      };
      // AI cost: scale the metered estimate to the real Anthropic bill when it is connected.
      const estimate = workspaceEconomics(billing, sizes).reduce((sum, w) => sum + w.costs.ai, 0);
      const ai = aiCostSummary(billing, estimate, await aiCost.status());
      const economics = workspaceEconomics(billing, sizes, Date.now(), ai.factor);
      const events = await billing.events(Date.now() - 200 * 24 * 3600 * 1000);
      return {
        metrics: saasMetrics(billing, economics, events, Date.now(), ai.summary),
        workspaces: economics,
        funnel: funnel(billing, events.filter((e) => e.at >= Date.now() - 30 * 24 * 3600 * 1000)),
        leads: events.filter((e) => e.type === "enterprise_lead_detail").slice(-50).reverse().map((e) => ({ at: e.at, ...e.meta })),
        stripe: billing.stripeEnabled,
      };
    }),
  );
  // A customer lost their code and could not recover it by e-mail: the admin checks who
  // they are, then hands them this new code (shown once).
  api.post(
    "/admin/workspaces/:id/reset-code",
    h(async (req) => {
      adminOnly(req);
      try {
        return { code: (await billing.resetFounderCode(String(req.params.id), "admin")).code };
      } catch (e) {
        throw billingError(e);
      }
    }),
  );
  // Give a video pack to a space without billing it (e.g. a tester or a customer promised video).
  api.post(
    "/admin/workspaces/:id/video",
    h(async (req) => {
      adminOnly(req);
      const { pack } = parse(videoPackSchema, req.body);
      try {
        await billing.grantVideoPack(String(req.params.id), pack);
      } catch (e) {
        throw billingError(e);
      }
      return { ok: true };
    }),
  );
  api.get(
    "/admin/config",
    h((req) => {
      adminOnly(req);
      return billing.config;
    }),
  );
  api.put(
    "/admin/config",
    h(async (req) => {
      adminOnly(req);
      const patch = parse(adminConfigSchema, req.body);
      return billing.updateConfig(patch);
    }),
  );

  api.get("/state", h((req) => snapshotOf(roomIn(req), req)));

  api.get("/stream", (req, res, next) => {
    try {
      const room = roomIn(req);
      room.hub.addClient(res, snapshotOf(room, req));
    } catch (err) {
      next(err);
    }
  });

  api.post(
    "/demo/start",
    h(async (req) => {
      const { speed } = parse(demoStartSchema, req.body);
      const session = await mainOnly(roomIn(req)).runtime.startDemo((speed ?? 1) as DemoSpeed);
      return { session };
    }),
  );
  api.post(
    "/demo/speed",
    h((req) => {
      const { speed } = parse(demoSpeedSchema, req.body);
      mainOnly(roomIn(req)).runtime.setDemoSpeed(speed as DemoSpeed);
      return { ok: true };
    }),
  );
  api.post(
    "/session/end",
    h(async (req) => {
      need(req, roomIn(req).kind === "tiktok" ? "manage_accounts" : "moderate");
      const { runtime } = roomIn(req);
      const report = await runtime.endSession();
      return { session: runtime.session, report };
    }),
  );

  api.get(
    "/alerts",
    h((req) => ({ alerts: roomIn(req).runtime.sortedAlerts() })),
  );
  api.post(
    "/alerts/:id/action",
    h(async (req) => {
      need(req, "moderate");
      const { runtime } = roomIn(req);
      const { action, note, muteSeconds } = parse(actionRequestSchema, req.body);
      const out = await runtime.actOnAlert(param(req, "id"), action as ActionType, note, muteSeconds);
      if (!out) throw new HttpError(404, "alert_not_found");
      return out;
    }),
  );
  api.post(
    "/actions/:id/confirm",
    h((req) => {
      need(req, "moderate");
      const record = roomIn(req).runtime.confirmManualAction(param(req, "id"));
      if (!record) throw new HttpError(404, "manual_action_not_found");
      return { record };
    }),
  );

  // ---------------------------------------------------------------- "Send in chat" (Euler OAuth, one tap per message)
  api.get(
    "/chat-sender",
    h(async (req) => {
      const status = await sp(req).chat.status();
      // Only the platform owner's account runs the bulk LIVE check.
      if (sp(req).id !== OWNER_TENANT) delete status.bulkLiveCheck;
      return status;
    }),
  );
  api.post(
    "/chat-sender/connect",
    h((req) => {
      founderOnly(req);
      try {
        return { url: sp(req).chat.authorizeUrl(oauthRedirect(req)).url };
      } catch (e) {
        throw chatError(e);
      }
    }),
  );
  api.post(
    "/chat-sender/disconnect",
    h(async (req) => {
      founderOnly(req);
      const { chat } = sp(req);
      await chat.disconnect();
      return chat.status();
    }),
  );
  api.post(
    "/actions/:id/send-chat",
    rateLimit("chat", 30),
    h(async (req) => {
      need(req, "send_chat");
      const room = roomIn(req);
      const { text } = parse(sendChatSchema, req.body);
      const id = param(req, "id");
      if (!room.runtime.manualAction(id)) throw new HttpError(404, "manual_action_not_found");
      const roomId = room.liveRoomId?.();
      if (!roomId) throw new HttpError(409, "chat_not_live");
      try {
        await sp(req).chat.send(roomId, text);
        billing.meterAdd(sp(req).id, "chat_messages_sent");
      } catch (e) {
        throw chatError(e);
      }
      return { record: room.runtime.markSentToChat(id) };
    }),
  );

  // Turn the LIVE's comments off (raid) or back on, as the connected moderator account.
  api.post(
    "/live/comments",
    rateLimit("chat", 30),
    h(async (req) => {
      need(req, "moderate");
      const room = roomIn(req);
      const { enabled } = parse(commentsToggleSchema, req.body);
      const roomId = room.liveRoomId?.();
      if (!roomId) throw new HttpError(409, "chat_not_live");
      try {
        await sp(req).chat.setComments(roomId, enabled);
      } catch (e) {
        throw chatError(e);
      }
      return { enabled };
    }),
  );

  api.get(
    "/viewers",
    h((req) => {
      const q = typeof req.query.q === "string" ? req.query.q.slice(0, 64) : undefined;
      const sort = ["risk", "messages", "recent"].includes(String(req.query.sort)) ? (req.query.sort as "risk") : "risk";
      const filter = ["trusted", "watchlist", "ignored", "flagged", "all"].includes(String(req.query.filter)) ? (req.query.filter as "all") : "all";
      return { viewers: roomIn(req).runtime.viewerList({ q, sort, filter }) };
    }),
  );
  api.get(
    "/viewers/:id",
    h((req) => {
      const { runtime } = roomIn(req);
      const id = param(req, "id");
      const profile = runtime.viewerProfile(id);
      if (!profile) throw new HttpError(404, "viewer_not_found");
      return { profile, alerts: runtime.viewerAlerts(id) };
    }),
  );
  api.post(
    "/viewers/:id/flag",
    h(async (req) => {
      need(req, "moderate");
      const { flag } = parse(flagRequestSchema, req.body);
      const profile = await roomIn(req).runtime.setViewerFlag(param(req, "id"), flag as ViewerFlag | null);
      if (!profile) throw new HttpError(404, "viewer_not_found");
      return { profile };
    }),
  );
  api.post(
    "/viewers/:id/action",
    h(async (req) => {
      need(req, "moderate");
      const { runtime } = roomIn(req);
      const { action, note, muteSeconds } = parse(actionRequestSchema, req.body);
      const record = await runtime.actOnViewer(param(req, "id"), action as ActionType, note, muteSeconds);
      if (!record) throw new HttpError(404, "viewer_not_found");
      return { record, profile: runtime.viewerProfile(param(req, "id")) };
    }),
  );

  // ---------------------------------------------------------------- push notifications
  /** A device belongs to whoever turned notifications on: the founder or one team member. */
  const pushOwner = (req: Request): PushOwner => {
    const p = principal(req);
    return p.kind === "founder" ? { kind: "founder" } : { kind: "member", id: p.member.id };
  };
  const needPush = () => {
    if (!push?.publicKey) throw new HttpError(503, "push_unavailable");
    return push;
  };
  // Members only get what they may see: their own streamers, alerts only with "moderate".
  push?.setAudience((spaceId, owner, msg) => {
    if (owner.kind === "founder") return true;
    const member = byId.get(spaceId)?.team.get(owner.id);
    if (!member || member.disabled) return false;
    const p: Principal = { kind: "member", spaceId, member };
    if (msg.kind === "alerts" && !can(p, "moderate")) return false;
    return canSeeAccount(p, msg.account);
  });
  api.get("/push/config", h(() => ({ publicKey: push?.publicKey ?? null, native: Boolean(push?.nativeEnabled) })));
  /** The native iPhone app registers its APNs device token. */
  api.post(
    "/push/native-subscribe",
    rateLimit("push", 20),
    h(async (req) => {
      const { token, prefs } = parse(pushNativeSubscribeSchema, req.body);
      if (!push?.nativeEnabled) throw new HttpError(503, "push_unavailable");
      const entry = await push.subscribeNative(sp(req).id, pushOwner(req), token, prefs ?? DEFAULT_PREFS);
      return { subscribed: true, prefs: entry.prefs, endpoint: entry.endpoint };
    }),
  );
  api.post(
    "/push/subscribe",
    rateLimit("push", 20),
    h(async (req) => {
      const { subscription, prefs } = parse(pushSubscribeSchema, req.body);
      const entry = await needPush().subscribe(sp(req).id, pushOwner(req), subscription, prefs ?? DEFAULT_PREFS);
      return { subscribed: true, prefs: entry.prefs };
    }),
  );
  api.post(
    "/push/status",
    h(async (req) => {
      const { endpoint } = parse(pushEndpointSchema, req.body);
      const found = await needPush().find(sp(req).id, endpoint);
      return { subscribed: Boolean(found), prefs: found?.prefs ?? DEFAULT_PREFS };
    }),
  );
  api.put(
    "/push/prefs",
    h(async (req) => {
      const { endpoint, prefs } = parse(pushPrefsUpdateSchema, req.body);
      if (!(await needPush().setPrefs(sp(req).id, endpoint, prefs))) throw new HttpError(404, "push_not_subscribed");
      return { prefs };
    }),
  );
  api.post(
    "/push/unsubscribe",
    h(async (req) => {
      const { endpoint } = parse(pushEndpointSchema, req.body);
      await needPush().unsubscribe(sp(req).id, endpoint);
      return { subscribed: false };
    }),
  );
  api.post(
    "/push/test",
    rateLimit("push-test", 5),
    h(async (req) => {
      const { endpoint } = parse(pushEndpointSchema, req.body);
      if (!(await needPush().sendTo(sp(req).id, endpoint, testMessage(sp(req).rooms.settings.language)))) throw new HttpError(502, "push_failed");
      return { sent: true };
    }),
  );

  api.get("/assistant/pulse", h((req) => roomIn(req).runtime.pulse()));
  api.get(
    "/assistant/coach",
    h((req) => ({ tips: roomIn(req).runtime.coach(req.query.lang === "en" || req.query.lang === "fr" ? req.query.lang : sp(req).rooms.settings.language) })),
  );
  /** Runs one AI copilot call; the plan's AI allowance and provider errors become clear codes. */
  const copilotCall = async (req: Request, run: () => Promise<string>) => {
    if (!billing.allowed(sp(req).id, "ai")) throw planLimit("plan_limit_ai");
    try {
      return { text: await run() };
    } catch (e) {
      const code = e instanceof Error ? e.message : "";
      if (code === "ai_unavailable") throw new HttpError(503, "ai_unavailable");
      if (code === "question_not_found" || code === "viewer_not_found") throw new HttpError(404, code);
      console.warn(`[copilot] ${code}`);
      // The Anthropic account behind the server has no credit left: say so instead of "try again".
      if (/credit balance is too low/i.test(code)) throw new HttpError(503, "ai_no_credit");
      throw new HttpError(502, "ai_failed");
    }
  };
  // French / English translation of chat messages (counted in the plan's AI allowance; cached).
  const translateSchema = z.object({ texts: z.array(z.string().max(500)).max(60), target: z.enum(["en", "fr"]) });
  api.post(
    "/translate",
    rateLimit("translate", 60),
    h(async (req) => {
      const { texts, target } = parse(translateSchema, req.body);
      const tr = sp(req).translator;
      if (!tr?.available()) return { translations: texts, available: false };
      try {
        return { translations: await tr.translate(texts, target), available: true };
      } catch {
        return { translations: texts, available: false };
      }
    }),
  );
  api.post(
    "/assistant/ask",
    rateLimit("copilot", 20),
    h(async (req) => {
      const { question, history, lang } = parse(copilotAskSchema, req.body);
      return copilotCall(req, () => roomIn(req).runtime.askCopilot(question, history, lang ?? sp(req).rooms.settings.language));
    }),
  );
  api.post(
    "/assistant/draft",
    rateLimit("copilot", 20),
    h(async (req) => {
      const { kind, questionId, viewerId, lang } = parse(copilotReplySchema, req.body);
      return copilotCall(req, () => roomIn(req).runtime.draftChatMessage({ kind, questionId, viewerId }, lang ?? sp(req).rooms.settings.language));
    }),
  );
  // Post a copilot message in the LIVE chat with the connected TikTok account.
  api.post(
    "/assistant/send-chat",
    rateLimit("chat", 30),
    h(async (req) => {
      need(req, "send_chat");
      const room = roomIn(req);
      const { text } = parse(copilotSendSchema, req.body);
      const roomId = room.liveRoomId?.();
      if (!roomId) throw new HttpError(409, "chat_not_live");
      try {
        await sp(req).chat.send(roomId, text);
        billing.meterAdd(sp(req).id, "chat_messages_sent");
      } catch (e) {
        throw chatError(e);
      }
      return { ok: true };
    }),
  );
  api.post(
    "/assistant/catchup",
    h(async (req) => {
      const { runtime } = roomIn(req);
      const { since, lang } = parse(catchUpRequestSchema, req.body);
      const fallback = runtime.session?.startedAt ?? Date.now() - 10 * 60_000;
      return runtime.catchUp(since ?? fallback, lang ?? sp(req).rooms.settings.language);
    }),
  );
  api.post(
    "/assistant/questions/:id/answered",
    h((req) => {
      need(req, "moderate");
      const answered = req.body?.answered !== false;
      if (!roomIn(req).runtime.markQuestionAnswered(param(req, "id"), answered)) throw new HttpError(404, "question_not_found");
      return { ok: true };
    }),
  );

  api.get("/analytics", h((req) => roomIn(req).runtime.analyticsSummary()));
  api.get("/report", h((req) => roomIn(req).runtime.report()));

  api.get("/settings", h((req) => sp(req).rooms.settings));
  api.put(
    "/settings",
    h(async (req) => {
      const patch = parse(settingsPatchSchema, req.body) as Partial<Settings>;
      checkSettingsPatch(req, patch);
      if (patch.tiktokProfiles) checkCreatorCount(req, patch.tiktokProfiles.length);
      return sp(req).rooms.updateSettings(patch);
    }),
  );

  api.get("/rooms", h((req) => ({ rooms: visibleRooms(req) })));
  // Start / stop recording the LIVE of a followed account (manual mode, or stopping early).
  api.post(
    "/rooms/recording",
    h(async (req) => {
      need(req, "manage_accounts");
      const { action } = parse(recordingSchema, req.body);
      const { rooms } = sp(req);
      const room = roomIn(req);
      if (!room.setRecording) throw new HttpError(409, "not_a_followed_account");
      try {
        await room.setRecording(action === "start");
      } catch (e) {
        if (e instanceof RecordingError) throw new HttpError(409, e.message);
        throw e;
      }
      rooms.broadcastSummaries(true);
      return { session: room.runtime.session, rooms: rooms.summaries() };
    }),
  );

  // ---------------------------------------------------------------- stats insights & "make the numbers talk"
  /** The account's previous LIVEs for comparisons (only for people allowed to see the history). */
  const pastLives = async (req: Request, room: Room) => (can(principal(req), "history") ? (await sp(req).history.list(20, room)).filter((e) => e.startedAt >= historyCutoff(req)) : []);
  /** Summary + insights of the current LIVE of the room, or of one LIVE of the history. */
  // ---------------------------------------------------------------- LIVE safety events
  /** Safety events of the room's current LIVE (live), or of a past one the member may see. */
  const safetyFor = async (req: Request, sessionId?: string): Promise<LiveSafetyEvent[]> => {
    const room = roomIn(req);
    if (!sessionId || sessionId === room.runtime.session?.id) return room.runtime.safetyEvents();
    need(req, "history");
    if (!(await historyDetail(req, sessionId))) throw new HttpError(404, "session_not_found");
    return sp(req).history.safety(sessionId);
  };
  api.get("/safety", h(async (req) => ({ events: await safetyFor(req) })));
  api.get("/history/:id/safety", h(async (req) => ({ events: await safetyFor(req, param(req, "id")) })));
  api.post(
    "/safety/:eventId/analysis",
    h(async (req) => {
      const body = z.object({ sessionId: z.string().max(80).optional(), lang: z.enum(["en", "fr"]).optional() }).parse(req.body ?? {});
      const room = roomIn(req);
      const live = !body.sessionId || body.sessionId === room.runtime.session?.id;
      if (live) need(req, "moderate");
      const ev = (await safetyFor(req, body.sessionId)).find((e) => e.id === param(req, "eventId"));
      if (!ev) throw new HttpError(404, "not_found");
      if (ev.analysis) return { event: ev };
      let updated: LiveSafetyEvent | null = null;
      await copilotCall(req, async () => {
        updated = live ? await room.runtime.analyzeSafety(ev.id, body.lang) : await room.runtime.analyzeStoredSafety(ev, body.lang);
        return updated.analysis?.text ?? "";
      });
      return { event: updated };
    }),
  );
  /** Safety totals over the room's LIVEs (those captured since safety events exist). */
  api.get(
    "/safety/summary",
    h(async (req) => {
      need(req, "history");
      const cutoff = historyCutoff(req);
      const days = Number(req.query.days);
      const since = Math.max(cutoff, days > 0 && days <= 3650 ? Date.now() - days * 24 * 3600 * 1000 : 0);
      const entries = (await sp(req).history.list(200, roomIn(req))).filter((e) => e.safety && e.startedAt >= since);
      const sum = (k: keyof SafetyCounts) => entries.reduce((s, e) => s + (e.safety?.[k] ?? 0), 0);
      const hours = entries.reduce((s, e) => s + e.durationMs, 0) / 3_600_000;
      const total = sum("total");
      return {
        lives: entries.length,
        totals: { total, warnings: sum("warnings"), restrictions: sum("restrictions"), critical: sum("critical") },
        perLive: entries.length ? Math.round((total / entries.length) * 100) / 100 : null,
        perHour: hours >= 0.1 ? Math.round((total / hours) * 100) / 100 : null,
      };
    }),
  );

  const statsFor = async (req: Request, sessionId?: string) => {
    const room = roomIn(req);
    if (!sessionId || sessionId === room.runtime.session?.id) {
      const summary = room.runtime.analyticsSummary();
      return { summary, insights: deriveInsights(summary, await pastLives(req, room)) };
    }
    need(req, "history");
    const detail = await historyDetail(req, sessionId);
    if (!detail) throw new HttpError(404, "session_not_found");
    const account = detail.entry.account;
    const scope: Room = account ? ({ ...room, kind: "tiktok", username: account } as Room) : room;
    return { summary: detail.analytics, insights: deriveInsights(detail.analytics, await pastLives(req, scope)) };
  };
  api.get("/analytics/insights", h(async (req) => (await statsFor(req)).insights));
  api.get("/history/:id/insights", h(async (req) => (await statsFor(req, param(req, "id"))).insights));
  api.post(
    "/analytics/ask",
    rateLimit("copilot", 20),
    h(async (req) => {
      const { question, history, sessionId, lang } = parse(statsAskSchema, req.body);
      const { summary, insights } = await statsFor(req, sessionId);
      // Compact figures for the AI: no per-minute detail beyond ~2 hours, no report text.
      const context = JSON.stringify({
        kind: "LIVE statistics",
        live: summary.session ? { title: summary.session.title, account: summary.session.account, status: summary.session.status, startedAt: new Date(summary.session.startedAt).toISOString() } : null,
        durationMin: insights.ratios.durationMin,
        totals: summary.totals,
        audience: summary.audience,
        gifts: summary.gifts ? { ...summary.gifts, top: summary.gifts.top.slice(0, 5).map((g) => ({ handle: g.viewer.username, gifts: g.gifts, diamonds: g.diamonds })) } : null,
        insights,
        perMinute: summary.buckets.slice(-120).map((b) => ({ t: new Date(b.t).toISOString().slice(11, 16), viewers: b.viewers, messages: b.messages, alerts: b.alerts, toxicity: b.toxicity, sentiment: b.sentiment })),
        topParticipants: summary.topParticipants.slice(0, 8).map((p) => ({ handle: p.viewer.username, messages: p.messages, maxRisk: p.maxRisk })),
        topQuestions: summary.topQuestions.slice(0, 8).map((q) => ({ question: q.question, times: q.count, answered: q.answered })),
        topTopics: summary.topTopics.slice(0, 8),
        categories: summary.categoryCounts,
        incidents: (summary.incidents ?? []).slice(0, 12).map((i) => ({ t: new Date(i.t).toISOString().slice(11, 16), handle: i.username, severity: i.severity, text: i.text.slice(0, 120) })),
      });
      return copilotCall(req, () => roomIn(req).runtime.askAbout(context, question, history, lang ?? sp(req).rooms.settings.language));
    }),
  );

  // ---------------------------------------------------------------- donor directory
  /**
   * Donors of the period (7 / 30 days or everything the plan's history keeps), optionally one room:
   * totals over every donor, and the top `limit` donors (by diamonds) matching the search and status.
   */
  const donorsFor = async (req: Request, { maxLimit = 1000, defaultLimit = 100 } = {}) => {
    need(req, "history");
    const days = Number(req.query.days);
    const since = Math.max(historyCutoff(req), days > 0 && days <= 3650 ? Date.now() - days * 24 * 3600 * 1000 : 0);
    const account = typeof req.query.account === "string" && /^[\w.]{1,64}$/.test(req.query.account) ? req.query.account.toLowerCase() : undefined;
    const search = typeof req.query.q === "string" ? req.query.q.trim().replace(/^@/, "").slice(0, 64) : "";
    const status = (["new", "active", "cooling", "lost"] as const).find((x) => x === req.query.status);
    const limit = Math.min(maxLimit, Math.max(1, Number(req.query.limit) || defaultLimit));
    const p = principal(req);
    // Members only see the rooms of their own streamers.
    const accounts = p.kind === "member" && p.member.accounts ? p.member.accounts : undefined;
    if (account && accounts && !accounts.includes(account)) throw new HttpError(404, "room_not_found");
    const allSpaces = platformScope(req);
    const query = { sinceMs: since || undefined, account, accounts, search: search || undefined, status, limit, allSpaces };
    const repo = sp(req).rooms.main.runtime.repository;
    const data = repo.donorDirectory ? await repo.donorDirectory(query) : null;
    if (data) return directoryFromData(data);
    // Never show one space's donors as the platform's.
    if (allSpaces) throw new HttpError(503, "platform_unavailable");
    const rows = (await repo.giftLedger(query.sinceMs, account)).filter((r) => canSeeAccount(p, r.account ?? undefined) && (!account || r.account === account));
    return directoryFromLedger(rows, query);
  };
  // A large space's directory is several MB of JSON: sent gzipped when the client accepts it.
  api.get(
    "/donors",
    h(async (req, res) => {
      const dir = await donorsFor(req);
      const body = JSON.stringify(donorAmountsHidden(req) ? maskDirectory(dir) : dir);
      res.setHeader("Content-Type", "application/json; charset=utf-8");
      res.setHeader("Vary", "Accept-Encoding");
      if (body.length > 64_000 && /\bgzip\b/.test(String(req.headers["accept-encoding"] ?? ""))) {
        res.setHeader("Content-Encoding", "gzip");
        res.send(await gzipAsync(body));
      } else res.send(body);
    }),
  );

  /** One donor's full sheet as a PDF: every LIVE and gift of the period (`?days`, `?account`). */
  api.get(
    "/donors/:viewerId/sheet.pdf",
    rateLimit("pdf", 20),
    h(async (req, res) => {
      need(req, "history");
      // The sheet lists amounts and rooms: not for customer spaces.
      if (donorAmountsHidden(req)) throw new HttpError(403, "amounts_hidden");
      const viewerId = param(req, "viewerId");
      const days = Number(req.query.days);
      const since = Math.max(historyCutoff(req), days > 0 && days <= 3650 ? Date.now() - days * 24 * 3600 * 1000 : 0);
      const account = typeof req.query.account === "string" && /^[\w.]{1,64}$/.test(req.query.account) ? req.query.account.toLowerCase() : undefined;
      const p = principal(req);
      const own = p.kind === "member" && p.member.accounts ? p.member.accounts : undefined;
      if (account && own && !own.includes(account)) throw new HttpError(404, "room_not_found");
      const accounts = account ? [account] : own;
      const rows = await sp(req).rooms.main.runtime.repository.donorLedger(viewerId, since || undefined, accounts, platformScope(req));
      const donor = buildDonors(rows).donors[0];
      if (!donor) throw new HttpError(404, "donor_not_found");
      const totals = (await donorsFor(req, { maxLimit: 1, defaultLimit: 1 })).totals;
      useExport(req);
      const avatar = await tiktokAvatar(donor.viewer.avatarUrl);
      const pdf = await buildDonorPdf({ donor, rows, allDiamonds: totals.diamonds, lang: langOf(req), timeZone, logo: reportLogo(), avatar, days: days > 0 ? days : 0, account });
      const slug = donor.viewer.username.normalize("NFKD").replace(/[^\w.-]+/g, "-").slice(0, 40) || "donateur";
      res.setHeader("Content-Type", "application/pdf");
      res.setHeader("Content-Disposition", `attachment; filename="novus-live-donateur-${slug}-${new Date().toISOString().slice(0, 10)}.pdf"`);
      res.setHeader("Cache-Control", "no-store");
      res.send(pdf);
    }),
  );

  // ---------------------------------------------------------------- weekly goals of the room's streamer
  api.get(
    "/goals",
    h(async (req) => {
      const room = roomIn(req);
      if (room.kind !== "tiktok" || !room.username) throw new HttpError(404, "no_goals");
      const account = room.username.toLowerCase();
      const goals = sp(req).rooms.settings.tiktokGoals?.[account] ?? {};
      // A monthly TikTok program needs the whole month of LIVEs.
      const entries = await sp(req).history.list(200, { kind: "tiktok", username: room.username });
      const tiers = sp(req).rooms.settings.tiktokTiers ?? {};
      const program = tiers[account] ? { program: tiers[account], source: "account" as const } : tiers["*"] ? { program: tiers["*"], source: "all" as const } : undefined;
      return goalProgress(account, goals, entries, Date.now(), timeZone, program);
    }),
  );

  // ---------------------------------------------------------------- ranking of the followed streamers
  const boardCache = new Map<string, { at: number; board: Leaderboard }>();
  api.get(
    "/leaderboard",
    h(async (req) => {
      need(req, "history");
      const days = [7, 30, 90].includes(Number(req.query.days)) ? Number(req.query.days) : null;
      const p = principal(req);
      const all = platformScope(req);
      const key = `${all ? "platform" : sp(req).id}|${days}|${p.kind === "member" ? p.member.id : "all"}`;
      const hit = boardCache.get(key);
      if (hit && Date.now() - hit.at < 3 * 60_000) return hit.board;
      const cutoff = historyCutoff(req);
      // The platform: every space's LIVEs, the owner's first, a LIVE followed by several spaces once.
      const entries = all
        ? mergeSpaceHistories(await Promise.all([sp(req), ...[...byId.values()].filter((s) => s.id !== sp(req).id)].map((s) => s.history.list(400)))).filter((e) => e.startedAt >= cutoff)
        : (await sp(req).history.list(400)).filter((e) => e.startedAt >= cutoff && canSeeAccount(p, e.account));
      const board = buildLeaderboard(entries, days);
      if (boardCache.size > 200) boardCache.clear();
      boardCache.set(key, { at: Date.now(), board });
      return board;
    }),
  );
  api.get(
    "/donors.csv",
    rateLimit("pdf", 20),
    h(async (req, res) => {
      // The export lists amounts and rooms: not for customer spaces.
      if (donorAmountsHidden(req)) throw new HttpError(403, "amounts_hidden");
      // The export holds the top 5,000 donors of the period.
      const dir = await donorsFor(req, { maxLimit: 5000, defaultLimit: 5000 });
      useExport(req);
      res.setHeader("Content-Type", "text/csv; charset=utf-8");
      res.setHeader("Content-Disposition", `attachment; filename="novus-live-donateurs-${new Date().toISOString().slice(0, 10)}.csv"`);
      res.setHeader("Cache-Control", "no-store");
      res.send(donorsCsv(dir, langOf(req), timeZone));
    }),
  );

  // ---------------------------------------------------------------- LIVE video (option)
  /** The video of a LIVE this person may see (404 when none, or expired). */
  const videoFor = async (req: Request) => {
    need(req, "history");
    const id = param(req, "id");
    const detail = await historyDetail(req, id);
    if (!detail || !video) throw new HttpError(404, "video_not_found");
    const rec = await video.store.getRecord(sp(req).id, id);
    if (!rec || !rec.segments.length || rec.expiresAt < Date.now()) throw new HttpError(404, "video_not_found");
    return { rec, detail };
  };
  // Watching streams straight from storage: counted once per person, LIVE and 6 hours (an upper bound of the egress).
  const watched = new Map<string, number>();
  api.get("/history/:id/video", h(async (req) => videoInfo((await videoFor(req)).rec)));
  api.get(
    "/history/:id/video.m3u8",
    rateLimit("video", 120),
    h(async (req, res) => {
      const { rec } = await videoFor(req);
      const urls = await video!.store.urls(rec.segments.map((x) => x.path), 6 * 3600);
      const key = `${sp(req).id}|${rec.sessionId}|${(() => {
        const p = principal(req);
        return p.kind === "member" ? p.member.id : "founder";
      })()}`;
      if ((watched.get(key) ?? 0) < Date.now() - 6 * 3600_000) {
        watched.set(key, Date.now());
        if (watched.size > 5000) watched.clear();
        billing.meterAdd(sp(req).id, "video_mb_served", Math.ceil(rec.bytes / 1_048_576));
      }
      res.setHeader("Content-Type", "application/vnd.apple.mpegurl");
      res.setHeader("Cache-Control", "no-store");
      res.send(buildPlaylist(rec, urls));
    }),
  );
  /**
   * The LIVE as MP4, joined by ffmpeg without re-encoding.
   * `?part=N`: one part of about 20 minutes, written whole first (a regular MP4 with its index
   * up front, which iPhone saves to Photos) and sent with its exact size, so the app shows real progress.
   * Without `part`: the whole LIVE, streamed as it is written.
   */
  api.get(
    "/history/:id/video.mp4",
    rateLimit("pdf", 10),
    h(async (req, res) => {
      const { rec, detail } = await videoFor(req);
      if (!video?.ready) throw new HttpError(503, "video_unavailable");
      useExport(req);
      const parts = videoParts(rec);
      const partParam = req.query.part;
      const part = partParam === undefined ? null : parts[Number(partParam)];
      if (partParam !== undefined && (!part || !/^\d+$/.test(String(partParam)))) throw new HttpError(404, "video_part_not_found");
      const segs = part ? rec.segments.slice(part.from, part.to) : rec.segments;
      const inputs = video.store.kind === "local" ? segs.map((x) => video.store.localFile?.(x.path) ?? "") : await video.store.urls(segs.map((x) => x.path), 3600);
      const dir = await mkdtemp(join(tmpdir(), "novus-mp4-"));
      const cleanup = () => void rm(dir, { recursive: true, force: true }).catch(() => undefined);
      const list = join(dir, "in.m3u8");
      await writeFile(list, buildPlaylist({ ...rec, segments: segs, status: "done" }, inputs));
      billing.meterAdd(sp(req).id, "video_mb_served", Math.ceil(segs.reduce((a, x) => a + x.bytes, 0) / 1_048_576));
      const input = ["-hide_banner", "-loglevel", "error", "-nostdin", "-protocol_whitelist", "file,http,https,tcp,tls,crypto", "-allowed_extensions", "ALL", "-i", list, "-c", "copy", "-bsf:a", "aac_adtstoasc"];
      const suffix = part && parts.length > 1 ? `-partie-${part.index + 1}-sur-${parts.length}` : "";
      const name = fileName(`${detail.entry.title}-video${suffix}`, detail.entry.startedAt, "mp4");
      res.setHeader("Cache-Control", "no-store");
      if (part) {
        const out = join(dir, "out.mp4");
        const ok = await new Promise<boolean>((resolve) => {
          const ff = spawn("ffmpeg", [...input, "-movflags", "+faststart", "-y", out], { stdio: ["ignore", "ignore", "ignore"] });
          req.on("close", () => ff.kill("SIGKILL"));
          ff.on("exit", (code) => resolve(code === 0));
        });
        const size = ok ? (await stat(out).catch(() => null))?.size : 0;
        if (!size) {
          cleanup();
          throw new HttpError(502, "video_mp4_failed");
        }
        res.setHeader("Content-Type", "video/mp4");
        res.setHeader("Content-Length", String(size));
        res.setHeader("Content-Disposition", `attachment; filename="${name}"`);
        await new Promise<void>((resolve) => {
          res.on("close", () => {
            cleanup();
            resolve();
          });
          openLocal(out).pipe(res);
        });
        return;
      }
      const ff = spawn("ffmpeg", [...input, "-movflags", "frag_keyframe+empty_moov+default_base_moof", "-f", "mp4", "pipe:1"], { stdio: ["ignore", "pipe", "ignore"] });
      res.setHeader("Content-Type", "video/mp4");
      res.setHeader("Content-Disposition", `attachment; filename="${name}"`);
      ff.on("exit", cleanup);
      // Streamed as ffmpeg writes it; the handler returns once the download ends (or is cancelled).
      await new Promise<void>((resolve) => {
        res.on("close", () => {
          ff.kill("SIGKILL");
          resolve();
        });
        ff.stdout.pipe(res);
      });
    }),
  );
  // ---------------------------------------------------------------- subtitles (speech-to-text + translation)
  /** Subtitle minutes per month: a fifth of the Video option's recorded hours (speech-to-text costs about a dollar per 3 hours). */
  const subtitleMinutes = (tenant: string) => {
    const limit = (billing.effective(tenant).entitlements.recording_hours * 60) / 5;
    return { limit, left: limit - billing.meter.get(tenant, monthKey(Date.now()), "transcribe_minutes") };
  };
  const subtitles = video
    ? new SubtitleService({
        store: video.store,
        apiKey: config.elevenLabsApiKey,
        minutes: subtitleMinutes,
        meter: (tenant, minutes) => billing.meterAdd(tenant, "transcribe_minutes", minutes),
        http: subtitlesHttp,
        log: (m) => console.warn(m),
      })
    : null;
  /** Where ffmpeg reads a video's pieces: files (local store) or short-lived signed links. */
  const pieceInputs = (paths: string[]) => (video!.store.kind === "local" ? Promise.resolve(paths.map((p) => video!.store.localFile?.(p) ?? "")) : video!.store.urls(paths, 3 * 3600));
  const subLang = (req: Request) => (req.query.lang === "fr" || req.query.lang === "en" ? req.query.lang : null);
  api.get(
    "/history/:id/subtitles",
    h(async (req) => {
      const { rec } = await videoFor(req);
      const status = await subtitles!.status(sp(req).id, rec.sessionId);
      const lang = subLang(req);
      const subs = lang && status.ready.includes(lang) ? await video!.store.getSubtitles(sp(req).id, rec.sessionId, lang) : null;
      return { ...status, minutesNeeded: await subtitles!.minutesNeeded(sp(req).id, rec), ...(subs ? { cues: subs.cues } : {}) };
    }),
  );
  api.post(
    "/history/:id/subtitles",
    rateLimit("subtitles", 10),
    h(async (req) => {
      const { rec } = await videoFor(req);
      if (rec.status === "recording") throw new HttpError(409, "video_recording");
      const lang = (req.body as { lang?: unknown })?.lang;
      if (lang !== "fr" && lang !== "en") throw new HttpError(400, "invalid_input");
      try {
        await subtitles!.start(sp(req).id, rec, lang, sp(req).translator, pieceInputs);
      } catch (e) {
        const code = e instanceof Error ? e.message : "subtitles_failed";
        throw code === "subtitles_limit" ? planLimit(code) : new HttpError(code === "subtitles_not_configured" ? 503 : 409, code);
      }
      return subtitles!.status(sp(req).id, rec.sessionId);
    }),
  );
  api.get(
    "/history/:id/subtitles.srt",
    h(async (req, res) => {
      const { rec, detail } = await videoFor(req);
      const lang = subLang(req);
      const subs = lang ? await video!.store.getSubtitles(sp(req).id, rec.sessionId, lang) : null;
      if (!subs) throw new HttpError(404, "subtitles_not_found");
      res.setHeader("Content-Type", "application/x-subrip; charset=utf-8");
      res.setHeader("Content-Disposition", `attachment; filename="${fileName(`${detail.entry.title}-sous-titres-${lang}`, detail.entry.startedAt, "srt")}"`);
      res.setHeader("Cache-Control", "no-store");
      res.send("\uFEFF" + toSrt(subs.cues));
    }),
  );
  /**
   * Watch the LIVE of this room in the app: the stream the recorder reads, copied by ffmpeg into a
   * short live HLS stream the phone plays (a few seconds behind). Falls back to the recording in
   * progress (about a minute behind).
   */
  const relay = video?.ready ? new LiveRelay({ tmpRoot: join(tmpdir(), "novus-watch"), log: (m) => console.warn(m) }) : null;
  const servedCarry = new Map<string, number>();
  const liveRoom = (req: Request) => {
    const room = roomIn(req);
    if (room.kind !== "tiktok" || !room.detected?.()) throw new HttpError(404, "watch_not_live");
    return room;
  };
  const relayKey = (req: Request, room: Room) => `${sp(req).id}|${room.id}`;
  const startRelay = async (req: Request, room: Room) => Boolean(relay && room.streamUrl && (await relay.ensure(relayKey(req, room), room.streamUrl).catch(() => false)));
  api.get(
    "/rooms/watch",
    rateLimit("watch", 30),
    h(async (req) => {
      const room = liveRoom(req);
      if (await startRelay(req, room)) return { url: `/api/rooms/watch/live.m3u8?room=${encodeURIComponent(room.id)}`, delayed: false };
      const session = room.runtime.session;
      if (session && room.video?.().recording && can(principal(req), "history")) return { url: `/api/history/${encodeURIComponent(session.id)}/video.m3u8`, delayed: true };
      throw new HttpError(404, "watch_unavailable");
    }),
  );
  api.get(
    "/rooms/watch/live.m3u8",
    rateLimit("watch-list", 240),
    h(async (req, res) => {
      const room = liveRoom(req);
      if (!(await startRelay(req, room))) throw new HttpError(404, "watch_unavailable");
      const text = await relay!.playlist(relayKey(req, room));
      if (!text) throw new HttpError(503, "watch_unavailable");
      const q = `room=${encodeURIComponent(room.id)}`;
      res.setHeader("Content-Type", "application/vnd.apple.mpegurl");
      res.setHeader("Cache-Control", "no-store");
      res.send(text.replace(/^(p-\d+\.ts)$/gm, (_m, name: string) => `/api/rooms/watch/live/${name}?${q}`));
    }),
  );
  /** Where the picture sits inside TikTok's black bands (the app cuts them off). */
  api.get(
    "/rooms/watch/crop",
    rateLimit("watch-crop", 30),
    h(async (req) => {
      const room = liveRoom(req);
      return { crop: (await relay?.crop(relayKey(req, room)).catch(() => null)) ?? null };
    }),
  );
  api.get(
    "/rooms/watch/live/:name",
    rateLimit("watch-piece", 600),
    h(async (req, res) => {
      const room = liveRoom(req);
      const file = await relay?.piece(relayKey(req, room), param(req, "name"));
      if (!file) throw new HttpError(404, "watch_unavailable");
      res.setHeader("Content-Type", "video/mp2t");
      res.setHeader("Cache-Control", "no-store");
      const size = (await stat(file).catch(() => null))?.size ?? 0;
      await new Promise<void>((resolve) => {
        res.on("close", resolve);
        openLocal(file).on("error", () => res.end()).pipe(res);
      });
      // Relayed video counts as served video (server egress) for the space, in whole megabytes.
      const id = sp(req).id;
      const total = (servedCarry.get(id) ?? 0) + size;
      const mb = Math.floor(total / 1_048_576);
      if (mb) billing.meterAdd(id, "video_mb_served", mb);
      servedCarry.set(id, total - mb * 1_048_576);
    }),
  );
  /** Stats › Videos: every LIVE video of the space this person may see. */
  api.get(
    "/videos",
    h(async (req) => {
      need(req, "history");
      if (!video) return { videos: [], keptGb: 0, keepLimitGb: 0 };
      const p = principal(req);
      const now = Date.now();
      const recs = (await video.store.listAll(sp(req).id)).filter((r) => r.segments.length && r.expiresAt > now && canSeeAccount(p, r.account));
      const titles = new Map((await sp(req).history.list(500)).map((e) => [e.sessionId, e.title]));
      const all = await video.store.listAll(sp(req).id);
      const keptGb = all.filter((r) => r.kept).reduce((a, r) => a + r.bytes, 0) / 1024 ** 3;
      return {
        videos: recs.map((r) => ({ ...videoInfo(r), account: r.account, title: titles.get(r.sessionId) ?? `@${r.account}` })),
        keptGb: Math.round(keptGb * 100) / 100,
        keepLimitGb: effective(req).entitlements.video_storage_gb,
      };
    }),
  );
  /** Keep a video in the app (no automatic deletion), within the option's storage; or let it expire again. */
  api.post(
    "/history/:id/video/keep",
    h(async (req) => {
      const { rec } = await videoFor(req);
      // The recorder still writes this record: wait for the LIVE to end.
      if (rec.status === "recording") throw new HttpError(409, "video_recording");
      const keep = Boolean((req.body as { keep?: unknown })?.keep);
      const ent = effective(req).entitlements;
      if (keep && !rec.kept) {
        const kept = (await video!.store.listAll(sp(req).id)).filter((r) => r.kept).reduce((a, r) => a + r.bytes, 0);
        if ((kept + rec.bytes) / 1024 ** 3 > ent.video_storage_gb) throw planLimit("video_keep_limit");
        rec.kept = true;
        rec.expiresAt = Date.now() + 10 * 365 * 86_400_000;
      } else if (!keep && rec.kept) {
        rec.kept = false;
        // Back to the option's retention, counted from the LIVE (at least a day to save it elsewhere).
        rec.expiresAt = Math.max(Date.now() + 86_400_000, rec.startedAt + (ent.video_retention_days || 30) * 86_400_000);
      }
      await video!.store.saveRecord(sp(req).id, rec);
      return videoInfo(rec);
    }),
  );
  /** Local storage only (no Supabase): the pieces, for signed-in people of the same space. */
  api.get(
    "/video-files/:tenant/:session/:file",
    h(async (req, res) => {
      need(req, "history");
      if (!video || video.store.kind !== "local" || param(req, "tenant") !== sp(req).id) throw new HttpError(404, "video_not_found");
      const file = video.store.localFile?.(segmentPath(param(req, "tenant"), param(req, "session"), param(req, "file")));
      if (!file || !(await stat(file).catch(() => null))) throw new HttpError(404, "video_not_found");
      res.setHeader("Content-Type", "video/mp2t");
      await new Promise<void>((resolve) => {
        res.on("close", resolve);
        openLocal(file).pipe(res);
      });
    }),
  );

  // ---------------------------------------------------------------- LIVE history & exports
  api.get(
    "/history",
    h(async (req) => {
      need(req, "history");
      const limit = Math.min(200, Math.max(1, Number(req.query.limit) || 60));
      const cutoff = historyCutoff(req);
      const all = await sp(req).history.list(limit, roomIn(req));
      const entries = all.filter((e) => e.status === "live" || e.startedAt >= cutoff);
      // LIVEs recorded in video (option) carry their video.
      const videos = video ? await video.store.listRecords(sp(req).id, entries.map((e) => e.sessionId)).catch(() => []) : [];
      const byId = new Map(videos.filter((v) => v.segments.length && v.expiresAt > Date.now()).map((v) => [v.sessionId, videoInfo(v)]));
      return { entries: entries.map((e) => (byId.has(e.sessionId) ? { ...e, video: byId.get(e.sessionId) } : e)), hiddenOlder: all.some((e) => e.status !== "live" && e.startedAt < cutoff) };
    }),
  );
  api.get(
    "/history/:id",
    h(async (req) => {
      need(req, "history");
      const detail = await historyDetail(req, param(req, "id"));
      if (!detail) throw new HttpError(404, "session_not_found");
      return detail;
    }),
  );
  api.get(
    "/history/:id/messages.csv",
    h(async (req, res) => {
      need(req, "history");
      const id = param(req, "id");
      const detail = await historyDetail(req, id);
      if (!detail) throw new HttpError(404, "session_not_found");
      useExport(req);
      const csv = chatCsv(await withTranslation(req, await sp(req).history.chat(id)), timeZone, langOf(req));
      res.setHeader("Content-Type", "text/csv; charset=utf-8");
      res.setHeader("Content-Disposition", `attachment; filename="${fileName(detail.entry.title, detail.entry.startedAt, "csv")}"`);
      res.setHeader("Cache-Control", "no-store");
      res.send(csv);
    }),
  );
  // The whole conversation of a LIVE: plain text (keeps emoji) or PDF.
  api.get(
    "/history/:id/chat.txt",
    h(async (req, res) => {
      need(req, "history");
      const id = param(req, "id");
      const detail = await historyDetail(req, id);
      if (!detail) throw new HttpError(404, "session_not_found");
      useExport(req);
      const txt = chatTxt(detail.entry, await withTranslation(req, await sp(req).history.chat(id)), timeZone, langOf(req));
      res.setHeader("Content-Type", "text/plain; charset=utf-8");
      res.setHeader("Content-Disposition", `attachment; filename="${fileName(`${detail.entry.title}-chat`, detail.entry.startedAt, "txt")}"`);
      res.setHeader("Cache-Control", "no-store");
      res.send(txt);
    }),
  );
  api.get(
    "/history/:id/chat.pdf",
    rateLimit("pdf-chat", 20),
    h(async (req, res) => {
      need(req, "history");
      const id = param(req, "id");
      const detail = await historyDetail(req, id);
      if (!detail) throw new HttpError(404, "session_not_found");
      useExport(req);
      const pdf = await buildReportPdf({
        entry: detail.entry,
        analytics: detail.analytics,
        chat: await withTranslation(req, await sp(req).history.chat(id)),
        lang: langOf(req),
        timeZone,
        logo: reportLogo(),
        kind: "transcript",
      });
      res.setHeader("Content-Type", "application/pdf");
      res.setHeader("Content-Disposition", `attachment; filename="${fileName(`${detail.entry.title}-chat`, detail.entry.startedAt, "pdf")}"`);
      res.setHeader("Cache-Control", "no-store");
      res.send(pdf);
    }),
  );
  api.get(
    "/history/:id/report.pdf",
    rateLimit("pdf", 20),
    h(async (req, res) => {
      need(req, "history");
      const id = param(req, "id");
      const detail = await historyDetail(req, id);
      if (!detail) throw new HttpError(404, "session_not_found");
      useExport(req);
      // Score, ratios and the comparison with the account's previous LIVEs.
      const insights = (await statsFor(req, id).catch(() => null))?.insights;
      const pdf = await buildReportPdf({
        entry: detail.entry,
        analytics: detail.analytics,
        // The chat has its own download (chat.pdf / chat.txt): not repeated in the report.
        chat: [],
        lang: langOf(req),
        timeZone,
        logo: reportLogo(),
        insights,
      });
      res.setHeader("Content-Type", "application/pdf");
      res.setHeader("Content-Disposition", `attachment; filename="${fileName(detail.entry.title, detail.entry.startedAt, "pdf")}"`);
      res.setHeader("Cache-Control", "no-store");
      res.send(pdf);
    }),
  );

  api.get("/integrations/tiktok", h((req) => roomIn(req).tiktok.status()));
  api.post(
    "/integrations/tiktok/connect",
    h(async (req) => {
      needAllAccounts(req);
      // Adds the account to the followed profiles; it gets its own room, watched alongside the others.
      const { rooms } = sp(req);
      const { tiktok } = rooms.main;
      const username = parse(tiktokConnectSchema, req.body).username.replace(/^@/, "");
      const profiles = rooms.settings.tiktokProfiles ?? [];
      if (!profiles.some((p) => p.toLowerCase() === username.toLowerCase())) checkCreatorCount(req, profiles.length + 1);
      if (!profiles.some((p) => p.toLowerCase() === username.toLowerCase())) await rooms.updateSettings({ tiktokProfiles: [...profiles, username].slice(-MAX_PROFILES) });
      const room = rooms.get(tiktokRoomId(username));
      if (room) return { ...room.tiktok.status(), room: room.id };
      // No live connector configured: the main room's connector follows this account instead.
      await tiktok.connect(username);
      rooms.main.hub.pushExtras({ tiktok: tiktok.status() });
      return { ...tiktok.status(), room: MAIN_ROOM };
    }),
  );
  api.post(
    "/integrations/tiktok/disconnect",
    h(async (req) => {
      needAllAccounts(req);
      const { rooms } = sp(req);
      const { tiktok } = rooms.main;
      const room = roomOf(rooms, req);
      if (room.kind === "tiktok" && room.username) {
        const name = room.username.toLowerCase();
        await rooms.updateSettings({ tiktokProfiles: (rooms.settings.tiktokProfiles ?? []).filter((p) => p.toLowerCase() !== name) });
        return { ...tiktok.status(), room: MAIN_ROOM };
      }
      await tiktok.disconnect();
      rooms.main.hub.pushExtras({ tiktok: tiktok.status() });
      return { ...tiktok.status(), room: MAIN_ROOM };
    }),
  );

  api.use((_req, _res, next) => next(new HttpError(404, "not_found")));

  app.use("/api", api);

  // ---------------------------------------------------------------- privacy policy (App Store listing)
  app.get(["/support", "/assistance"], (req, res) => {
    const asked = req.query.lang === "en" || req.query.lang === "fr" ? req.query.lang : null;
    const lang = asked ?? (req.path === "/assistance" || /^fr\b/i.test(req.headers["accept-language"] ?? "") ? "fr" : "en");
    res.setHeader("Cache-Control", "public, max-age=3600");
    res.setHeader("Vary", "Accept-Language");
    res.type("html").send(supportPage({ supportEmail: config.supportEmail, lang }));
  });
  /** Public: where to write (support, data deletion requests). */
  app.get("/support.json", (_req, res) => {
    res.json({ email: config.supportEmail ?? null });
  });
  app.get(["/privacy", "/confidentialite"], (req, res) => {
    // ?lang=fr|en, else the phone's language (French by default on /confidentialite).
    const asked = req.query.lang === "en" || req.query.lang === "fr" ? req.query.lang : null;
    const lang = asked ?? (req.path === "/confidentialite" || /^fr\b/i.test(req.headers["accept-language"] ?? "") ? "fr" : "en");
    res.setHeader("Cache-Control", "public, max-age=3600");
    res.setHeader("Vary", "Accept-Language");
    res.type("html").send(privacyPage({ supportEmail: config.supportEmail, updated: { fr: "22 décembre 2026", en: "December 22, 2026" }, lang }));
  });

  // ---------------------------------------------------------------- static PWA
  const webDir = resolve(config.webDir);
  if (existsSync(webDir)) {
    app.use(
      express.static(webDir, {
        index: false,
        setHeaders(res, path) {
          if (path.includes(`${join("assets", "")}`)) res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
          else res.setHeader("Cache-Control", "no-cache");
        },
      }),
    );
    app.get(/^\/(?!api\/).*/, (_req, res) => {
      res.setHeader("Cache-Control", "no-cache");
      res.sendFile(join(webDir, "index.html"));
    });
  }

  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof HttpError) {
      res.status(err.status).json({ error: err.code, details: err.details });
      return;
    }
    const e = err as { type?: string; status?: number };
    if (e?.type === "entity.parse.failed" || e?.type === "entity.too.large") {
      res.status(e.status ?? 400).json({ error: e.type === "entity.too.large" ? "payload_too_large" : "invalid_json" });
      return;
    }
    console.error("[novus] unhandled error", err);
    res.status(500).json({ error: "internal_error" });
  });

  return app;
}
