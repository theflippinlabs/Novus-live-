import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { mergeSummaries } from "../analytics/merge";
import type { ChatLine, LiveSafetyEvent, LiveSessionInfo, Settings, StreamReport, ViewerFlag } from "../../shared/types";
import { OWNER_TENANT, type DonorDirectoryData, type DonorQuery, type GiftLedgerRow, type PersistBatch, type Repository, type SessionFilter } from "./Repository";

// Supabase/Postgres store. Uses the service-role key, which is only ever read
// on the server (SUPABASE_SERVICE_ROLE_KEY) — it is never sent to the browser.
// Schema: supabase/migrations/*_init.sql

const iso = (t?: number) => (t ? new Date(t).toISOString() : null);

/** Rows per call (the API caps answers at 1,000) and a safety cap on the whole ledger. */
const LEDGER_PAGE = 1000;
const LEDGER_MAX_ROWS = 500_000;

export class SupabaseRepository implements Repository {
  readonly kind = "supabase" as const;
  private db: SupabaseClient;
  readonly tenant: string;

  constructor(url: string, serviceRoleKey: string, tenant = OWNER_TENANT, db?: SupabaseClient) {
    this.db = db ?? createClient(url, serviceRoleKey, { auth: { persistSession: false, autoRefreshToken: false } });
    this.tenant = tenant;
  }

  /** Same database, another space (rows carry `tenant`; settings/secrets ids are prefixed). */
  scoped(tenant: string): Repository {
    return tenant === this.tenant ? this : new SupabaseRepository("", "", tenant, this.db);
  }

  /** Row id of a per-space setting/secret; the owner keeps the ids used before spaces existed. */
  private key(id: string): string {
    return this.tenant === OWNER_TENANT ? id : `${this.tenant}:${id}`;
  }

  private async check<T>(p: PromiseLike<{ error: { message: string } | null; data?: T | null }>, what: string): Promise<T | undefined> {
    const { error, data } = await p;
    if (error) throw new Error(`Supabase ${what}: ${error.message}`);
    return data ?? undefined;
  }

  async init(): Promise<void> {
    await this.check(this.db.from("settings").select("id").limit(1), "init");
  }

  async getSafetyEvents(sessionIds: string[]): Promise<LiveSafetyEvent[]> {
    const out: LiveSafetyEvent[] = [];
    // A few dozen sessions per call keeps the URL short; pages of 1,000 (the API's cap).
    for (let i = 0; i < sessionIds.length; i += 50) {
      const chunk = sessionIds.slice(i, i + 50);
      for (let from = 0; ; from += 1000) {
        const rows = (await this.check<{ payload: LiveSafetyEvent }[]>(this.db.from("live_events").select("payload").eq("type", "safety").in("session_id", chunk).order("occurred_at").order("id").range(from, from + 999), "getSafetyEvents")) ?? [];
        out.push(...rows.map((r) => r.payload));
        if (rows.length < 1000) break;
      }
    }
    return out.sort((a, b) => a.timestamp - b.timestamp);
  }

  async donorDirectory(query: DonorQuery): Promise<DonorDirectoryData | null> {
    type Viewer = [string, string | null, string | null, string | null];
    type Tuple = [string, string | null, string, string, number, number, number, number];
    type Data = Omit<DonorDirectoryData, "rows" | "totals"> & DonorDirectoryData["totals"] & { viewers: Viewer[]; rows: Tuple[] };
    const { data, error } = await this.db.rpc("donor_directory", {
      p_tenant: query.allSpaces ? null : this.tenant,
      p_since: iso(query.sinceMs),
      p_account: query.account ?? null,
      p_accounts: query.accounts ?? null,
      p_search: query.search || null,
      p_status: query.status ?? null,
      p_limit: query.limit,
    });
    // A database without the function yet: the server computes the directory from the ledger.
    if (error) {
      console.warn(`[novus] Supabase donorDirectory: ${error.message}`);
      return null;
    }
    const d = data as Data;
    const names = new Map(d.viewers.map((v) => [v[0], v]));
    return {
      totals: { donors: Number(d.donors), diamonds: Number(d.diamonds), gifts: Number(d.gifts), lives: Number(d.lives), status: d.status },
      accounts: d.accounts,
      matched: Number(d.matched),
      rows: d.rows.map((t) => {
        const v = names.get(t[0]);
        return {
          viewerId: t[0],
          username: v?.[1] ?? t[0],
          displayName: v?.[2] ?? undefined,
          avatarUrl: v?.[3] ?? undefined,
          account: t[1],
          sessionId: t[2],
          giftName: t[3],
          gifts: Number(t[4]),
          diamonds: Number(t[5]),
          firstAt: Number(t[6]),
          lastAt: Number(t[7]),
        };
      }),
    };
  }

  async donorLedger(viewerId: string, sinceMs?: number, accounts?: string[], allSpaces = false): Promise<GiftLedgerRow[]> {
    type Tuple = [string, string | null, string | null, string | null, string | null, string, string, number, number, number, number];
    const data = await this.check<Tuple[]>(this.db.rpc("donor_ledger", { p_tenant: allSpaces ? null : this.tenant, p_viewer: viewerId, p_since: iso(sinceMs), p_accounts: accounts ?? null }), "donorLedger");
    return (data ?? []).map((t) => ({
      viewerId: t[0],
      username: t[1] ?? t[0],
      displayName: t[2] ?? undefined,
      avatarUrl: t[3] ?? undefined,
      account: t[4],
      sessionId: t[5],
      giftName: t[6],
      gifts: Number(t[7]),
      diamonds: Number(t[8]),
      firstAt: Number(t[9]),
      lastAt: Number(t[10]),
    }));
  }

  async giftLedger(sinceMs?: number, account?: string): Promise<GiftLedgerRow[]> {
    // One call returning the whole ledger as JSON; the paged read below is kept for a database
    // that does not have the function yet.
    type Tuple = [string, string | null, string | null, string | null, string | null, string, string, number, number, number, number];
    const since = sinceMs ? new Date(sinceMs).toISOString() : null;
    const { data, error } = await this.db.rpc("gift_ledger_json", { p_tenant: this.tenant, p_since: since, p_account: account ?? null });
    if (!error && Array.isArray(data)) {
      return (data as Tuple[]).map((t) => ({
        viewerId: t[0],
        username: t[1] ?? t[0],
        displayName: t[2] ?? undefined,
        avatarUrl: t[3] ?? undefined,
        account: t[4],
        sessionId: t[5],
        giftName: t[6],
        gifts: Number(t[7]),
        diamonds: Number(t[8]),
        firstAt: Number(t[9]),
        lastAt: Number(t[10]),
      }));
    }
    return this.giftLedgerPaged(sinceMs, account);
  }

  private async giftLedgerPaged(sinceMs?: number, account?: string): Promise<GiftLedgerRow[]> {
    type Row = { viewer_id: string; username: string | null; display_name: string | null; avatar_url: string | null; account: string | null; session_id: string; gift_name: string; gifts: number; diamonds: number; first_at: string; last_at: string };
    // The API answers at most 1,000 rows per call: read the whole ledger page by page,
    // in a fixed order so no row is skipped or read twice.
    const rows: Row[] = [];
    for (let from = 0; from < LEDGER_MAX_ROWS; from += LEDGER_PAGE) {
      let q = this.db.rpc("gift_ledger", { p_tenant: this.tenant, p_since: sinceMs ? new Date(sinceMs).toISOString() : null });
      if (account) q = q.eq("account", account);
      const page = (await this.check<Row[]>(q.order("viewer_id").order("account").order("session_id").order("gift_name").range(from, from + LEDGER_PAGE - 1), "giftLedger")) ?? [];
      rows.push(...page);
      if (page.length < LEDGER_PAGE) break;
    }
    return rows.map((r) => ({
      viewerId: r.viewer_id,
      username: r.username ?? r.viewer_id,
      displayName: r.display_name ?? undefined,
      avatarUrl: r.avatar_url ?? undefined,
      account: r.account,
      sessionId: r.session_id,
      giftName: r.gift_name,
      gifts: Number(r.gifts),
      diamonds: Number(r.diamonds),
      firstAt: Date.parse(r.first_at),
      lastAt: Date.parse(r.last_at),
    }));
  }

  async loadSecret(id: string): Promise<unknown | null> {
    const data = await this.check<{ value: unknown }[]>(this.db.from("server_secrets").select("value").eq("id", this.key(id)).limit(1), "loadSecret");
    return data?.[0]?.value ?? null;
  }

  async saveSecret(id: string, value: unknown | null): Promise<void> {
    if (value === null) await this.check(this.db.from("server_secrets").delete().eq("id", this.key(id)), "deleteSecret");
    else await this.check(this.db.from("server_secrets").upsert({ id: this.key(id), value, updated_at: new Date().toISOString() }), "saveSecret");
  }

  async loadSettings(): Promise<Settings | null> {
    const data = await this.check<{ value: Settings }[]>(this.db.from("settings").select("value").eq("id", this.key("default")).limit(1), "loadSettings");
    return data?.[0]?.value ?? null;
  }

  async saveSettings(settings: Settings): Promise<void> {
    await this.check(this.db.from("settings").upsert({ id: this.key("default"), value: settings, updated_at: new Date().toISOString() }), "saveSettings");
  }

  async loadViewerFlags(): Promise<Record<string, ViewerFlag>> {
    const data = await this.check<{ username: string; flag: ViewerFlag }[]>(this.db.from("viewer_flags").select("username, flag").eq("tenant", this.tenant), "loadViewerFlags");
    return Object.fromEntries((data ?? []).map((r) => [r.username, r.flag]));
  }

  async saveViewerFlag(username: string, flag: ViewerFlag | null): Promise<void> {
    if (flag) await this.check(this.db.from("viewer_flags").upsert({ tenant: this.tenant, username, flag, updated_at: new Date().toISOString() }, { onConflict: "tenant,username" }), "saveViewerFlag");
    else await this.check(this.db.from("viewer_flags").delete().eq("tenant", this.tenant).eq("username", username), "deleteViewerFlag");
  }

  async saveSession(s: LiveSessionInfo): Promise<void> {
    await this.check(
      this.db.from("live_sessions").upsert({
        id: s.id,
        platform: s.platform,
        source: s.source,
        title: s.title,
        account: s.account ?? null,
        tenant: this.tenant,
        status: s.status,
        started_at: iso(s.startedAt),
        ended_at: iso(s.endedAt),
        room_id: s.roomId ?? null,
      }),
      "saveSession",
    );
  }

  async writeBatch(b: PersistBatch): Promise<void> {
    const ops: PromiseLike<unknown>[] = [];
    if (b.events.length)
      ops.push(
        this.check(
          this.db.from("live_events").upsert(
            // The row id is per LIVE session: two spaces following the same TikTok account receive the
            // same event (same TikTok message id); one id for both made the second write move the
            // first space's gift into the other space's session, and drop it from its donor totals.
            b.events.map((e) => ({ id: `${e.sessionId}:${e.id}`, session_id: e.sessionId, platform: e.platform, type: e.type, payload: e, occurred_at: iso(e.timestamp) })),
          ),
          "events",
        ),
      );
    if (b.comments.length)
      ops.push(
        this.check(
          this.db.from("live_comments").upsert(
            b.comments.map((c) => ({
              id: c.id,
              session_id: c.sessionId,
              viewer_id: c.viewer.id,
              username: c.viewer.username,
              text: c.text,
              language: c.language ?? null,
              risk_score: c.analysis.riskScore,
              severity: c.analysis.severity,
              categories: c.analysis.categories,
              reasons: c.analysis.reasons,
              stage: c.analysis.stage,
              occurred_at: iso(c.timestamp),
            })),
          ),
          "comments",
        ),
      );
    if (b.alerts.length)
      ops.push(
        this.check(
          this.db.from("moderation_alerts").upsert(
            b.alerts.map((a) => ({
              id: a.id,
              session_id: a.sessionId,
              viewer_id: a.viewer.id,
              username: a.viewer.username,
              comment_id: a.commentId,
              text: a.text,
              risk_score: a.riskScore,
              severity: a.severity,
              categories: a.categories,
              reasons: a.reasons,
              explanation: a.explanation,
              recommended_action: a.recommendedAction,
              confidence: a.confidence,
              status: a.status,
              occurrences: a.occurrences,
              created_at: iso(a.createdAt),
              updated_at: iso(a.updatedAt),
            })),
          ),
          "alerts",
        ),
      );
    if (b.viewers.length) {
      ops.push(
        this.check(
          this.db.from("viewer_profiles").upsert(
            b.viewers.map((v) => ({
              id: v.viewer.id,
              username: v.viewer.username,
              display_name: v.viewer.displayName ?? null,
              avatar_url: v.viewer.avatarUrl ?? null,
              first_seen: iso(v.firstSeen),
              last_seen: iso(v.lastSeen),
            })),
          ),
          "viewers",
        ),
      );
    }
    if (b.viewers.length && b.sessionId) ops.push(this.writeViewerSessionStats(b.sessionId, b.viewers));
    if (b.analyses.length)
      ops.push(
        this.check(
          this.db.from("ai_analyses").insert(
            b.analyses.map((a) => ({
              session_id: a.sessionId,
              comment_id: a.commentId,
              provider: a.provider,
              model: a.model ?? null,
              risk_score: a.riskScore,
              severity: a.severity,
              categories: a.categories,
              explanation: a.explanation,
              recommended_action: a.recommendedAction,
              confidence: a.confidence,
              created_at: iso(a.createdAt),
            })),
          ),
          "analyses",
        ),
      );
    await Promise.all(ops);
    // Actions reference alerts (FK), so they are written after the alerts above land.
    if (b.actions.length)
      await Promise.all([
        this.check(
          this.db.from("moderation_actions").upsert(
            b.actions.map((a) => ({
              id: a.id,
              session_id: a.sessionId,
              alert_id: a.alertId ?? null,
              viewer_id: a.viewer.id,
              username: a.viewer.username,
              action: a.action,
              status: a.status,
              adapter: a.adapter,
              message: a.message,
              instructions: a.instructions ?? null,
              note: a.note ?? null,
              response_time_ms: a.responseTimeMs ?? null,
              performed_at: iso(a.performedAt),
              confirmed_at: iso(a.confirmedAt),
            })),
          ),
          "actions",
        ),
      ]);
  }

  /** Per-session viewer stats are written separately because they are keyed by (session, viewer). */
  async writeViewerSessionStats(sessionId: string, rows: PersistBatch["viewers"]): Promise<void> {
    if (!rows.length) return;
    await this.check(
      this.db.from("viewer_session_stats").upsert(
        rows.map((v) => ({
          session_id: sessionId,
          viewer_id: v.viewer.id,
          messages: v.messageCount,
          warnings: v.warnings,
          alerts: v.alertIds.length,
          max_risk: v.maxRisk,
          categories: v.categories,
          flag: v.flag,
          updated_at: new Date().toISOString(),
        })),
        { onConflict: "session_id,viewer_id" },
      ),
      "viewer_session_stats",
    );
  }

  /**
   * Two history entries of the same LIVE made into one (`fromId` into `intoId`): their saved
   * statistics are added up, then the database moves everything the second part recorded.
   */
  /** Whether a LIVE session exists, whatever the space. */
  async sessionExists(id: string): Promise<boolean> {
    const data = await this.check<{ id: string }[]>(this.db.from("live_sessions").select("id").eq("id", id).limit(1), "sessionExists");
    return Boolean(data?.length);
  }

  async mergeSessions(intoId: string, fromId: string): Promise<void> {
    const [into, from] = await Promise.all([this.getReport(intoId), this.getReport(fromId)]);
    if (into && from) await this.saveReport({ ...into, generatedAt: Math.max(into.generatedAt, from.generatedAt), analytics: mergeSummaries(into.analytics, from.analytics) });
    else if (from) await this.saveReport({ ...from, sessionId: intoId });
    await this.check(this.db.rpc("merge_live_session", { p_into: intoId, p_from: fromId }), "mergeSessions");
  }

  async saveReport(r: StreamReport): Promise<void> {
    await this.check(
      this.db.from("stream_summaries").upsert({ session_id: r.sessionId, generated_at: iso(r.generatedAt), analytics: r.analytics, markdown: r.markdown }),
      "saveReport",
    );
  }

  async getReport(sessionId: string): Promise<StreamReport | null> {
    const data = await this.check<{ session_id: string; generated_at: string; analytics: StreamReport["analytics"]; markdown: string }[]>(
      this.db.from("stream_summaries").select("*").eq("session_id", sessionId).limit(1),
      "getReport",
    );
    const r = data?.[0];
    return r ? { sessionId: r.session_id, generatedAt: Date.parse(r.generated_at), analytics: r.analytics, markdown: r.markdown } : null;
  }

  async listSessions(limit: number, filter: SessionFilter = {}): Promise<LiveSessionInfo[]> {
    let q = this.db.from("live_sessions").select("*").eq("tenant", this.tenant);
    if (filter.account) q = q.eq("account", filter.account.toLowerCase());
    else if (filter.withoutAccount) q = q.is("account", null);
    const data = await this.check<SessionRow[]>(q.order("started_at", { ascending: false }).limit(limit), "listSessions");
    return (data ?? []).map(toSession);
  }

  async getSession(sessionId: string): Promise<LiveSessionInfo | null> {
    const data = await this.check<SessionRow[]>(this.db.from("live_sessions").select("*").eq("id", sessionId).eq("tenant", this.tenant).limit(1), "getSession");
    return data?.[0] ? toSession(data[0]) : null;
  }

  async getReports(sessionIds: string[]): Promise<StreamReport[]> {
    if (!sessionIds.length) return [];
    const data = await this.check<{ session_id: string; generated_at: string; analytics: StreamReport["analytics"]; markdown: string }[]>(
      this.db.from("stream_summaries").select("*").in("session_id", sessionIds),
      "getReports",
    );
    return (data ?? []).map((r) => ({ sessionId: r.session_id, generatedAt: Date.parse(r.generated_at), analytics: r.analytics, markdown: r.markdown }));
  }

  async getChat(sessionId: string, limit: number): Promise<ChatLine[]> {
    const out: ChatLine[] = [];
    // PostgREST caps a response at 1000 rows: page through the session's chat.
    for (let from = 0; out.length < limit; from += 1000) {
      const data = await this.check<{ username: string; text: string; severity: ChatLine["severity"]; risk_score: number; occurred_at: string }[]>(
        this.db
          .from("live_comments")
          .select("username, text, severity, risk_score, occurred_at")
          .eq("session_id", sessionId)
          .order("occurred_at", { ascending: true })
          .range(from, Math.min(from + 999, limit - 1)),
        "getChat",
      );
      const rows = data ?? [];
      for (const r of rows) out.push({ t: Date.parse(r.occurred_at), username: r.username, text: r.text, severity: r.severity, riskScore: r.risk_score });
      if (rows.length < 1000) break;
    }
    return out;
  }
}

interface SessionRow {
  id: string;
  platform: LiveSessionInfo["platform"];
  source: LiveSessionInfo["source"];
  title: string;
  account: string | null;
  status: LiveSessionInfo["status"];
  started_at: string;
  ended_at: string | null;
  room_id?: string | null;
}

function toSession(r: SessionRow): LiveSessionInfo {
  return {
    id: r.id,
    platform: r.platform,
    source: r.source,
    title: r.title,
    ...(r.account ? { account: r.account } : {}),
    status: r.status,
    startedAt: Date.parse(r.started_at),
    ...(r.ended_at ? { endedAt: Date.parse(r.ended_at) } : {}),
    ...(r.room_id ? { roomId: r.room_id } : {}),
  };
}
