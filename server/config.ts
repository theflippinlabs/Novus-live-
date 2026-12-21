// All configuration comes from server-side environment variables.
// Nothing here is ever serialized to the client.

function int(name: string, fallback: number, min = 0, max = Number.MAX_SAFE_INTEGER): number {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  const n = Number.parseInt(raw, 10);
  if (!Number.isFinite(n) || n < min || n > max) throw new Error(`Invalid ${name}: ${raw}`);
  return n;
}

function str(name: string): string | undefined {
  const v = process.env[name]?.trim();
  return v ? v : undefined;
}

export interface Config {
  port: number;
  host: string;
  production: boolean;
  webDir: string;
  trustProxy: boolean;
  accessToken?: string;
  /** Extra access keys, each opening its own separate space: APP_ACCESS_TOKENS="name:key,name2:key2". */
  accessTokens?: string[];
  ingestToken?: string;
  anthropicApiKey?: string;
  anthropicModel: string;
  /** Model for translation (chat, exports, subtitles): ANTHROPIC_TRANSLATE_MODEL, Claude Haiku 4.5 by default. */
  anthropicTranslateModel: string;
  anthropicEffort: "low" | "medium" | "high";
  aiMaxCallsPerMinute: number;
  aiBatchSize: number;
  supabaseUrl?: string;
  supabaseServiceRoleKey?: string;
  dataDir?: string;
  apiRateLimitPerMinute: number;
  ingestRateLimitPerMinute: number;
  tiktokLiveConnector: boolean;
  eulerApiKey?: string;
  /**
   * Optional TikTok web session (cookies `sessionid` and `tt-target-idc` of a TikTok account),
   * used server-side only to read a LIVE's video stream address when TikTok withholds it from
   * logged-out requests. Never sent to the browser.
   */
  tiktokSessionId?: string;
  /** Native iPhone app notifications (APNs .p8 key from the Apple Developer account). */
  apns?: { keyId: string; teamId: string; key: string; bundleId: string; sandbox: boolean };
  tiktokTargetIdc?: string;
  /** Euler Stream OAuth client for "Send in chat" (optional). */
  eulerClientId?: string;
  eulerClientSecret?: string;
  eulerOAuthAuthorizeUrl?: string;
  /** Public https origin of the app (OAuth redirect), e.g. https://novus-live-production.up.railway.app */
  publicUrl?: string;
  /** Stripe secret key (server only) and webhook signing secret. */
  stripeSecretKey?: string;
  stripeWebhookSecret?: string;
  /** Customer Portal configuration id (bpc_…), for a Stripe account shared with other apps. */
  stripePortalConfiguration?: string;
  /** OpenAI API key: back-up AI when Claude cannot answer (optional; server only). */
  openaiApiKey?: string;
  /** Back-up model (OPENAI_MODEL), gpt-6.1-terra by default (gpt-5-mini was shut down on 2026-12-11). */
  openaiModel: string;
  /** ElevenLabs API key: speech-to-text for video subtitles (optional; server only). */
  elevenLabsApiKey?: string;
  /** Anthropic Admin API key (sk-ant-admin…): reads the real monthly cost for the admin dashboard. */
  anthropicAdminKey?: string;
  /** Only count this Anthropic workspace's costs ("default" for the default workspace). */
  anthropicCostWorkspace?: string;
  /** Resend API key and sender, for founder code recovery e-mails. */
  resendApiKey?: string;
  mailFrom?: string;
  /** Contact shown when a founder has lost their code and e-mail recovery is off. */
  supportEmail?: string;
  /** Signs team members' sessions (SESSION_SECRET; derived from APP_ACCESS_TOKEN when unset). */
  sessionSecret?: string;
  /** Time zone used for dates in LIVE reports and exports. */
  reportTimeZone: string;
}

export function loadConfig(): Config {
  // Load .env when present (Node >= 20.12). Real environment variables always win.
  try {
    process.loadEnvFile();
  } catch {
    /* no .env file */
  }
  const effort = str("ANTHROPIC_EFFORT") ?? "low";
  if (!["low", "medium", "high"].includes(effort)) throw new Error(`Invalid ANTHROPIC_EFFORT: ${effort}`);
  const accessToken = str("APP_ACCESS_TOKEN");
  const ingestToken = str("INGEST_TOKEN");
  if (accessToken && accessToken.length < 12) throw new Error("APP_ACCESS_TOKEN must be at least 12 characters");
  const accessTokens = (str("APP_ACCESS_TOKENS") ?? "")
    .split(",")
    .map((k) => k.trim())
    .filter(Boolean);
  if (accessTokens.some((k) => k.slice(k.indexOf(":") + 1).trim().length < 12)) throw new Error("Each APP_ACCESS_TOKENS key must be at least 12 characters");
  if (ingestToken && ingestToken.length < 24) throw new Error("INGEST_TOKEN must be at least 24 characters");
  return {
    port: int("PORT", 8787, 1, 65535),
    host: str("HOST") ?? "0.0.0.0",
    production: process.env.NODE_ENV === "production",
    webDir: str("WEB_DIR") ?? "dist/web",
    trustProxy: process.env.TRUST_PROXY === "true" || process.env.TRUST_PROXY === "1",
    accessToken,
    accessTokens,
    ingestToken,
    anthropicApiKey: str("ANTHROPIC_API_KEY"),
    anthropicModel: str("ANTHROPIC_MODEL") ?? "claude-opus-5-5",
    anthropicTranslateModel: str("ANTHROPIC_TRANSLATE_MODEL") ?? "claude-haiku-4-5",
    anthropicEffort: effort as Config["anthropicEffort"],
    aiMaxCallsPerMinute: int("AI_MAX_CALLS_PER_MINUTE", 20, 1, 600),
    aiBatchSize: int("AI_BATCH_SIZE", 8, 1, 25),
    supabaseUrl: str("SUPABASE_URL"),
    supabaseServiceRoleKey: str("SUPABASE_SERVICE_ROLE_KEY"),
    dataDir: str("DATA_DIR"),
    apiRateLimitPerMinute: int("API_RATE_LIMIT_PER_MINUTE", 600, 10),
    ingestRateLimitPerMinute: int("INGEST_RATE_LIMIT_PER_MINUTE", 1200, 10),
    // Unofficial read-only TikTok LIVE connector (see docs/TIKTOK_INTEGRATION.md). On unless set to "off".
    tiktokLiveConnector: (process.env.TIKTOK_LIVE_CONNECTOR ?? "on").toLowerCase() !== "off",
    eulerApiKey: str("EULER_API_KEY"),
    tiktokSessionId: str("TIKTOK_SESSION_ID"),
    apns:
      str("APNS_KEY_ID") && str("APNS_TEAM_ID") && str("APNS_KEY")
        ? { keyId: str("APNS_KEY_ID")!, teamId: str("APNS_TEAM_ID")!, key: str("APNS_KEY")!, bundleId: str("APNS_BUNDLE_ID") ?? "com.novuslive.app", sandbox: str("APNS_SANDBOX") === "true" }
        : undefined,
    tiktokTargetIdc: str("TIKTOK_TT_TARGET_IDC"),
    eulerClientId: str("EULER_CLIENT_ID"),
    eulerClientSecret: str("EULER_CLIENT_SECRET"),
    eulerOAuthAuthorizeUrl: str("EULER_OAUTH_AUTHORIZE_URL"),
    publicUrl: str("PUBLIC_URL")?.replace(/\/+$/, ""),
    sessionSecret: str("SESSION_SECRET"),
    stripeSecretKey: str("STRIPE_SECRET_KEY"),
    stripeWebhookSecret: str("STRIPE_WEBHOOK_SECRET"),
    stripePortalConfiguration: str("STRIPE_PORTAL_CONFIGURATION"),
    anthropicAdminKey: str("ANTHROPIC_ADMIN_KEY"),
    elevenLabsApiKey: str("ELEVENLABS_API_KEY"),
    openaiApiKey: str("OPENAI_API_KEY"),
    openaiModel: str("OPENAI_MODEL") ?? "gpt-6.1-terra",
    anthropicCostWorkspace: str("ANTHROPIC_COST_WORKSPACE_ID"),
    resendApiKey: str("RESEND_API_KEY"),
    mailFrom: str("MAIL_FROM"),
    supportEmail: str("SUPPORT_EMAIL"),
    reportTimeZone: validTimeZone(str("REPORT_TIMEZONE")) ?? "Europe/Paris",
  };
}

function validTimeZone(tz?: string): string | undefined {
  if (!tz) return undefined;
  try {
    new Intl.DateTimeFormat("en", { timeZone: tz });
    return tz;
  } catch {
    return undefined;
  }
}
