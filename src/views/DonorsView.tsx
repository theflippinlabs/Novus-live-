import { createContext, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { DonorDirectory, DonorStatus, DonorSummary } from "../../shared/types";
import { api, fetchExport, saveFile } from "../api";
import { Avatar, FilterBar, Sheet } from "../components/ui";
import { useLang } from "../i18n";
import { toast } from "../store";
import { nicknameOf } from "../viewerName";

// Donor directory: who gives, how much, in which rooms, and their favourite gift.

type Lang = "en" | "fr";
const TX = {
  en: {
    periods: { 7: "7 days", 30: "30 days", 0: "All" } as Record<number, string>,
    allRooms: "All streamers",
    search: "Search a donor…",
    donors: "Donors",
    diamonds: "Diamonds",
    gifts: "Gifts",
    lives: "LIVEs",
    none: "No gifts in this period yet.",
    export: "Export to Excel (CSV)",
    preparing: "Preparing…",
    ready: "Ready — tap to save",
    total: "Total given",
    perLive: "Average per LIVE",
    share: "Share of all diamonds",
    favorite: "Favourite gift",
    rooms: "Rooms where they give",
    byGift: "Gifts by type",
    first: "First gift:",
    last: "Last gift:",
    livesN: (n: number) => `${n} LIVE${n > 1 ? "s" : ""}`,
    more: (n: number) => `Show ${n} more`,
    unknownRoom: "Other LIVE",
    podium: "Top donors",
    awards: "Awards",
    award: { loyal: "Most loyal", basket: "Biggest per LIVE", rooms: "Most rooms" },
    awardVal: { loyal: (n: number) => `${n} LIVEs`, basket: (v: string) => `${v} per LIVE`, rooms: (n: number) => `${n} rooms` },
    all: "All",
    status: { new: "New", active: "Active", cooling: "Fading", lost: "Lost" } as Record<DonorStatus, string>,
    statusLong: { new: "New donor", active: "Active donor", cooling: "To win back", lost: "Lost donor" } as Record<DonorStatus, string>,
    keep: "Keep this donor",
    since: (d: number) => (d === 0 ? "Last gift today" : `Last gift ${d} day${d > 1 ? "s" : ""} ago`),
    pace: (g: number) => (g < 1 ? "usually gives several times a day" : `usually gives every ${Math.round(g)} day${Math.round(g) > 1 ? "s" : ""}`),
    last30: "Last 30 days",
    prev30: "30 days before",
    bestLive: "Best LIVE",
    topGift: "Most expensive gift",
    perLiveHist: "Gifts LIVE by LIVE",
    allGifts: "Everything they sent",
    paid: "Diamonds = coins the viewer paid for their gifts.",
    masked: "Amounts and the rooms where donors give are hidden on subscriber accounts, for legal reasons.",
    sheetPdf: "Download the full sheet (PDF)",
    sheetFailed: "Could not create the PDF",
    advice: {
      new: "New donor: thank them by name on the next LIVE and follow them back — the second gift is the one that makes a regular.",
      active: "Regular donor: keep thanking them during the LIVE; a shout-out when they arrive keeps them coming.",
      cooling: "Giving later than usual: welcome them by name when they come back, or send a message to say they are missed.",
      lost: "No gift for a long time: a personal message from the streamer or an invitation to a special LIVE can bring them back.",
    } as Record<DonorStatus, string>,
  },
  fr: {
    periods: { 7: "7 jours", 30: "30 jours", 0: "Tout" } as Record<number, string>,
    allRooms: "Tous les livers",
    search: "Chercher un donateur…",
    donors: "Donateurs",
    diamonds: "Diamants",
    gifts: "Cadeaux",
    lives: "LIVE",
    none: "Pas encore de cadeau sur cette période.",
    export: "Exporter vers Excel (CSV)",
    preparing: "Préparation…",
    ready: "Prêt — touche pour enregistrer",
    total: "Total donné",
    perLive: "Moyenne par LIVE",
    share: "Part de tous les diamants",
    favorite: "Cadeau préféré",
    rooms: "Rooms où il donne",
    byGift: "Cadeaux par type",
    first: "Premier don :",
    last: "Dernier don :",
    livesN: (n: number) => `${n} LIVE`,
    more: (n: number) => `Voir ${n} de plus`,
    unknownRoom: "Autre LIVE",
    podium: "Top donateurs",
    awards: "Distinctions",
    award: { loyal: "Le plus fidèle", basket: "Plus gros par LIVE", rooms: "Le plus de rooms" },
    awardVal: { loyal: (n: number) => `${n} LIVE`, basket: (v: string) => `${v} par LIVE`, rooms: (n: number) => `${n} rooms` },
    all: "Tous",
    status: { new: "Nouveaux", active: "Actifs", cooling: "Relancer", lost: "Perdus" } as Record<DonorStatus, string>,
    statusLong: { new: "Nouveau donateur", active: "Donateur actif", cooling: "À relancer", lost: "Donateur perdu" } as Record<DonorStatus, string>,
    keep: "Fidéliser ce donateur",
    since: (d: number) => (d === 0 ? "Dernier don aujourd'hui" : `Dernier don il y a ${d} jour${d > 1 ? "s" : ""}`),
    pace: (g: number) => (g < 1 ? "donne d'habitude plusieurs fois par jour" : `donne d'habitude tous les ${Math.round(g)} jour${Math.round(g) > 1 ? "s" : ""}`),
    last30: "30 derniers jours",
    prev30: "30 jours d'avant",
    bestLive: "Meilleur LIVE",
    topGift: "Cadeau le plus cher",
    perLiveHist: "Ses dons LIVE par LIVE",
    allGifts: "Tout ce qu'il a envoyé",
    paid: "Diamants = pièces que le spectateur a payées pour ses cadeaux.",
    masked: "Les montants et les rooms où les donateurs jouent sont masqués sur les comptes abonnés, pour des raisons légales.",
    sheetPdf: "Télécharger la fiche complète (PDF)",
    sheetFailed: "Impossible de créer le PDF",
    advice: {
      new: "Nouveau donateur : remercie-le par son nom au prochain LIVE et suis-le en retour — c'est le 2e cadeau qui en fait un habitué.",
      active: "Donateur régulier : continue de le remercier en LIVE ; un mot quand il arrive le fait revenir.",
      cooling: "Il donne plus tard que d'habitude : accueille-le par son nom quand il revient, ou envoie-lui un message pour dire qu'il manque.",
      lost: "Plus de don depuis longtemps : un message perso du liver ou une invitation à un LIVE spécial peut le faire revenir.",
    } as Record<DonorStatus, string>,
  },
};

const TONE: Record<DonorStatus, "ok" | "warn" | "hot" | undefined> = { active: "ok", new: undefined, cooling: "warn", lost: "hot" };

const Diamond = () => <span className="gold">◆</span>;
/** Customer spaces: the server withheld amounts and rooms (the directory says `masked`). */
const Masked = createContext(false);
/** A blurred placeholder in place of a withheld amount (not the real value: the server never sent it). */
const MASK = (
  <span className="masked-num" aria-label="•••">
    8 888
  </span>
);
/** Amount formatter: the number, or the blurred placeholder when amounts are withheld. */
function useAmount(lang: Lang) {
  const masked = useContext(Masked);
  const locale = lang === "fr" ? "fr-FR" : "en-GB";
  return {
    masked,
    n: (v: number): ReactNode => (masked ? MASK : v.toLocaleString(locale)),
    /** The same, as text (labels, tooltips). */
    s: (v: number) => (masked ? "•••" : v.toLocaleString(locale)),
  };
}
const PLACE = ["first", "second", "third"] as const;
const initials = (d: DonorSummary) => (nicknameOf(d.viewer) ?? d.viewer.username).replace(/[^\p{L}\p{N}]/gu, "").slice(0, 2).toUpperCase() || "?";

/** The three biggest donors of the period, on a podium (winner in the middle). */
function DonorPodium({ donors, lang, onOpen }: { donors: DonorSummary[]; lang: Lang; onOpen: (d: DonorSummary) => void }) {
  const tx = TX[lang];
  const { n, s } = useAmount(lang);
  const top = donors.slice(0, 3);
  const order = [top[1], top[0], top[2]];
  // Awards: the leader of other ways to be a great donor (among the top 50).
  const pool = donors.slice(0, 50);
  const best = (f: (d: DonorSummary) => number, min: number) => {
    const d = [...pool].sort((a, b) => f(b) - f(a))[0];
    return d && f(d) >= min ? d : null;
  };
  const loyal = best((d) => d.lives, 2);
  const basket = best((d) => d.avgDiamondsPerLive, 1);
  const multi = best((d) => d.rooms.length, 2);
  const awards = [
    loyal ? { key: "loyal", d: loyal, v: tx.awardVal.loyal(loyal.lives) } : null,
    basket ? { key: "basket", d: basket, v: tx.awardVal.basket(s(basket.avgDiamondsPerLive)) } : null,
    multi ? { key: "rooms", d: multi, v: tx.awardVal.rooms(multi.rooms.length) } : null,
  ].filter((a): a is { key: "loyal" | "basket" | "rooms"; d: DonorSummary; v: string } => Boolean(a));

  return (
    <div className="card podium-card" style={{ marginTop: 12 }}>
      <div className="card-title">
        <span className="gold">♛</span> {tx.podium}
      </div>
      <div className="podium" role="list" aria-label={tx.podium}>
        {order.map((d, i) => {
          if (!d) return <div key={`empty${i}`} className="podium-col empty" aria-hidden="true" />;
          const rank = top.indexOf(d) + 1;
          const nick = nicknameOf(d.viewer);
          return (
            <button key={d.viewer.id} className={`podium-col ${PLACE[rank - 1]} podium-btn`} role="listitem" onClick={() => onOpen(d)} aria-label={`${rank}. ${nick ?? `@${d.viewer.username}`} — ${s(d.diamonds)}`}>
              {rank === 1 ? <div className="podium-crown" aria-hidden="true">♛</div> : null}
              <div className="podium-avatar">{d.viewer.avatarUrl ? <img src={d.viewer.avatarUrl} alt="" referrerPolicy="no-referrer" /> : initials(d)}</div>
              <div className="podium-name">{nick ?? `@${d.viewer.username}`}</div>
              <div className="podium-score money">
                {n(d.diamonds)}
                <span> ◆</span>
              </div>
              <div className="podium-sub">
                {tx.livesN(d.lives)}
                {d.favoriteGift ? ` · ${d.favoriteGift.name}` : ""}
              </div>
              <div className="podium-step">
                <span>{rank}</span>
              </div>
            </button>
          );
        })}
      </div>
      {awards.length ? (
        <>
          <div className="card-title" style={{ marginTop: 16 }}>
            {tx.awards}
          </div>
          <div className="award-list">
            {awards.map((a) => (
              <button key={a.key} className="award" onClick={() => onOpen(a.d)}>
                <span className="lb-badge">{tx.award[a.key]}</span>
                <b className="ellipsis">{nicknameOf(a.d.viewer) ?? `@${a.d.viewer.username}`}</b>
                <span className="small muted">{a.v}</span>
              </button>
            ))}
          </div>
        </>
      ) : null}
    </div>
  );
}

function DonorSheet({ d, onClose, lang, days, account, platform }: { d: DonorSummary; onClose: () => void; lang: Lang; days: number; account: string; platform: boolean }) {
  const tx = TX[lang];
  const [busy, setBusy] = useState(false);
  const [ready, setReady] = useState<File | null>(null);
  const downloadPdf = async () => {
    setBusy(true);
    setReady(null);
    try {
      const file = await fetchExport(`/donors/${encodeURIComponent(d.viewer.id)}/sheet.pdf?days=${days}${account ? `&account=${encodeURIComponent(account)}` : ""}&lang=${lang}${platform ? "&scope=platform" : ""}`, "novus-live-donateur.pdf");
      try {
        await saveFile(file);
      } catch {
        setReady(file);
      }
    } catch {
      toast(tx.sheetFailed, "warn");
    } finally {
      setBusy(false);
    }
  };
  const locale = lang === "fr" ? "fr-FR" : "en-GB";
  const { n, s, masked } = useAmount(lang);
  const date = (t: number) => new Date(t).toLocaleDateString(locale, { day: "numeric", month: "short", year: "numeric" });
  const nick = nicknameOf(d.viewer);
  const maxRoom = Math.max(1, ...d.rooms.map((r) => r.diamonds));
  const maxGift = Math.max(1, ...d.byGift.map((g) => g.diamonds));
  const maxLive = Math.max(1, ...d.history.map((h) => h.diamonds));
  const trend = d.retention.prev30 > 0 ? Math.round(((d.retention.last30 - d.retention.prev30) / d.retention.prev30) * 100) : null;
  return (
    <Sheet onClose={onClose} label={`@${d.viewer.username}`}>
      <div className="row" style={{ gap: 12, paddingRight: 44 }}>
        <Avatar viewer={d.viewer} size="lg" />
        <div style={{ minWidth: 0 }}>
          <div className="alert-user" style={{ fontSize: 19 }}>
            {nick ?? `@${d.viewer.username}`}
          </div>
          {nick ? <div className="viewer-handle">@{d.viewer.username}</div> : null}
        </div>
      </div>
      <div className="ratio-grid" style={{ marginTop: 14 }}>
        <div className="ratio">
          <b>
            {n(d.diamonds)} <Diamond />
          </b>
          <span>
            {tx.total} · {n(d.gifts)} {tx.gifts.toLowerCase()}
          </span>
        </div>
        <div className="ratio">
          <b>
            {n(d.avgDiamondsPerLive)} <Diamond />
          </b>
          <span>
            {tx.perLive} · {tx.livesN(d.lives)}
          </span>
        </div>
        <div className="ratio">
          <b>{masked ? MASK : d.share.toLocaleString(locale)} %</b>
          <span>{tx.share}</span>
        </div>
        <div className="ratio">
          <b className="ellipsis">{d.favoriteGift?.name ?? "—"}</b>
          <span>
            {tx.favorite}
            {d.favoriteGift && !masked ? ` · ×${s(d.favoriteGift.count)}` : ""}
          </span>
        </div>
      </div>

      <div className="card-title" style={{ marginTop: 16 }}>
        {tx.keep}
      </div>
      <div className="row" style={{ gap: 8, flexWrap: "wrap" }}>
        <span className={`donor-status ${d.retention.status}`}>{tx.statusLong[d.retention.status]}</span>
        <span className="small muted">
          {tx.since(d.retention.daysSinceLast)}
          {d.retention.gapDays !== null ? ` · ${tx.pace(d.retention.gapDays)}` : ""}
        </span>
      </div>
      <div className="ratio-grid" style={{ marginTop: 10 }}>
        <div className="ratio">
          <b>
            {n(d.retention.last30)} <Diamond />
          </b>
          <span>
            {tx.last30}
            {trend !== null ? <em className={trend >= 0 ? "delta-up" : "delta-down"}> {trend >= 0 ? "▲" : "▼"} {Math.abs(trend)} %</em> : null}
          </span>
        </div>
        <div className="ratio">
          <b>
            {n(d.retention.prev30)} <Diamond />
          </b>
          <span>{tx.prev30}</span>
        </div>
        <div className="ratio">
          <b>
            {n(d.retention.bestLive)} <Diamond />
          </b>
          <span>{tx.bestLive}</span>
        </div>
        <div className="ratio">
          <b className="ellipsis">{d.retention.topGift?.name ?? "—"}</b>
          <span>
            {tx.topGift}
            {d.retention.topGift && !masked ? ` · ${s(d.retention.topGift.value)} ◆` : ""}
          </span>
        </div>
      </div>
      <div className="donor-advice">💡 {tx.advice[d.retention.status]}</div>

      {d.history.length > 1 ? (
        <>
          <div className="card-title" style={{ marginTop: 16 }}>
            {tx.perLiveHist}
          </div>
          <div className="donor-bars" aria-hidden="true">
            {d.history.map((h) => (
              <span key={h.sessionId} style={{ height: `${Math.max(4, (h.diamonds / maxLive) * 100)}%` }} title={`${date(h.at)} · ${s(h.diamonds)}`} />
            ))}
          </div>
          <div className="row small muted" style={{ justifyContent: "space-between", marginTop: 4 }}>
            <span>{date(d.history[0].at)}</span>
            <span>{date(d.history[d.history.length - 1].at)}</span>
          </div>
        </>
      ) : null}

      {masked ? null : (
        <div className="card-title" style={{ marginTop: 16 }}>
          {tx.rooms}
        </div>
      )}
      {d.rooms.map((r) => (
        <div key={r.account ?? "?"} className="usage-row">
          <div className="usage-head">
            <span>{r.account ? `@${r.account}` : tx.unknownRoom}</span>
            <span>
              {n(r.diamonds)} <Diamond /> · {tx.livesN(r.lives)}
            </span>
          </div>
          <div className="usage-bar">
            <span style={{ width: `${(r.diamonds / maxRoom) * 100}%` }} />
          </div>
        </div>
      ))}

      <div className="card-title" style={{ marginTop: 16 }}>
        {tx.allGifts} · {d.byGift.length}
      </div>
      {d.byGift.map((g) => (
        <div key={g.name} className="usage-row">
          <div className="usage-head">
            <span>
              {g.name} ×{n(g.count)}
            </span>
            <span>
              {n(g.diamonds)} <Diamond />
            </span>
          </div>
          <div className="usage-bar">
            <span style={{ width: `${(g.diamonds / maxGift) * 100}%` }} />
          </div>
        </div>
      ))}

      {masked ? (
        <div className="small muted" style={{ marginTop: 16 }}>
          {tx.masked}
        </div>
      ) : (
        <button className="btn gold block" style={{ marginTop: 16 }} onClick={() => void downloadPdf()} disabled={busy}>
          {busy ? tx.preparing : `⤓ ${tx.sheetPdf}`}
        </button>
      )}
      {ready ? (
        <button className="btn block" style={{ marginTop: 8 }} onClick={() => void saveFile(ready).then(() => setReady(null))}>
          {tx.ready} · {ready.name}
        </button>
      ) : null}

      <div className="small muted" style={{ marginTop: 12 }}>{tx.paid}</div>
      <div className="small muted" style={{ marginTop: 4 }}>
        {tx.first} {date(d.firstAt)} · {tx.last} {date(d.lastAt)}
      </div>
    </Sheet>
  );
}

/** Donors fetched per request (the server sends the top ones). */
const PAGE = 100;

export function DonorsView({ platform = false }: { platform?: boolean } = {}) {
  const lang = useLang();
  const tx = TX[lang];
  const locale = lang === "fr" ? "fr-FR" : "en-GB";
  const n = (v: number) => v.toLocaleString(locale);
  const [days, setDays] = useState(0);
  const [account, setAccount] = useState("");
  const [q, setQ] = useState("");
  const [status, setStatus] = useState<DonorStatus | "all">("all");
  const [data, setData] = useState<DonorDirectory | null>(null);
  const [open, setOpen] = useState<DonorSummary | null>(null);
  const [limit, setLimit] = useState(50);
  const [busy, setBusy] = useState(false);
  const [ready, setReady] = useState<File | null>(null);
  const [rooms, setRooms] = useState<string[]>([]);

  // The server sends the top donors matching the search and status; more are fetched on demand.
  const [search, setSearch] = useState("");
  const [fetchLimit, setFetchLimit] = useState(PAGE);
  useEffect(() => {
    const t = setTimeout(() => setSearch(q.trim().replace(/^@/, "")), 350);
    return () => clearTimeout(t);
  }, [q]);
  const filters = `${days}|${account}|${search}|${status}`;
  const lastFilters = useRef("");
  useEffect(() => {
    let alive = true;
    // A new period, room, search or status shows the loading state; loading more keeps the list.
    if (lastFilters.current !== filters) {
      lastFilters.current = filters;
      setData(null);
    }
    api
      .donors(days, account, { q: search, status: status === "all" ? undefined : status, limit: fetchLimit, platform })
      .then((d) => {
        if (!alive) return;
        setData(d);
        // Keep the room list of the whole period, even when one room is selected.
        if (!account) setRooms(d.accounts);
      })
      .catch(() => alive && setData({ totals: { donors: 0, diamonds: 0, gifts: 0, lives: 0, status: { new: 0, active: 0, cooling: 0, lost: 0 } }, donors: [], accounts: [] }));
    return () => {
      alive = false;
    };
  }, [days, account, search, status, fetchLimit, filters, platform]);
  useEffect(() => {
    setFetchLimit(PAGE);
    setLimit(50);
  }, [days, account, search, status]);
  const more = data ? Math.max(0, (data.matched ?? data.donors.length) - Math.min(limit, data.donors.length)) : 0;
  const showMore = () => {
    setLimit((l) => l + 50);
    if (data && limit + 50 > data.donors.length && (data.matched ?? 0) > data.donors.length) setFetchLimit((f) => f + PAGE);
  };

  const list = useMemo(() => {
    const s = q.trim().toLowerCase().replace(/^@/, "");
    if (!data) return [];
    return data.donors.filter((d) => (status === "all" || d.retention.status === status) && (!s || d.viewer.username.toLowerCase().includes(s) || (d.viewer.displayName ?? "").toLowerCase().includes(s)));
  }, [data, q, status]);

  const exportCsv = async () => {
    setBusy(true);
    setReady(null);
    try {
      const file = await fetchExport(`/donors.csv?days=${days}${account ? `&account=${encodeURIComponent(account)}` : ""}&lang=${lang}${platform ? "&scope=platform" : ""}`, "novus-live-donateurs.csv");
      try {
        await saveFile(file);
      } catch {
        setReady(file);
      }
    } catch {
      toast(lang === "fr" ? "Export impossible" : "Export failed", "warn");
    } finally {
      setBusy(false);
    }
  };

  // Customer spaces: amounts and rooms withheld by the server (blurred placeholders here).
  const masked = Boolean(data?.masked);
  return (
    <Masked.Provider value={masked}>
      <div className="row wrap" style={{ gap: 8 }}>
        {[7, 30, 0].map((d) => (
          <button key={d} className={`chip ${days === d ? "on" : ""}`} onClick={() => setDays(d)} style={{ minHeight: 36 }}>
            {tx.periods[d]}
          </button>
        ))}
        <span className="spacer" />
        <select className="input donor-room" value={account} onChange={(e) => setAccount(e.target.value)} aria-label={tx.allRooms}>
          <option value="">{tx.allRooms}</option>
          {rooms.map((a) => (
            <option key={a} value={a}>
              @{a}
            </option>
          ))}
        </select>
      </div>

      {data ? (
        <div className="copilot-stats" style={{ marginTop: 12 }}>
          <div>
            <b>{n(data.totals.donors)}</b>
            <span>{tx.donors}</span>
          </div>
          <div>
            <b>
              {masked ? MASK : n(data.totals.diamonds)} <Diamond />
            </b>
            <span>{tx.diamonds}</span>
          </div>
          <div>
            <b>{n(data.totals.lives)}</b>
            <span>{tx.lives}</span>
          </div>
        </div>
      ) : null}

      {data && data.donors.length && !q && status === "all" ? <DonorPodium donors={data.donors} lang={lang} onOpen={setOpen} /> : null}

      {data && data.totals.donors ? (
        <div style={{ marginTop: 12 }}>
          <FilterBar<DonorStatus | "all">
            label={tx.keep}
            value={status}
            onChange={(v) => {
              setStatus(v);
              setLimit(50);
            }}
            options={[
              { value: "all", label: tx.all, count: data.totals.donors },
              ...(["active", "new", "cooling", "lost"] as DonorStatus[]).map((k) => ({ value: k, label: tx.status[k], count: data.totals.status[k], tone: TONE[k] })),
            ]}
          />
        </div>
      ) : null}

      <input className="input" type="search" style={{ marginTop: 12 }} placeholder={tx.search} value={q} onChange={(e) => setQ(e.target.value)} aria-label={tx.search} autoCapitalize="off" autoCorrect="off" />

      <div className="card" style={{ marginTop: 12, padding: "2px 12px" }}>
        {!data ? <div className="empty">…</div> : list.length === 0 ? <div className="empty">{tx.none}</div> : null}
        {list.slice(0, limit).map((d) => {
          const rank = data ? data.donors.indexOf(d) + 1 : 0;
          const nick = nicknameOf(d.viewer);
          return (
            <button key={d.viewer.id} className="list-row donor-row" style={{ width: "100%", textAlign: "left" }} onClick={() => setOpen(d)}>
              <span className="rank-n">{rank}</span>
              <Avatar viewer={d.viewer} />
              <div style={{ flex: 1, minWidth: 0 }}>
                <b className="ellipsis">{nick ?? `@${d.viewer.username}`}</b>
                <div className="small muted ellipsis">
                  {nick ? `@${d.viewer.username} · ` : ""}
                  {d.rooms
                    .slice(0, 3)
                    .map((r) => (r.account ? `@${r.account}` : tx.unknownRoom))
                    .join(" · ")}
                  {d.rooms.length > 3 ? ` +${d.rooms.length - 3}` : ""}
                </div>
              </div>
              <div style={{ textAlign: "right", flex: "none" }}>
                <b>
                  {masked ? MASK : n(d.diamonds)} <Diamond />
                </b>
                <div className="small muted">
                  <span className={`donor-status ${d.retention.status}`}>{tx.status[d.retention.status]}</span> {tx.livesN(d.lives)}
                </div>
              </div>
            </button>
          );
        })}
        {list.length > limit || more > 0 ? (
          <button className="btn block" style={{ margin: "10px 0" }} onClick={showMore}>
            {tx.more(Math.min(50, Math.max(list.length - limit, more)))}
          </button>
        ) : null}
      </div>

      {masked ? (
        <div className="small muted" style={{ marginTop: 12 }}>
          {tx.masked}
        </div>
      ) : data && data.donors.length ? (
        <>
          <button className="btn block" style={{ marginTop: 12 }} onClick={exportCsv} disabled={busy}>
            {busy ? tx.preparing : `⤓ ${tx.export}`}
          </button>
          {ready ? (
            <button className="btn gold block" style={{ marginTop: 8 }} onClick={() => void saveFile(ready).then(() => setReady(null))}>
              {tx.ready} · {ready.name}
            </button>
          ) : null}
        </>
      ) : null}

      {open ? <DonorSheet d={open} onClose={() => setOpen(null)} lang={lang} days={days} account={account} platform={platform} /> : null}
    </Masked.Provider>
  );
}
