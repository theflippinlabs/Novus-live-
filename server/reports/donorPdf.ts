import PDFDocument from "pdfkit";
import type { DonorStatus, DonorSummary } from "../../shared/types";
import type { GiftLedgerRow } from "../persistence/Repository";
import { pdfText } from "./pdf";

/*
 * A donor's full sheet as a PDF: totals and retention, gifts per followed account, every gift
 * type, and every LIVE where they gave (date, account, gifts, diamonds), from the donor ledger.
 * Same print palette as the LIVE report (warm ink, champagne gold, no blue).
 */

type Lang = "en" | "fr";

const GOLD = "#b8894a";
const GOLD_LIGHT = "#e0b877";
const INK = "#15130f";
const MUTED = "#6b645a";
const LINE = "#e2dacd";
const CARD = "#faf7f2";
const DARK = "#0b0a0c";

const T = {
  en: {
    title: "Donor sheet",
    generated: "Generated",
    period: "Period",
    allHistory: "All recorded LIVEs",
    total: "Diamonds in total",
    gifts: "Gifts",
    lives: "LIVEs with gifts",
    perLive: "Average per LIVE",
    share: "Share of all diamonds",
    first: "First gift",
    last: "Last gift",
    favorite: "Favourite gift",
    best: "Best LIVE",
    keep: "Retention",
    status: { new: "New donor", active: "Active donor", cooling: "To win back", lost: "Lost" } as Record<DonorStatus, string>,
    since: (d: number) => (d === 0 ? "gave today" : `last gift ${d} day${d > 1 ? "s" : ""} ago`),
    pace: (d: number) => `usually every ${d} day${d === 1 ? "" : "s"}`,
    last30: "Last 30 days",
    prev30: "30 days before",
    byRoom: "By account",
    byGift: "By gift",
    history: "Every LIVE",
    cols: { date: "Date", account: "Account", gifts: "Gifts", diamonds: "Diamonds", detail: "Gifts sent" },
    account: "Account",
    unknown: "Unknown account",
    note: "Only LIVEs followed and recorded by NOVUS LIVE are counted: TikTok does not publish a viewer's gifts in other LIVEs.",
    page: (i: number, n: number) => `Page ${i} / ${n}`,
  },
  fr: {
    title: "Fiche donateur",
    generated: "Générée le",
    period: "Période",
    allHistory: "Tous les LIVE enregistrés",
    total: "Diamants au total",
    gifts: "Cadeaux",
    lives: "LIVE avec dons",
    perLive: "Moyenne par LIVE",
    share: "Part de tous les diamants",
    first: "Premier don",
    last: "Dernier don",
    favorite: "Cadeau préféré",
    best: "Meilleur LIVE",
    keep: "Fidélité",
    status: { new: "Nouveau donateur", active: "Donateur actif", cooling: "À relancer", lost: "Perdu" } as Record<DonorStatus, string>,
    since: (d: number) => (d === 0 ? "a donné aujourd'hui" : `dernier don il y a ${d} jour${d > 1 ? "s" : ""}`),
    pace: (d: number) => `d'habitude tous les ${d} jour${d > 1 ? "s" : ""}`,
    last30: "30 derniers jours",
    prev30: "30 jours d'avant",
    byRoom: "Par compte",
    byGift: "Par cadeau",
    history: "Tous ses LIVE",
    cols: { date: "Date", account: "Compte", gifts: "Cadeaux", diamonds: "Diamants", detail: "Cadeaux envoyés" },
    account: "Compte",
    unknown: "Compte inconnu",
    note: "Seuls les LIVE suivis et enregistrés par NOVUS LIVE sont comptés : TikTok ne publie pas les cadeaux d'un spectateur dans les autres LIVE.",
    page: (i: number, n: number) => `Page ${i} / ${n}`,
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
  /** Days covered (0 = everything the plan's history keeps). */
  days: number;
  account?: string;
}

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
  const name = d.viewer.displayName ? pdfText(d.viewer.displayName) : "";
  const room = (a: string | null) => (a ? pdfText(`@${a}`) : t.unknown);

  const doc = new PDFDocument({ size: "A4", margins: { top: 56, bottom: 56, left: 44, right: 44 }, bufferPages: true, info: { Title: `NOVUS LIVE — ${t.title} ${handle}`, Author: "NOVUS LIVE" } });
  const chunks: Buffer[] = [];
  doc.on("data", (c: Buffer) => chunks.push(c));
  const done = new Promise<Buffer>((resolve, reject) => {
    doc.on("end", () => resolve(Buffer.concat(chunks)));
    doc.on("error", reject);
  });
  const left = doc.page.margins.left;
  const width = doc.page.width - left - doc.page.margins.right;
  const bottom = () => doc.page.height - doc.page.margins.bottom;
  const ensure = (h: number) => {
    if (doc.y + h > bottom()) doc.addPage();
  };
  const section = (text: string) => {
    ensure(70);
    doc.moveDown(1);
    const y = doc.y;
    doc.rect(left, y + 2, 4, 16).fill(GOLD);
    doc.font("Helvetica-Bold").fontSize(15).fillColor(INK).text(text, left + 12, y, { lineBreak: false });
    doc.x = left;
    doc.y = y + 28;
  };

  // ---- header band
  const bandH = 132;
  doc.rect(0, 0, doc.page.width, bandH).fill(DARK);
  doc.rect(0, bandH - 3, doc.page.width, 3).fill(GOLD);
  let x = left;
  if (logo) {
    try {
      doc.image(logo, left, 26, { width: 78, height: 78 });
      x = left + 94;
    } catch {
      /* unreadable logo: header text only */
    }
  }
  doc.font("Helvetica-Bold").fontSize(22).fillColor(GOLD_LIGHT).text("NOVUS", x, 28, { characterSpacing: 5, lineBreak: false });
  doc.font("Helvetica").fontSize(10.5).fillColor("#b2aaa0").text(t.title.toUpperCase(), x, 58, { characterSpacing: 1.5, lineBreak: false });
  doc.font("Helvetica-Bold").fontSize(18).fillColor("#f1ece4").text(name || handle, x, 74, { width: width - (x - left), lineBreak: false, ellipsis: true });
  if (name) doc.font("Helvetica").fontSize(10).fillColor("#b2aaa0").text(handle, x, 98, { lineBreak: false });
  doc.x = left;
  doc.y = bandH + 16;
  const colon = lang === "fr" ? " : " : ": ";
  const period = input.days ? (lang === "fr" ? `${input.days} derniers jours` : `last ${input.days} days`) : t.allHistory;
  doc
    .font("Helvetica")
    .fontSize(9)
    .fillColor(MUTED)
    .text(`${t.generated} ${dateTime(Date.now())}    ·    ${t.period}${colon}${period}${input.account ? `    ·    ${t.account}${colon}@${pdfText(input.account)}` : ""}`, left, doc.y, { width });

  // ---- key figures (2 rows of 4 cards)
  const cards: [string, string][] = [
    [`${n(d.diamonds)}`, t.total],
    [n(d.gifts), t.gifts],
    [n(d.lives), t.lives],
    [n(d.avgDiamondsPerLive), t.perLive],
    [`${sp(input.allDiamonds ? (Math.round((d.diamonds / input.allDiamonds) * 1000) / 10).toLocaleString(locale) : "0")} %`, t.share],
    [n(d.retention.bestLive), t.best],
    [d.favoriteGift ? pdfText(d.favoriteGift.name) : "—", `${t.favorite}${d.favoriteGift ? ` · x${n(d.favoriteGift.count)}` : ""}`],
    [date(d.firstAt), `${t.first} · ${t.last} ${date(d.lastAt)}`],
  ];
  doc.moveDown(1);
  const cw = (width - 3 * 8) / 4;
  const ch = 56;
  const top = doc.y;
  cards.forEach(([v, l], i) => {
    const cx = left + (i % 4) * (cw + 8);
    const cy = top + Math.floor(i / 4) * (ch + 8);
    doc.roundedRect(cx, cy, cw, ch, 6).fill(CARD);
    doc.font("Helvetica-Bold").fontSize(i === 0 ? 15 : 13).fillColor(i === 0 ? GOLD : INK).text(v, cx + 10, cy + 10, { width: cw - 20, lineBreak: false, ellipsis: true });
    doc.font("Helvetica").fontSize(7.5).fillColor(MUTED).text(l, cx + 10, cy + 34, { width: cw - 20, lineBreak: false, ellipsis: true });
  });
  doc.y = top + 2 * ch + 8;
  doc.x = left;

  // ---- retention
  section(t.keep);
  const r = d.retention;
  doc.font("Helvetica-Bold").fontSize(10.5).fillColor(GOLD).text(t.status[r.status], left, doc.y, { continued: true });
  doc
    .font("Helvetica")
    .fillColor(INK)
    .text(`   ${t.since(r.daysSinceLast)}${r.gapDays !== null ? ` · ${t.pace(r.gapDays)}` : ""}`);
  doc.moveDown(0.3);
  doc.font("Helvetica").fontSize(9.5).fillColor(INK).text(`${t.last30}${colon}${n(r.last30)} ${lang === "fr" ? "diamants" : "diamonds"}    ·    ${t.prev30}${colon}${n(r.prev30)}`);

  // ---- tables
  const table = (cols: { title: string; w: number; align?: "left" | "right" }[], data: string[][]) => {
    const head = () => {
      ensure(26);
      let cx = left;
      const y = doc.y;
      doc.rect(left, y, width, 18).fill(DARK);
      for (const c of cols) {
        doc.font("Helvetica-Bold").fontSize(8).fillColor(GOLD_LIGHT).text(c.title.toUpperCase(), cx + 6, y + 5, { width: c.w - 12, align: c.align ?? "left", lineBreak: false });
        cx += c.w;
      }
      doc.y = y + 20;
    };
    head();
    data.forEach((row, i) => {
      const h = Math.max(16, ...row.map((cell, j) => doc.font("Helvetica").fontSize(8.5).heightOfString(cell, { width: cols[j].w - 12 }) + 6));
      if (doc.y + h > bottom()) {
        doc.addPage();
        head();
      }
      const y = doc.y;
      if (i % 2) doc.rect(left, y, width, h).fill(CARD);
      let cx = left;
      row.forEach((cell, j) => {
        doc.font(j === row.length - 1 && cols[j].align === "right" ? "Helvetica-Bold" : "Helvetica").fontSize(8.5).fillColor(INK).text(cell, cx + 6, y + 3, { width: cols[j].w - 12, align: cols[j].align ?? "left" });
        cx += cols[j].w;
      });
      doc.moveTo(left, y + h).lineTo(left + width, y + h).lineWidth(0.4).strokeColor(LINE).stroke();
      doc.y = y + h;
      doc.x = left;
    });
  };

  section(t.byRoom);
  table(
    [
      { title: t.cols.account, w: width - 240 },
      { title: "LIVE", w: 70, align: "right" },
      { title: t.cols.gifts, w: 80, align: "right" },
      { title: t.cols.diamonds, w: 90, align: "right" },
    ],
    d.rooms.map((x) => [room(x.account), n(x.lives), n(x.gifts), n(x.diamonds)]),
  );

  section(t.byGift);
  table(
    [
      { title: t.gifts, w: width - 170 },
      { title: "x", w: 80, align: "right" },
      { title: t.cols.diamonds, w: 90, align: "right" },
    ],
    d.byGift.map((g) => [pdfText(g.name), n(g.count), n(g.diamonds)]),
  );

  // Every LIVE, newest first, with the gifts sent there.
  const lives = new Map<string, { at: number; account: string | null; gifts: number; diamonds: number; detail: Map<string, number> }>();
  for (const x of rows) {
    const l = lives.get(x.sessionId) ?? { at: x.firstAt, account: x.account, gifts: 0, diamonds: 0, detail: new Map<string, number>() };
    l.at = Math.min(l.at, x.firstAt);
    l.gifts += x.gifts;
    l.diamonds += x.diamonds;
    l.detail.set(x.giftName, (l.detail.get(x.giftName) ?? 0) + x.gifts);
    lives.set(x.sessionId, l);
  }
  section(`${t.history} · ${n(lives.size)}`);
  table(
    [
      { title: t.cols.date, w: 108 },
      { title: t.cols.account, w: 100 },
      { title: t.cols.detail, w: width - 108 - 100 - 60 - 80 },
      { title: t.cols.gifts, w: 60, align: "right" },
      { title: t.cols.diamonds, w: 80, align: "right" },
    ],
    [...lives.values()]
      .sort((a, b) => b.at - a.at)
      .map((l) => [
        dateTime(l.at),
        room(l.account),
        [...l.detail.entries()]
          .sort((a, b) => b[1] - a[1])
          .map(([g, c]) => `${pdfText(g)} x${n(c)}`)
          .join(", "),
        n(l.gifts),
        n(l.diamonds),
      ]),
  );

  doc.moveDown(1);
  ensure(30);
  doc.font("Helvetica-Oblique").fontSize(8).fillColor(MUTED).text(t.note, left, doc.y, { width });

  const range = doc.bufferedPageRange();
  for (let i = 0; i < range.count; i++) {
    doc.switchToPage(range.start + i);
    // Writing inside the margins would make PDFKit start a new page.
    doc.page.margins.bottom = 0;
    doc.font("Helvetica").fontSize(7.5).fillColor(MUTED).text(`NOVUS LIVE · ${handle}    ${t.page(i + 1, range.count)}`, left, doc.page.height - 36, { width, align: "right", lineBreak: false });
  }
  doc.end();
  return done;
}
