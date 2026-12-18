import PDFDocument from "pdfkit";
import type { DonorStatus, DonorSummary } from "../../shared/types";
import type { GiftLedgerRow } from "../persistence/Repository";
import { pdfText } from "./pdf";

/*
 * A donor's full sheet as a PDF that looks like the donor sheet of the app (src/views/DonorsView.tsx,
 * DonorSheet): phone-width dark pages, the same colours (src/styles.css), the same cards, status
 * pill, advice, LIVE-by-LIVE bars, rooms and gifts with their bars, then every LIVE where they gave.
 */

type Lang = "en" | "fr";

// src/styles.css
const C = {
  bg: "#0c0b0d", // sheet background (--bg-2)
  surface2: "#17161a",
  surface3: "#1e1d22",
  border: "#29262b",
  text: "#f1ece4",
  text2: "#b2aaa0",
  text3: "#7d766d",
  platinum: "#e8dcc6",
  gold: "#d9ae6a",
  ok: "#8fcf8a",
  warning: "#f58a34",
  lost: "#ff8b98",
};
const STATUS_COLOR: Record<DonorStatus, string> = { active: C.ok, new: C.gold, cooling: C.warning, lost: C.lost };
const TONES = ["#d9d9e0", "#b8b8c2", "#c9a55a", "#a89a80", "#cfc6b0", "#9d9da8", "#e0cfa0", "#bfb3a0"];
const hash = (s: string) => {
  let h = 0;
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0;
  return Math.abs(h);
};

// The app's wording (DonorsView TX), plus the PDF-only lines.
const T = {
  en: {
    title: "Donor sheet",
    total: "Total given",
    gifts: "gifts",
    perLive: "Average per LIVE",
    share: "Share of all diamonds",
    favorite: "Favourite gift",
    keep: "Keep this donor",
    statusLong: { new: "New donor", active: "Active donor", cooling: "To win back", lost: "Lost donor" } as Record<DonorStatus, string>,
    since: (d: number) => (d === 0 ? "Last gift today" : `Last gift ${d} day${d > 1 ? "s" : ""} ago`),
    pace: (g: number) => (g < 1 ? "usually gives several times a day" : `usually gives every ${Math.round(g)} day${Math.round(g) > 1 ? "s" : ""}`),
    last30: "Last 30 days",
    prev30: "30 days before",
    bestLive: "Best LIVE",
    topGift: "Most expensive gift",
    perLiveHist: "Gifts LIVE by LIVE",
    rooms: "Rooms where they give",
    allGifts: "Everything they sent",
    history: "Every LIVE where they gave",
    unknownRoom: "Other LIVE",
    livesN: (n: number) => `${n} LIVE${n > 1 ? "s" : ""}`,
    giftsN: (n: string) => `${n} gifts`,
    paid: "Diamonds = coins the viewer paid for their gifts.",
    first: "First gift:",
    last: "Last gift:",
    period: (days: number) => (days ? `Last ${days} days` : "All recorded LIVEs"),
    note: "Only LIVEs followed and recorded by NOVUS LIVE are counted: TikTok does not publish a viewer's gifts in other LIVEs.",
    advice: {
      new: "New donor: thank them by name on the next LIVE and follow them back — the second gift is the one that makes a regular.",
      active: "Regular donor: keep thanking them during the LIVE; a shout-out when they arrive keeps them coming.",
      cooling: "Giving later than usual: welcome them by name when they come back, or send a message to say they are missed.",
      lost: "No gift for a long time: a personal message from the streamer or an invitation to a special LIVE can bring them back.",
    } as Record<DonorStatus, string>,
  },
  fr: {
    title: "Fiche donateur",
    total: "Total donné",
    gifts: "cadeaux",
    perLive: "Moyenne par LIVE",
    share: "Part de tous les diamants",
    favorite: "Cadeau préféré",
    keep: "Fidéliser ce donateur",
    statusLong: { new: "Nouveau donateur", active: "Donateur actif", cooling: "À relancer", lost: "Donateur perdu" } as Record<DonorStatus, string>,
    since: (d: number) => (d === 0 ? "Dernier don aujourd'hui" : `Dernier don il y a ${d} jour${d > 1 ? "s" : ""}`),
    pace: (g: number) => (g < 1 ? "donne d'habitude plusieurs fois par jour" : `donne d'habitude tous les ${Math.round(g)} jour${Math.round(g) > 1 ? "s" : ""}`),
    last30: "30 derniers jours",
    prev30: "30 jours d'avant",
    bestLive: "Meilleur LIVE",
    topGift: "Cadeau le plus cher",
    perLiveHist: "Ses dons LIVE par LIVE",
    rooms: "Rooms où il donne",
    allGifts: "Tout ce qu'il a envoyé",
    history: "Tous les LIVE où il a donné",
    unknownRoom: "Autre LIVE",
    livesN: (n: number) => `${n} LIVE`,
    giftsN: (n: string) => `${n} cadeaux`,
    paid: "Diamants = pièces que le spectateur a payées pour ses cadeaux.",
    first: "Premier don :",
    last: "Dernier don :",
    period: (days: number) => (days ? `${days} derniers jours` : "Tous les LIVE enregistrés"),
    note: "Seuls les LIVE suivis et enregistrés par NOVUS LIVE sont comptés : TikTok ne publie pas les cadeaux d'un spectateur dans les autres LIVE.",
    advice: {
      new: "Nouveau donateur : remercie-le par son nom au prochain LIVE et suis-le en retour — c'est le 2e cadeau qui en fait un habitué.",
      active: "Donateur régulier : continue de le remercier en LIVE ; un mot quand il arrive le fait revenir.",
      cooling: "Il donne plus tard que d'habitude : accueille-le par son nom quand il revient, ou envoie-lui un message pour dire qu'il manque.",
      lost: "Plus de don depuis longtemps : un message perso du liver ou une invitation à un LIVE spécial peut le faire revenir.",
    } as Record<DonorStatus, string>,
  },
};

export interface DonorPdfInput {
  donor: DonorSummary;
  /** The donor's ledger rows (one per LIVE and gift type). */
  rows: GiftLedgerRow[];
  /** Diamonds of every donor over the same period, for the share. */
  allDiamonds: number;
  lang: Lang;
  timeZone: string;
  logo?: Buffer;
  /** The donor's TikTok picture (JPEG or PNG), when it could be fetched. */
  avatar?: Buffer;
  /** Days covered (0 = everything the plan's history keeps). */
  days: number;
  account?: string;
}

// Phone-width pages, like the sheet in the app.
const PAGE_W = 420;
const PAGE_H = 900;
const PAD = 18;

export function buildDonorPdf(input: DonorPdfInput): Promise<Buffer> {
  const { donor: d, rows, lang, timeZone, logo } = input;
  const t = T[lang];
  const locale = lang === "fr" ? "fr-FR" : "en-GB";
  const sp = (s: string) => s.replace(/[\u202f\u2009\u2007\u00a0]/g, " ");
  const n = (v: number) => sp(v.toLocaleString(locale));
  const dateFmt = new Intl.DateTimeFormat(locale, { timeZone, day: "numeric", month: "short", year: "numeric" });
  const dateTimeFmt = new Intl.DateTimeFormat(locale, { timeZone, day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" });
  const date = (v: number) => sp(dateFmt.format(v));
  const dateTime = (v: number) => sp(dateTimeFmt.format(v));
  const handle = pdfText(`@${d.viewer.username}`);
  const rawNick = d.viewer.displayName?.trim();
  const nick = rawNick && rawNick.replace(/^@/, "").toLowerCase() !== d.viewer.username.toLowerCase() ? pdfText(rawNick) : "";
  const room = (a: string | null) => (a ? pdfText(`@${a}`) : t.unknownRoom);

  const doc = new PDFDocument({
    size: [PAGE_W, PAGE_H],
    margins: { top: PAD + 8, bottom: PAD + 22, left: PAD, right: PAD },
    bufferPages: true,
    info: { Title: `NOVUS LIVE — ${t.title} ${handle}`, Author: "NOVUS LIVE" },
  });
  const chunks: Buffer[] = [];
  doc.on("data", (c: Buffer) => chunks.push(c));
  const done = new Promise<Buffer>((resolve, reject) => {
    doc.on("end", () => resolve(Buffer.concat(chunks)));
    doc.on("error", reject);
  });
  const paint = () => doc.rect(0, 0, PAGE_W, PAGE_H).fill(C.bg);
  paint();
  doc.on("pageAdded", paint);

  const left = PAD;
  const width = PAGE_W - 2 * PAD;
  const bottom = () => PAGE_H - doc.page.margins.bottom;
  let y = doc.page.margins.top;
  const ensure = (h: number) => {
    if (y + h > bottom()) {
      doc.addPage();
      y = doc.page.margins.top;
    }
  };
  const one = (s: string, x: number, top: number, w: number, opts: PDFKit.Mixins.TextOptions = {}) => doc.text(s, x, top, { width: w, lineBreak: false, ellipsis: true, ...opts });

  /** ◆ in gold, drawn (Helvetica has no diamond). */
  const diamond = (x: number, cy: number, s: number) => {
    doc
      .moveTo(x + s / 2, cy - s / 2)
      .lineTo(x + s, cy)
      .lineTo(x + s / 2, cy + s / 2)
      .lineTo(x, cy)
      .closePath()
      .fill(C.gold);
  };
  /** Bold value followed by a gold ◆. */
  const valueDiamond = (value: string, x: number, top: number, w: number, size: number) => {
    doc.font("Helvetica-Bold").fontSize(size).fillColor(C.text);
    const vw = Math.min(doc.widthOfString(value), w - size);
    one(value, x, top, w - size);
    diamond(x + vw + size * 0.3, top + size * 0.38, size * 0.62);
  };

  /** The app's 11px uppercase, letter-spaced section title. */
  const title = (s: string, space = 16) => {
    ensure(space + 40);
    y += space;
    doc.font("Helvetica-Bold").fontSize(10).fillColor(C.text2);
    one(s.toUpperCase(), left, y, width, { characterSpacing: 1.6 });
    y += 20;
  };

  /** .ratio-grid: two columns of cards (value + label). */
  type Ratio = { value: string; diamond?: boolean; label: string; delta?: { up: boolean; text: string } };
  const grid = (cards: Ratio[]) => {
    const gap = 8;
    const cw = (width - gap) / 2;
    const ch = 54;
    for (let i = 0; i < cards.length; i += 2) {
      ensure(ch + gap);
      cards.slice(i, i + 2).forEach((c, j) => {
        const cx = left + j * (cw + gap);
        doc.roundedRect(cx, y, cw, ch, 10).fillAndStroke(C.surface2, C.border);
        const ix = cx + 12;
        const iw = cw - 24;
        if (c.diamond) valueDiamond(c.value, ix, y + 11, iw, 17);
        else {
          doc.font("Helvetica-Bold").fontSize(17).fillColor(C.text);
          one(c.value, ix, y + 11, iw);
        }
        doc.font("Helvetica").fontSize(10.5).fillColor(C.text2);
        one(c.label, ix, y + 34, iw);
        if (c.delta) {
          const lw = doc.widthOfString(c.label) + 6;
          const color = c.delta.up ? C.ok : C.warning;
          const tx = ix + lw;
          const ty = y + 38.5;
          // ▲ / ▼ drawn
          if (c.delta.up) doc.moveTo(tx, ty + 5).lineTo(tx + 6, ty + 5).lineTo(tx + 3, ty).closePath().fill(color);
          else doc.moveTo(tx, ty).lineTo(tx + 6, ty).lineTo(tx + 3, ty + 5).closePath().fill(color);
          doc.font("Helvetica").fontSize(10.5).fillColor(color);
          one(c.delta.text, tx + 9, y + 34, Math.max(10, iw - lw - 9));
        }
      });
      y += ch + gap;
    }
    y -= gap;
  };

  /** .usage-row: label left, value right, then a 6px chrome-gold bar. */
  const gradient = (x: number, w: number) => {
    const g = doc.linearGradient(x, 0, x + Math.max(w, 1), 0);
    g.stop(0, "#fbe9c4").stop(0.3, "#e0b877").stop(0.58, "#a8743b").stop(0.82, "#f1d39c").stop(1, "#c08d4f");
    return g;
  };
  /** label left; right: value ◆ (then an optional "· suffix"), like `{n} <Diamond /> · 3 LIVE`. */
  const usage = (label: string, value: string, ratio: number, sub?: string, suffix?: string) => {
    doc.font("Helvetica").fontSize(9.5);
    const subH = sub ? doc.heightOfString(sub, { width }) + 3 : 0;
    ensure(34 + subH);
    doc.font("Helvetica").fontSize(11.5).fillColor(C.text2);
    const tail = suffix ? ` · ${suffix}` : "";
    const valW = doc.widthOfString(value);
    const tailW = tail ? doc.widthOfString(tail) : 0;
    const rw = valW + 13 + tailW;
    one(label, left, y, width - rw - 10);
    const rx = left + width - rw;
    one(value, rx, y, valW + 2);
    diamond(rx + valW + 3, y + 4.5, 8);
    if (tail) {
      doc.fillColor(C.text2);
      one(tail, rx + valW + 13, y, tailW + 2);
    }
    y += 17;
    if (sub) {
      doc.font("Helvetica").fontSize(9.5).fillColor(C.text3).text(sub, left, y, { width });
      y += subH;
    }
    doc.roundedRect(left, y, width, 6, 3).fill(C.surface3);
    const w = Math.max(3, width * Math.min(1, ratio));
    doc.roundedRect(left, y, w, 6, 3).fill(gradient(left, w));
    y += 16;
  };

  // ---- brand line (the app's header, small)
  if (logo) {
    try {
      doc.image(logo, left, y - 2, { width: 16, height: 16 });
    } catch {
      /* unreadable logo: text only */
    }
  }
  doc.font("Helvetica-Bold").fontSize(10).fillColor(C.gold);
  one("NOVUS", left + (logo ? 22 : 0), y + 1, 80, { characterSpacing: 3 });
  doc.font("Helvetica").fontSize(10).fillColor(C.text3);
  one(`LIVE  ·  ${t.title}`, left + (logo ? 22 : 0) + 64, y + 1, 200, { characterSpacing: 1 });
  doc.fontSize(9);
  one(`${t.period(input.days)}${input.account ? `  ·  @${pdfText(input.account)}` : ""}`, left, y + 1, width, { align: "right" });
  y += 26;

  // ---- avatar, nickname, @handle
  const av = 52;
  doc.save();
  doc.circle(left + av / 2, y + av / 2, av / 2).clip();
  let pictured = false;
  if (input.avatar) {
    try {
      doc.image(input.avatar, left, y, { width: av, height: av });
      pictured = true;
    } catch {
      /* not a picture PDFKit reads: initials */
    }
  }
  if (!pictured) {
    doc.rect(left, y, av, av).fill(TONES[hash(d.viewer.username) % TONES.length]);
    const init = d.viewer.username.replace(/[^a-z0-9]/gi, "").slice(0, 2).toUpperCase() || "?";
    doc.font("Helvetica-Bold").fontSize(18).fillColor("#0c0c0e").text(init, left, y + av / 2 - 9, { width: av, align: "center", lineBreak: false });
  }
  doc.restore();
  const nx = left + av + 12;
  const nw = width - av - 12;
  doc.font("Helvetica-Bold").fontSize(19).fillColor(C.platinum);
  one(nick || handle, nx, y + (nick ? 8 : 16), nw);
  if (nick) {
    doc.font("Helvetica-Bold").fontSize(12.5).fillColor(C.gold);
    one(handle, nx, y + 32, nw);
  }
  y += av + 14;

  // ---- key figures
  const share = input.allDiamonds ? Math.round((d.diamonds / input.allDiamonds) * 1000) / 10 : d.share;
  grid([
    { value: n(d.diamonds), diamond: true, label: `${t.total} · ${n(d.gifts)} ${t.gifts}` },
    { value: n(d.avgDiamondsPerLive), diamond: true, label: `${t.perLive} · ${t.livesN(d.lives)}` },
    { value: `${sp(share.toLocaleString(locale))} %`, label: t.share },
    { value: d.favoriteGift ? pdfText(d.favoriteGift.name) : "—", label: `${t.favorite}${d.favoriteGift ? ` · ×${n(d.favoriteGift.count)}` : ""}` },
  ]);

  // ---- keep this donor
  const r = d.retention;
  title(t.keep);
  {
    const pill = t.statusLong[r.status];
    doc.font("Helvetica-Bold").fontSize(9.5);
    const pw = doc.widthOfString(pill) + 14;
    doc.roundedRect(left, y - 1, pw, 15, 7.5).fill(C.surface3);
    doc.fillColor(STATUS_COLOR[r.status]);
    one(pill, left + 7, y + 2.5, pw);
    doc.font("Helvetica").fontSize(10.5).fillColor(C.text3);
    one(`${t.since(r.daysSinceLast)}${r.gapDays !== null ? ` · ${t.pace(r.gapDays)}` : ""}`, left + pw + 8, y + 1.5, width - pw - 8);
    y += 24;
  }
  const trend = r.prev30 > 0 ? Math.round(((r.last30 - r.prev30) / r.prev30) * 100) : null;
  grid([
    { value: n(r.last30), diamond: true, label: t.last30, delta: trend !== null ? { up: trend >= 0, text: `${Math.abs(trend)} %` } : undefined },
    { value: n(r.prev30), diamond: true, label: t.prev30 },
    { value: n(r.bestLive), diamond: true, label: t.bestLive },
    { value: r.topGift ? pdfText(r.topGift.name) : "—", label: `${t.topGift}${r.topGift ? ` · ${n(r.topGift.value)}` : ""}` },
  ]);
  {
    // .donor-advice: gold-tinted box with a gold line; the bulb drawn as a small gold dot.
    const advice = t.advice[r.status];
    doc.font("Helvetica").fontSize(11.5);
    const h = doc.heightOfString(advice, { width: width - 40, lineGap: 2 }) + 20;
    y += 12;
    ensure(h);
    doc.roundedRect(left, y, width, h, 12).fillOpacity(0.14).fill(C.gold).fillOpacity(1);
    doc.roundedRect(left, y, width, h, 12).strokeOpacity(0.48).lineWidth(1).stroke(C.gold).strokeOpacity(1);
    doc.circle(left + 16, y + 16, 4.5).fill(C.gold);
    doc.font("Helvetica").fontSize(11.5).fillColor(C.text).text(advice, left + 28, y + 10, { width: width - 40, lineGap: 2 });
    y += h;
  }

  // ---- gifts LIVE by LIVE (bars)
  if (d.history.length > 1) {
    title(t.perLiveHist);
    ensure(90);
    const h = 64;
    const max = Math.max(1, ...d.history.map((x) => x.diamonds));
    const gap = 3;
    const bw = Math.max(3, (width - gap * (d.history.length - 1)) / d.history.length);
    d.history.forEach((x, i) => {
      const bh = Math.max(h * 0.04, (x.diamonds / max) * h);
      const bx = left + i * (bw + gap);
      const g = doc.linearGradient(0, y + h - bh, 0, y + h);
      g.stop(0, C.gold, 1).stop(1, C.gold, 0.35);
      doc.roundedRect(bx, y + h - bh, bw, bh, Math.min(3, bw / 2)).fill(g);
    });
    y += h + 6;
    doc.font("Helvetica").fontSize(10).fillColor(C.text3);
    one(date(d.history[0].at), left, y, width / 2);
    one(date(d.history[d.history.length - 1].at), left + width / 2, y, width / 2, { align: "right" });
    y += 14;
  }

  // ---- rooms
  title(t.rooms);
  const maxRoom = Math.max(1, ...d.rooms.map((x) => x.diamonds));
  for (const x of d.rooms) usage(room(x.account), n(x.diamonds), x.diamonds / maxRoom, undefined, t.livesN(x.lives));

  // ---- every gift
  title(`${t.allGifts} · ${d.byGift.length}`);
  const maxGift = Math.max(1, ...d.byGift.map((g) => g.diamonds));
  for (const g of d.byGift) usage(`${pdfText(g.name)} ×${n(g.count)}`, n(g.diamonds), g.diamonds / maxGift);

  // ---- every LIVE where they gave (the PDF's detail), newest first
  const lives = new Map<string, { at: number; account: string | null; gifts: number; diamonds: number; detail: Map<string, number> }>();
  for (const x of rows) {
    const l = lives.get(x.sessionId) ?? { at: x.firstAt, account: x.account, gifts: 0, diamonds: 0, detail: new Map<string, number>() };
    l.at = Math.min(l.at, x.firstAt);
    l.gifts += x.gifts;
    l.diamonds += x.diamonds;
    l.detail.set(x.giftName, (l.detail.get(x.giftName) ?? 0) + x.gifts);
    lives.set(x.sessionId, l);
  }
  title(`${t.history} · ${n(lives.size)}`);
  const maxLive = Math.max(1, ...[...lives.values()].map((l) => l.diamonds));
  for (const l of [...lives.values()].sort((a, b) => b.at - a.at)) {
    const detail = [...l.detail.entries()]
      .sort((a, b) => b[1] - a[1])
      .map(([g, c]) => `${pdfText(g)} ×${n(c)}`)
      .join(" · ");
    usage(`${dateTime(l.at)} · ${room(l.account)}`, n(l.diamonds), l.diamonds / maxLive, `${t.giftsN(n(l.gifts))} — ${detail}`);
  }

  // ---- footnotes
  ensure(60);
  y += 6;
  doc.font("Helvetica").fontSize(10.5).fillColor(C.text3).text(t.paid, left, y, { width });
  y = doc.y + 4;
  doc.text(`${t.first} ${date(d.firstAt)} · ${t.last} ${date(d.lastAt)}`, left, y, { width });
  y = doc.y + 8;
  doc.font("Helvetica-Oblique").fontSize(9).fillColor(C.text3).text(t.note, left, y, { width });

  const range = doc.bufferedPageRange();
  for (let i = 0; i < range.count; i++) {
    doc.switchToPage(range.start + i);
    // Writing inside the margins would make PDFKit start a new page.
    doc.page.margins.bottom = 0;
    doc.font("Helvetica").fontSize(8).fillColor(C.text3);
    one(`NOVUS LIVE · ${handle}`, left, PAGE_H - 24, width / 2);
    one(`${i + 1} / ${range.count}`, left + width / 2, PAGE_H - 24, width / 2, { align: "right" });
  }
  doc.end();
  return done;
}
