import type {
  ActionRecord,
  ChatLine,
  AnalyzedComment,
  DonorStatus,
  LiveEvent,
  LiveSafetyEvent,
  LiveSessionInfo,
  ModerationAlert,
  Settings,
  StreamReport,
  ViewerFlag,
  ViewerProfile,
} from "../../shared/types";

// Persistence boundary. The runtime only talks to this interface, so the
// in-memory store and Supabase/Postgres are interchangeable.

export interface AIAnalysisRecord {
  sessionId: string;
  commentId: string;
  provider: string;
  model?: string;
  riskScore: number;
  severity: string;
  categories: string[];
  explanation: string;
  recommendedAction: string;
  confidence: number;
  createdAt: number;
}

export interface PersistBatch {
  sessionId?: string;
  events: LiveEvent[];
  comments: AnalyzedComment[];
  alerts: ModerationAlert[];
  actions: ActionRecord[];
  viewers: ViewerProfile[];
  analyses: AIAnalysisRecord[];
}

/** Which LIVEs a history view shows: one followed account, or the demo/connector space. */
export interface SessionFilter {
  account?: string;
  /** Sessions not tied to a followed account (demos, connector LIVEs). */
  withoutAccount?: boolean;
}

/** The space of the app owner (APP_ACCESS_TOKEN); data written before spaces existed belongs to it. */
export const OWNER_TENANT = "owner";

export interface Repository {
  readonly kind: "memory" | "supabase";
  /** Whose space this repository reads and writes (one per access key). */
  readonly tenant: string;
  /** The same store, restricted to another space: settings, flags, secrets and LIVE history are separate. */
  scoped(tenant: string): Repository;
  init(): Promise<void>;
  loadSettings(): Promise<Settings | null>;
  saveSettings(settings: Settings): Promise<void>;
  loadViewerFlags(): Promise<Record<string, ViewerFlag>>;
  saveViewerFlag(username: string, flag: ViewerFlag | null): Promise<void>;
  saveSession(session: LiveSessionInfo): Promise<void>;
  writeBatch(batch: PersistBatch): Promise<void>;
  saveReport(report: StreamReport): Promise<void>;
  getReport(sessionId: string): Promise<StreamReport | null>;
  /** LIVE history: most recent sessions first. */
  listSessions(limit: number, filter?: SessionFilter): Promise<LiveSessionInfo[]>;
  getSession(sessionId: string): Promise<LiveSessionInfo | null>;
  getReports(sessionIds: string[]): Promise<StreamReport[]>;
  /** Saved chat of a session, oldest first. */
  getChat(sessionId: string, limit: number): Promise<ChatLine[]>;
  /** Gifts per donor, LIVE, followed account and gift type (donor directory; demos excluded). */
  giftLedger(sinceMs?: number, account?: string): Promise<GiftLedgerRow[]>;
  /**
   * The donor directory computed by the database, when it can: totals and status counts over every
   * donor of the period, and the ledger rows of the top donors matching the search and status.
   * Absent (or null) means: read giftLedger and compute it in the server.
   */
  donorDirectory?(query: DonorQuery): Promise<DonorDirectoryData | null>;
  /**
   * One donor's ledger rows (every LIVE and gift type) since `sinceMs`, optionally only these accounts.
   * `allSpaces`: every space of the platform (the platform owner's view), when the store can.
   */
  donorLedger(viewerId: string, sinceMs?: number, accounts?: string[], allSpaces?: boolean): Promise<GiftLedgerRow[]>;
  /** Safety events captured during these LIVEs (stored as LIVE events of type "safety"), oldest first. */
  getSafetyEvents(sessionIds: string[]): Promise<LiveSafetyEvent[]>;
  /** Server-only secrets (e.g. the chat sender's OAuth tokens). Never sent to the browser. */
  loadSecret(id: string): Promise<unknown | null>;
  saveSecret(id: string, value: unknown | null): Promise<void>;
}

export interface DonorQuery {
  sinceMs?: number;
  /** One followed account. */
  account?: string;
  /** Only these followed accounts (a team member's streamers). */
  accounts?: string[];
  search?: string;
  status?: DonorStatus;
  limit: number;
  /** Every space of the platform, a LIVE followed by several spaces counted once (platform owner only). */
  allSpaces?: boolean;
}

export interface DonorDirectoryData {
  totals: { donors: number; diamonds: number; gifts: number; lives: number; status: Record<DonorStatus, number> };
  accounts: string[];
  /** Donors matching the search and status (rows holds only the top `limit` of them). */
  matched: number;
  rows: GiftLedgerRow[];
}

export interface GiftLedgerRow {
  viewerId: string;
  username: string;
  displayName?: string;
  avatarUrl?: string;
  account: string | null;
  sessionId: string;
  giftName: string;
  gifts: number;
  diamonds: number;
  firstAt: number;
  lastAt: number;
}

export function emptyBatch(): PersistBatch {
  return { events: [], comments: [], alerts: [], actions: [], viewers: [], analyses: [] };
}
