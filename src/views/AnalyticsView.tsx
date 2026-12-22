import { StatsInsightsPanel } from "../components/StatsInsights";
import { DonorsView } from "./DonorsView";
import { LeaderboardView } from "./LeaderboardView";
import { useCallback, useEffect, useState } from "react";
import type { AnalyticsSummary, Category, HistoryEntry, StatsInsights } from "../../shared/types";
import { SafetySheet } from "../components/SafetyPanel";
import { api, fetchExport, saveFile } from "../api";
import { BarChart, LineChart } from "../components/Charts";
import { Avatar, Segmented } from "../components/ui";
import { useCan } from "../permissions";
import { categoryLabel, severityLabel, tr, useLang, useT } from "../i18n";
import { duration, hm } from "../format";
import { openViewer, toast, useStore } from "../store";
import { VideoCard } from "../components/VideoCard";

const TX = {
  en: {
    thisLive: "This LIVE",
    history: "History",
    audience: "Audience",
    peakViewers: "Peak viewers",
    avgViewers: "Avg. viewers",
    joins: "Joins",
    follows: "Follows",
    seen: "Seen viewers",
    seenHint: "TikTok only reports viewers who chat, gift, follow, or part of the joins — silent viewers are counted in the viewer number but not listed.",
    gifts: "Gifts",
    diamonds: "Diamonds",
    donors: "Donors",
    topDonors: "Top donors",
    byType: "By gift",
    viewersChart: "Viewers",
    export: "Export",
    pdf: "PDF report",
    csv: "Messages (CSV)",
    chat: "Conversation",
    chatPdf: "PDF",
    chatTxt: "Text (emoji)",
    chatHint: "The whole chat of this LIVE, every message in order.",
    preparing: "Preparing…",
    ready: "Ready — tap to save",
    noHistory: "No LIVE recorded yet. Every LIVE Novus follows (and every demo) is saved here automatically.",
    showDemos: "Show demos",
    onlyVideos: "Videos only",
    video: "Video",
    noVideos: "No recorded LIVE yet. Turn on recording for an account in Settings › TikTok accounts (Video option).",
    back: "History",
    live: "LIVE",
    ended: "Ended",
    interrupted: "Interrupted",
    interruptedHint: "The server restarted during this LIVE: statistics are those of the last save (at most one minute before).",
    msgs: "msgs",
    noSession: "No LIVE running in this room — past LIVEs are in History.",
  },
  fr: {
    thisLive: "Ce LIVE",
    history: "Historique",
    audience: "Audience",
    peakViewers: "Pic spectateurs",
    avgViewers: "Moy. spectateurs",
    joins: "Arrivées",
    follows: "Abonnés",
    seen: "Spectateurs vus",
    seenHint: "TikTok ne signale que ceux qui écrivent, offrent, suivent, ou une partie des arrivées — les spectateurs silencieux comptent dans le nombre de spectateurs mais ne sont pas listés.",
    gifts: "Cadeaux",
    diamonds: "Diamants",
    donors: "Donateurs",
    topDonors: "Meilleurs donateurs",
    byType: "Par cadeau",
    viewersChart: "Spectateurs",
    export: "Exporter",
    pdf: "Rapport PDF",
    csv: "Messages (CSV)",
    chat: "Conversation",
    chatPdf: "PDF",
    chatTxt: "Texte (emojis)",
    chatHint: "Tout le chat de ce LIVE, chaque message dans l'ordre.",
    preparing: "Préparation…",
    ready: "Prêt — touche pour enregistrer",
    noHistory: "Aucun LIVE enregistré pour l'instant. Chaque LIVE suivi par Novus (et chaque démo) est sauvegardé ici automatiquement.",
    showDemos: "Afficher les démos",
    onlyVideos: "Vidéos seulement",
    video: "Vidéo",
    noVideos: "Aucun LIVE enregistré en vidéo pour l'instant. Active l'enregistrement d'un compte dans Réglages › Comptes TikTok (option Vidéo).",
    back: "Historique",
    live: "EN LIVE",
    ended: "Terminé",
    interrupted: "Interrompu",
    interruptedHint: "Le serveur a redémarré pendant ce LIVE : les statistiques sont celles de la dernière sauvegarde (au plus une minute avant).",
    msgs: "msgs",
    noSession: "Pas de LIVE en cours dans cet espace — les LIVE passés sont dans Historique.",
  },
};

/** "2 h 05" / "12 min 30" — reads as a length, not a clock time. */
function longDuration(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  return h ? `${h} h ${String(m).padStart(2, "0")}` : `${m} min ${String(s % 60).padStart(2, "0")}`;
}

function Kpi({ v, l }: { v: string | number; l: string }) {
  return (
    <div className="stat">
      <div className="v">{v}</div>
      <div className="l">{l}</div>
    </div>
  );
}

/** PDF / CSV export. Keeps the file when the phone asks for a fresh tap before sharing. */
const EXPORTS = { pdf: "report.pdf", csv: "messages.csv", chatPdf: "chat.pdf", chatTxt: "chat.txt" } as const;
type Kind = keyof typeof EXPORTS;

function ExportCard({ sessionId }: { sessionId: string }) {
  const lang = useLang();
  const tx = TX[lang];
  const [busy, setBusy] = useState<Kind | null>(null);
  const [ready, setReady] = useState<File | null>(null);
  // Language of the files, and the chat translated into it.
  const [docLang, setDocLang] = useState<"fr" | "en">(lang);
  const [translate, setTranslate] = useState(false);
  const fr = lang === "fr";

  const run = async (kind: Kind) => {
    setBusy(kind);
    setReady(null);
    try {
      const path = `/history/${encodeURIComponent(sessionId)}/${EXPORTS[kind]}?lang=${docLang}${translate && kind !== "pdf" ? "&translate=1" : ""}`;
      const file = await fetchExport(path, `novus-live-${EXPORTS[kind]}`);
      try {
        await saveFile(file);
      } catch {
        setReady(file);
      }
    } catch {
      toast(lang === "fr" ? "Export impossible" : "Export failed", "warn");
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="card">
      <div className="card-title">
        <span className="gold">◆</span> {tx.export}
      </div>
      <div className="row wrap" style={{ gap: 10, marginBottom: 10 }}>
        <Segmented<"fr" | "en">
          label={fr ? "Langue des fichiers" : "Language of the files"}
          value={docLang}
          options={[
            { value: "fr", label: "Français" },
            { value: "en", label: "English" },
          ]}
          onChange={setDocLang}
          gold
        />
        <label className="row small" style={{ gap: 6 }}>
          <input type="checkbox" checked={translate} onChange={(e) => setTranslate(e.target.checked)} />
          {fr ? `Traduire les messages du chat en ${docLang === "fr" ? "français" : "anglais"}` : `Translate chat messages into ${docLang === "fr" ? "French" : "English"}`}
        </label>
      </div>
      {translate ? (
        <div className="small muted" style={{ marginBottom: 8 }}>
          {fr
            ? "Chaque message est suivi de sa traduction (traduction automatique, l'original reste). Compte dans le quota IA du mois ; un long LIVE peut prendre une minute."
            : "Each message is followed by its translation (machine translation, the original stays). Counts in this month's AI allowance; a long LIVE can take a minute."}
        </div>
      ) : null}
      <div className="grid-2">
        <button className="btn gold" onClick={() => run("pdf")} disabled={busy !== null}>
          {busy === "pdf" ? tx.preparing : `⤓ ${tx.pdf}`}
        </button>
        <button className="btn" onClick={() => run("csv")} disabled={busy !== null}>
          {busy === "csv" ? tx.preparing : `⤓ ${tx.csv}`}
        </button>
      </div>
      <div className="card-title" style={{ marginTop: 14 }}>
        {tx.chat}
      </div>
      <div className="small muted" style={{ marginBottom: 8 }}>
        {tx.chatHint}
      </div>
      <div className="grid-2">
        <button className="btn gold" onClick={() => run("chatPdf")} disabled={busy !== null}>
          {busy === "chatPdf" ? tx.preparing : `⤓ ${tx.chatPdf}`}
        </button>
        <button className="btn" onClick={() => run("chatTxt")} disabled={busy !== null}>
          {busy === "chatTxt" ? tx.preparing : `⤓ ${tx.chatTxt}`}
        </button>
      </div>
      {ready ? (
        <button className="btn block" style={{ marginTop: 10 }} onClick={() => void saveFile(ready).then(() => setReady(null))}>
          {tx.ready} · {ready.name}
        </button>
      ) : null}
    </div>
  );
}

/** Full statistics of one LIVE (running or from history). */
function AnalyticsBody({ d, sessionId, interactive, insights }: { d: AnalyticsSummary; sessionId?: string; interactive: boolean; insights?: StatsInsights | null }) {
  const t = useT();
  const lang = useLang();
  const tx = TX[lang];
  const [mode, setMode] = useState<"chart" | "table">("chart");
  const cats = Object.entries(d.categoryCounts).sort((a, b) => (b[1] ?? 0) - (a[1] ?? 0)) as [Category, number][];
  const catMax = Math.max(1, ...cats.map(([, n]) => n));
  const n = (v: number) => v.toLocaleString(lang === "fr" ? "fr-FR" : "en-GB");
  const hasViewers = d.buckets.some((b) => (b.viewers ?? 0) > 0);

  return (
    <>
      {sessionId ? <VideoCard sessionId={sessionId} /> : null}
      <div className="card">
        <div className="card-title">
          <span className="gold">◆</span> {d.session ? tr(d.session.title, lang) : "—"}
          <span className="spacer" />
          <span className="mono">{duration(d.durationMs)}</span>
        </div>
        <div className="stat-grid">
          <Kpi v={n(d.totals.messages)} l={t("totalMessages")} />
          <Kpi v={n(d.totals.uniqueChatters)} l={t("uniqueChatters")} />
          <Kpi v={d.peak ? `${d.peak.messages}` : "—"} l={`${t("peak")}${d.peak ? ` ${hm(d.peak.t)}` : ""}`} />
          <Kpi v={d.totals.alerts} l={t("alerts")} />
          <Kpi v={d.totals.critical} l={severityLabel("critical", lang)} />
          <Kpi v={d.totals.warnings} l={severityLabel("warning", lang)} />
          <Kpi v={d.totals.muteRecommendations} l={t("muteRecs")} />
          <Kpi v={d.totals.blockRecommendations + d.totals.reportRecommendations} l={t("blockRecs")} />
          <Kpi v={d.avgResponseTimeMs !== null ? `${(d.avgResponseTimeMs / 1000).toFixed(1)}s` : "—"} l={t("responseTime")} />
        </div>
      </div>

      {insights ? <StatsInsightsPanel insights={insights} sessionId={sessionId} /> : null}

      {d.audience ? (
        <div className="card">
          <div className="card-title">{tx.audience}</div>
          <div className="stat-grid">
            <Kpi v={n(d.audience.peakViewers)} l={`${tx.peakViewers}${d.audience.peakAt ? ` ${hm(d.audience.peakAt)}` : ""}`} />
            <Kpi v={d.audience.avgViewers !== null ? n(d.audience.avgViewers) : "—"} l={tx.avgViewers} />
            <Kpi v={n(d.audience.seenViewers)} l={tx.seen} />
            <Kpi v={n(d.audience.joins)} l={tx.joins} />
            <Kpi v={n(d.audience.follows)} l={tx.follows} />
          </div>
          <div className="small muted" style={{ marginTop: 8 }}>
            {tx.seenHint}
          </div>
        </div>
      ) : null}

      {d.gifts ? (
        <div className="card">
          <div className="card-title">{tx.gifts}</div>
          <div className="stat-grid">
            <Kpi v={n(d.gifts.total)} l={tx.gifts} />
            <Kpi v={n(d.gifts.diamonds)} l={tx.diamonds} />
            <Kpi v={n(d.gifts.senders)} l={tx.donors} />
          </div>
          {d.gifts.top.length ? (
            <>
              <div className="small muted" style={{ margin: "12px 0 4px" }}>
                {tx.topDonors}
              </div>
              {d.gifts.top.map((g, i) => (
                <div key={g.viewer.id} className="rank">
                  <span className="n">{i + 1}</span>
                  <span className="t">@{g.viewer.username}</span>
                  <span className="c">
                    {g.gifts} · {n(g.diamonds)} <span className="gold">◆</span>
                  </span>
                </div>
              ))}
            </>
          ) : null}
          {d.gifts.byName.length ? (
            <>
              <div className="small muted" style={{ margin: "12px 0 4px" }}>
                {tx.byType}
              </div>
              <div className="chips">
                {d.gifts.byName.map((g) => (
                  <span key={g.name} className="chip">
                    {g.name} ×{g.count}
                  </span>
                ))}
              </div>
            </>
          ) : null}
        </div>
      ) : null}

      <div className="row">
        <span className="spacer" />
        <Segmented
          label={t("displayLabel")}
          value={mode}
          onChange={setMode}
          options={[
            { value: "chart", label: t("chart") },
            { value: "table", label: t("table") },
          ]}
        />
      </div>

      {mode === "chart" ? (
        <>
          <div className="card">
            <div className="card-title">{t("msgPerMinute")}</div>
            <BarChart label={t("msgPerMinute")} data={d.buckets.map((b) => ({ t: b.t, v: b.messages }))} format={(p) => `${hm(p.t)} · ${p.v} ${t("msgShort")}`} />
          </div>
          {hasViewers ? (
            <div className="card">
              <div className="card-title">{tx.viewersChart}</div>
              <LineChart label={tx.viewersChart} data={d.buckets.map((b) => ({ t: b.t, v: b.viewers ?? 0 }))} format={(p) => `${hm(p.t)} · ${p.v}`} />
            </div>
          ) : null}
          <div className="card">
            <div className="card-title">{t("toxicityTrend")}</div>
            <LineChart label={t("toxicityTrend")} data={d.buckets.map((b) => ({ t: b.t, v: b.toxicity }))} color="#f58a34" format={(p) => `${hm(p.t)} · ${p.v}%`} />
          </div>
        </>
      ) : (
        <div className="card" style={{ overflowX: "auto" }}>
          <table className="data-table">
            <thead>
              <tr>
                <th>{t("colMinute")}</th>
                {hasViewers ? <th>{tx.viewersChart}</th> : null}
                <th>{t("colMessages")}</th>
                <th>{t("alerts")}</th>
                <th>{t("colToxic")}</th>
                <th>{t("colAvgRisk")}</th>
              </tr>
            </thead>
            <tbody>
              {d.buckets.map((b) => (
                <tr key={b.t}>
                  <td>{hm(b.t)}</td>
                  {hasViewers ? <td>{b.viewers ?? 0}</td> : null}
                  <td>{b.messages}</td>
                  <td>{b.alerts}</td>
                  <td>{b.toxicity}</td>
                  <td>{b.avgRisk}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {cats.length ? (
        <div className="card">
          <div className="card-title">{t("categories")}</div>
          {cats.map(([c, v]) => (
            <div key={c} className="bar-row">
              <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{categoryLabel(c, lang)}</span>
              <div className="bar-track">
                <div className="bar-fill" style={{ width: `${(v / catMax) * 100}%` }} />
              </div>
              <span className="mono small" style={{ textAlign: "right" }}>
                {v}
              </span>
            </div>
          ))}
        </div>
      ) : null}

      <div className="card">
        <div className="card-title">{t("topParticipants")}</div>
        {d.topParticipants.length === 0 ? <div className="muted">—</div> : null}
        {d.topParticipants.map((p) =>
          interactive ? (
            <button key={p.viewer.id} className="list-row" style={{ width: "100%", textAlign: "left" }} onClick={() => openViewer(p.viewer.id)}>
              <Avatar viewer={p.viewer} />
              <span style={{ flex: 1 }}>@{p.viewer.username}</span>
              <span className="mono small">{p.messages}</span>
            </button>
          ) : (
            <div key={p.viewer.id} className="list-row">
              <Avatar viewer={p.viewer} />
              <span style={{ flex: 1 }}>@{p.viewer.username}</span>
              <span className="mono small">{p.messages}</span>
            </div>
          ),
        )}
      </div>

      <div className="card">
        <div className="card-title">{t("topQuestions")}</div>
        {d.topQuestions.length === 0 ? <div className="muted">—</div> : null}
        {d.topQuestions.map((q, i) => (
          <div key={q.id} className="rank">
            <span className="n">{i + 1}</span>
            <span className="t">{q.question}</span>
            <span className="c">×{q.count}</span>
          </div>
        ))}
      </div>

      {d.topTopics.length ? (
        <div className="card">
          <div className="card-title">{t("topTopics")}</div>
          <div className="chips">
            {d.topTopics.map((tp) => (
              <span key={tp.topic} className="chip">
                {tp.topic} · {tp.count}
              </span>
            ))}
          </div>
        </div>
      ) : null}

      {sessionId ? <ExportCard sessionId={sessionId} /> : null}
    </>
  );
}

function CurrentLive() {
  const lang = useLang();
  const session = useStore((s) => s.session);
  const room = useStore((s) => s.room);
  const [data, setData] = useState<AnalyticsSummary | null>(null);
  const [insights, setInsights] = useState<StatsInsights | null>(null);

  const load = useCallback(() => {
    api
      .analytics()
      .then(setData)
      .catch(() => undefined);
    api
      .insights()
      .then(setInsights)
      .catch(() => undefined);
  }, []);

  useEffect(() => {
    load();
    const id = setInterval(load, 8000);
    return () => clearInterval(id);
  }, [load, session?.id, session?.status, room]);

  if (!data) return <div className="empty">…</div>;
  if (!data.session) return <div className="empty">{TX[lang].noSession}</div>;
  return <AnalyticsBody d={data} sessionId={data.session.id} interactive insights={insights} />;
}

function StatusBadge({ e }: { e: HistoryEntry }) {
  const tx = TX[useLang()];
  const cls = e.status === "live" ? "bad" : e.status === "interrupted" ? "gold" : "good";
  return <span className={`state-badge ${cls}`} style={{ fontSize: 10 }}>{tx[e.status]}</span>;
}

function HistoryList({ onOpen }: { onOpen: (id: string) => void }) {
  const lang = useLang();
  const tx = TX[lang];
  const [entries, setEntries] = useState<HistoryEntry[] | null>(null);
  const [demos, setDemos] = useState(false);
  const [onlyVideos, setOnlyVideos] = useState(false);
  const locale = lang === "fr" ? "fr-FR" : "en-GB";
  const fmt = new Intl.DateTimeFormat(locale, { weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
  const n = (v: number) => v.toLocaleString(locale);

  useEffect(() => {
    const load = () =>
      api
        .history()
        .then((r) => setEntries(r.entries))
        .catch(() => setEntries((e) => e ?? []));
    load();
    const id = setInterval(load, 15000);
    return () => clearInterval(id);
  }, []);

  if (!entries) return <div className="empty">…</div>;
  const shown = entries.filter((e) => (demos || e.source !== "demo") && (!onlyVideos || e.video));
  return (
    <>
      <div className="row small muted" style={{ gap: 14, justifyContent: "flex-end" }}>
        <label className="row" style={{ gap: 6 }}>
          <input type="checkbox" checked={onlyVideos} onChange={(e) => setOnlyVideos(e.target.checked)} /> ▶ {tx.onlyVideos}
        </label>
        <label className="row" style={{ gap: 6 }}>
          <input type="checkbox" checked={demos} onChange={(e) => setDemos(e.target.checked)} /> {tx.showDemos}
        </label>
      </div>
      <SafetySummaryCard />
      {shown.length === 0 ? <div className="card muted">{onlyVideos ? tx.noVideos : tx.noHistory}</div> : null}
      {shown.map((e) => (
        <button key={e.sessionId} className="card history-row" onClick={() => onOpen(e.sessionId)}>
          <div className="row" style={{ gap: 8 }}>
            <b style={{ flex: 1, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{tr(e.title, lang)}</b>
            {e.video ? <span className="state-badge gold" style={{ fontSize: 10 }}>▶ {tx.video}</span> : null}
            <StatusBadge e={e} />
          </div>
          <div className="small muted" style={{ marginTop: 2 }}>
            {fmt.format(e.startedAt)} · {longDuration(e.durationMs)}
          </div>
          <div className="history-stats">
            <span>👥 {n(e.peakViewers)}</span>
            <span>💬 {n(e.messages)}</span>
            <span>🎁 {n(e.gifts)}</span>
            <span><span className="gold">◆</span> {n(e.diamonds)}</span>
            <span>⚠ {n(e.alerts)}</span>
            {e.safety ? (
              <span className={e.safety.critical ? "safety-count hot" : "safety-count"}>
                🛡 {lang === "fr" ? "Sécurité" : "Safety"} {n(e.safety.total)}
              </span>
            ) : null}
          </div>
        </button>
      ))}
    </>
  );
}

/** Safety events of one past LIVE: count, and the timeline with context on tap. */
function SafetyHistoryCard({ entry }: { entry: HistoryEntry }) {
  const lang = useLang();
  const fr = lang === "fr";
  const [open, setOpen] = useState(false);
  if (!entry.safety)
    return (
      <div className="card small muted">
        🛡 {fr ? "Sécurité : non suivie pour ce LIVE (enregistré avant le suivi des événements de sécurité)." : "Safety: not tracked for this LIVE (recorded before safety events were captured)."}
      </div>
    );
  const s = entry.safety;
  return (
    <>
      <button className="card history-row" onClick={() => setOpen(true)} style={{ textAlign: "left" }}>
        <div className="row" style={{ gap: 8 }}>
          <b style={{ flex: 1 }}>
            🛡 {fr ? "Événements de sécurité" : "Safety events"} : {s.total}
          </b>
          <span className="small muted">{fr ? "Voir →" : "View →"}</span>
        </div>
        <div className="small muted" style={{ marginTop: 2 }}>
          {s.total
            ? `${fr ? "Avertissements" : "Warnings"} ${s.warnings} · Restrictions ${s.restrictions} · ${fr ? "Critiques" : "Critical"} ${s.critical} · ${fr ? "Capturé par NOVUS LIVE" : "Captured by NOVUS LIVE"}`
            : fr
              ? "Aucun événement de sécurité détecté."
              : "No safety events detected."}
        </div>
      </button>
      {open ? <SafetySheet sessionId={entry.sessionId} onClose={() => setOpen(false)} /> : null}
    </>
  );
}

/** Safety totals over the LIVEs captured since safety events exist (per LIVE and per streaming hour). */
function SafetySummaryCard() {
  const lang = useLang();
  const fr = lang === "fr";
  const [d, setD] = useState<Awaited<ReturnType<typeof api.safetySummary>> | null>(null);
  useEffect(() => {
    api
      .safetySummary()
      .then(setD)
      .catch(() => undefined);
  }, []);
  if (!d || !d.lives) return null;
  const num = (v: number | null) => (v === null ? "—" : v.toLocaleString(fr ? "fr-FR" : "en-GB"));
  return (
    <div className="card">
      <div className="card-title">🛡 {fr ? "Sécurité des LIVE" : "LIVE safety"}</div>
      <div className="hub-kpis">
        <div className="hub-kpi">
          <div className="v">{d.totals.total}</div>
          <div className="l">{fr ? "Événements" : "Events"}</div>
        </div>
        <div className="hub-kpi">
          <div className="v">{d.totals.warnings}</div>
          <div className="l">{fr ? "Avertis." : "Warnings"}</div>
        </div>
        <div className="hub-kpi">
          <div className="v">{d.totals.restrictions}</div>
          <div className="l">Restrict.</div>
        </div>
        <div className={`hub-kpi ${d.totals.critical ? "hot" : ""}`}>
          <div className="v">{d.totals.critical}</div>
          <div className="l">{fr ? "Critiques" : "Critical"}</div>
        </div>
      </div>
      <div className="small muted" style={{ marginTop: 8 }}>
        {num(d.perLive)} {fr ? "par LIVE" : "per LIVE"} · {num(d.perHour)} {fr ? "par heure de LIVE" : "per streaming hour"} · {d.lives} LIVE {fr ? "suivis" : "tracked"}
      </div>
    </div>
  );
}

function HistoryDetail({ id, onBack }: { id: string; onBack: () => void }) {
  const tx = TX[useLang()];
  const [detail, setDetail] = useState<{ entry: HistoryEntry; analytics: AnalyticsSummary } | null>(null);
  const [insights, setInsights] = useState<StatsInsights | null>(null);
  const [error, setError] = useState(false);
  useEffect(() => {
    api
      .historyDetail(id)
      .then(setDetail)
      .catch(() => setError(true));
    api
      .historyInsights(id)
      .then(setInsights)
      .catch(() => undefined);
  }, [id]);
  return (
    <>
      <button className="btn sm" onClick={onBack} style={{ alignSelf: "flex-start" }}>
        ← {tx.back}
      </button>
      {error ? <div className="card muted">—</div> : null}
      {!detail && !error ? <div className="empty">…</div> : null}
      {detail ? (
        <>
          {detail.entry.status === "interrupted" ? <div className="card small muted">{tx.interruptedHint}</div> : null}
          <SafetyHistoryCard entry={detail.entry} />
          <AnalyticsBody d={detail.analytics} sessionId={detail.entry.sessionId} interactive={false} insights={insights} />
        </>
      ) : null}
    </>
  );
}

export function AnalyticsView() {
  const t = useT();
  const lang = useLang();
  const tx = TX[lang];
  const [tab, setTab] = useState<"current" | "history" | "ranking">("current");
  const [board, setBoard] = useState<"streamers" | "donors">("streamers");
  // The platform owner can rank over every space's data (customers' followed streamers included).
  const admin = useStore((s) => Boolean(s.me?.admin));
  const [scope, setScope] = useState<"mine" | "platform">("mine");
  const platform = admin && scope === "platform";
  const [openId, setOpenId] = useState<string | null>(null);
  const canHistory = useCan("history");

  if (!canHistory)
    return (
      <div className="scroll">
        <div className="narrow stack">
          <CurrentLive />
        </div>
      </div>
    );

  return (
    <div className="scroll">
      <div className="narrow stack">
        <Segmented
          label={t("analytics")}
          value={tab}
          onChange={(v) => {
            setTab(v);
            setOpenId(null);
          }}
          options={[
            { value: "current", label: tx.thisLive },
            { value: "history", label: tx.history },
            { value: "ranking", label: lang === "fr" ? "Classements" : "Rankings" },
          ]}
          gold
        />
        {tab === "current" ? <CurrentLive /> : tab === "ranking" ? (
          <>
            <Segmented
              label={lang === "fr" ? "Classement" : "Ranking"}
              value={board}
              onChange={setBoard}
              options={[
                { value: "streamers", label: lang === "fr" ? "Liveurs" : "Streamers" },
                { value: "donors", label: lang === "fr" ? "Donateurs" : "Donors" },
              ]}
            />
            {admin ? (
              <Segmented
                label={lang === "fr" ? "Données" : "Data"}
                value={scope}
                onChange={setScope}
                options={[
                  { value: "mine", label: lang === "fr" ? "Mon espace" : "My space" },
                  { value: "platform", label: lang === "fr" ? "Toute la plateforme" : "Whole platform" },
                ]}
              />
            ) : null}
            {board === "donors" ? <DonorsView key={scope} platform={platform} /> : <LeaderboardView key={scope} platform={platform} />}
          </>
        ) : openId ? <HistoryDetail id={openId} onBack={() => setOpenId(null)} /> : <HistoryList onOpen={setOpenId} />}
      </div>
    </div>
  );
}
