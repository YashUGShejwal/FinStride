/**
 * Recurring cashflow & subscription autopilot — pure, deterministic, no store,
 * no React. ₹ amounts are plain rupees; dates are calendar DAYS taken from the
 * first 10 characters of an ISO string (the convention financialYear.ts uses).
 *
 * Pipeline, per call:
 *   1. Fingerprint every transaction's merchant. Statement imports keep the
 *      bank narration in `notes` (CsvImportDrawer: cleaned narration +
 *      " · Ref <no>"); it's run through the import parser's cleanNarration,
 *      then stripped of UPI/IMPS/NEFT channel words, reference numbers, IFSC
 *      and branch codes, dates and company suffixes, so "UPI/4012…/NETFLIX/
 *      netflix@icici" clusters with next month's "UPI/4377…/NETFLIX/…".
 *      Manual entries without notes fall back to their category.
 *   2. Group by (fingerprint, direction); inside a group, cluster by amount
 *      (±12% of the cluster median), so two SIPs to the same AMC stay
 *      separate. A later cluster that continues an earlier one at a new price
 *      (non-overlapping dates, one cycle apart, 0.5–2× the amount) is merged,
 *      so a price hike doesn't strand the old stream as "overdue".
 *   3. A cluster is MONTHLY when its median gap is 25–35 days, QUARTERLY at
 *      80–100 days — with at least half the gaps in the band (a skipped cycle,
 *      ~2× the gap, counts as consistent). ≥ 2 occurrences required.
 *   4. Next expected date = last occurrence + one cycle, on the stream's
 *      typical day of month clamped to the month's length (Jan 31 → Feb 28,
 *      or 29 in a leap year → Mar 31).
 *   5. Status: due_soon from 10 days before to 5 days after the expected
 *      date, overdue beyond that, and ENDED (dropped from the list and the
 *      totals) once more than two cycles have been missed.
 *
 * Dismissed keys are kept out of every total but returned in `dismissed`, so
 * the UI can restore an accidentally hidden stream.
 */

import type { Transaction } from "./store";
import { categorizeNarration, cleanNarration } from "./parsers/csvStatementParser";
import { dayNumber, isoDay } from "./financialYear";

// ─── Types ───────────────────────────────────────────────────────────────────
export type FlowDirection = "debit" | "credit";
export type RecurringKind =
  | "salary"
  | "sip"
  | "emi"
  | "rent"
  | "subscription"
  | "utility"
  | "other";
export type Cadence = "monthly" | "quarterly";
export type RecurringStatus = "active" | "due_soon" | "overdue";

export const RECURRING_KIND_LABEL: Record<RecurringKind, string> = {
  salary: "Salary",
  sip: "SIP / Investment",
  emi: "Loan / EMI",
  rent: "Rent",
  subscription: "Subscription",
  utility: "Utility",
  other: "Other",
};

/** The slice of a ledger row the detector reads. */
export type RecurringTx = Pick<Transaction, "id" | "date" | "type" | "category" | "amount"> & {
  notes?: string;
};

/** The Blueprint's monthly commitments (Settings → Blueprint + custom dues). */
export type BlueprintObligations = {
  fixedRunrate: number;
  loanEmi: number;
  sip: number;
  customDues: number;
};

export type RecurringStream = {
  /** Stable across months — what a dismissal persists. */
  key: string;
  label: string;
  kind: RecurringKind;
  direction: FlowDirection;
  cadence: Cadence;
  /** Median of the latest price cluster, ₹. */
  typicalAmount: number;
  monthlyEquivalent: number;
  annualizedAmount: number;
  occurrences: number;
  firstDate: string;
  lastDate: string;
  /** 1–31; 31 means "last day of the month". */
  typicalDayOfMonth: number;
  nextExpectedDate: string;
  /** nextExpectedDate − asOf, days (negative once it's late). */
  daysUntilDue: number;
  status: RecurringStatus;
  /** Days past the expected date (0 when not late). */
  daysLate: number;
  /** Every occurrence was the exact same amount. */
  fixedAmount: boolean;
  transactionIds: string[];
};

export type RecurringSummary = {
  /** Monthly equivalent of every non-dismissed recurring debit, ₹. */
  monthlyRecurringOutflow: number;
  /** Subscriptions only, × 12 (quarterly × 4), ₹. */
  annualizedSubscriptions: number;
  monthlyRecurringInflow: number;
  /** Debits expected from 5 days ago (still in grace) through the next 14 days, ₹. */
  upcoming14DaysTotal: number;
  upcoming14DaysCount: number;
  overdueCount: number;
  /** Blueprint runrate + EMI + SIP + custom dues, ₹. */
  blueprintCommitted: number;
  /** Detected recurring outflow the Blueprint doesn't account for (never negative), ₹. */
  untrackedInBlueprintDelta: number;
};

export type RecurringResult = {
  streams: RecurringStream[];
  dismissed: RecurringStream[];
  /** Streams that stopped (more than two cycles missed) — excluded from everything. */
  ended: RecurringStream[];
  summary: RecurringSummary;
};

// ─── Tunables ────────────────────────────────────────────────────────────────
export const AMOUNT_TOLERANCE = 0.12;
export const DUE_SOON_DAYS = 10;
export const OVERDUE_GRACE_DAYS = 5;
export const UPCOMING_WINDOW_DAYS = 14;

type CadenceSpec = {
  min: number;
  max: number;
  /** Per-gap consistency band. */
  looseMin: number;
  looseMax: number;
  months: number;
  /** Mean cycle length, days. */
  days: number;
};

const CADENCES: Record<Cadence, CadenceSpec> = {
  monthly: { min: 25, max: 35, looseMin: 20, looseMax: 40, months: 1, days: 30.44 },
  quarterly: { min: 80, max: 100, looseMin: 75, looseMax: 105, months: 3, days: 91.31 },
};
const CADENCE_ORDER: readonly Cadence[] = ["monthly", "quarterly"];

// ─── Fingerprinting ──────────────────────────────────────────────────────────
/** " · Ref 4012…" — the suffix CsvImportDrawer appends to imported notes. */
const REF_SUFFIX_RE = /\s*·\s*ref\b.*$/i;
const MONTH_WORDS =
  /^(?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec|january|february|march|april|june|july|august|september|october|november|december)$/;
/** Payment-rail and filler words — present on every row, never the merchant. */
const NOISE_TOKENS = new Set([
  "upi",
  "imps",
  "neft",
  "rtgs",
  "ach",
  "nach",
  "ecs",
  "pos",
  "atm",
  "txn",
  "tran",
  "trn",
  "trf",
  "transfer",
  "ref",
  "refno",
  "no",
  "dr",
  "cr",
  "debit",
  "credit",
  "payment",
  "paid",
  "pay",
  "to",
  "from",
  "by",
  "via",
  "for",
  "mmt",
  "inb",
  "ib",
  "net",
  "netbanking",
  "billpay",
  "bill",
  "autopay",
  "auto",
  "si",
  "mandate",
  "ecom",
  "purchase",
  "card",
  "vps",
  "ips",
  "mob",
  "mb",
  "ft",
  "p2a",
  "p2m",
  "collect",
  "request",
  "the",
  "and",
  "of",
  "on",
  "at",
  "in",
  "pvt",
  "ltd",
  "private",
  "limited",
  "llp",
  "inc",
  "india",
  "co",
  "br",
  "brn",
  "branch",
  "code",
  "sms",
  "chq",
  "cheque",
  "online",
  "txnid",
  "rrn",
  "utr",
  "id",
]);
/** IFSC: 4 letters, a 0, 6 alphanumerics. */
const IFSC_RE = /^[a-z]{4}0[a-z0-9]{6}$/;
const DATE_RES = [
  /\b\d{4}-\d{1,2}-\d{1,2}\b/g,
  /\b\d{1,2}[-/.]\d{1,2}[-/.]\d{2,4}\b/g,
  /\b\d{1,2}[- ]?(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*[- ]?\d{2,4}\b/g,
];
const FINGERPRINT_TOKENS = 3;

/**
 * The merchant part of a bank narration, lower-case, at most three words —
 * "" when nothing merchant-like is left.
 */
export function merchantFingerprint(narration: string): string {
  let s = cleanNarration(narration.replace(REF_SUFFIX_RE, "")).toLowerCase();
  // Keep a UPI handle's name, drop its bank: "netflix@icici" → "netflix".
  s = s.replace(/([a-z0-9._-]+)@[a-z]+/g, "$1");
  for (const re of DATE_RES) s = s.replace(re, " ");
  const seen = new Set<string>();
  const tokens: string[] = [];
  for (const tok of s.split(/[^a-z0-9]+/)) {
    if (tok.length < 2) continue;
    if (/^\d+$/.test(tok)) continue; // amounts, years, reference numbers
    if ((tok.match(/\d/g)?.length ?? 0) >= 2) continue; // mixed reference ids: n0123456789
    if (IFSC_RE.test(tok) || MONTH_WORDS.test(tok) || NOISE_TOKENS.has(tok)) continue;
    if (seen.has(tok)) continue;
    seen.add(tok);
    tokens.push(tok);
    if (tokens.length === FINGERPRINT_TOKENS) break;
  }
  return tokens.join(" ");
}

/** Narration fingerprint, or "#category" for a manual entry with no usable notes. */
export function transactionFingerprint(t: Pick<RecurringTx, "category" | "notes">): string {
  const fp = t.notes ? merchantFingerprint(t.notes) : "";
  return fp || `#${t.category.trim().toLowerCase()}`;
}

// ─── Classification ──────────────────────────────────────────────────────────
const SALARY_RE = /\b(?:salary|sal|payroll|wages|stipend)\b/i;
const SIP_RE =
  /\b(?:sip|systematic|mutual\s*funds?|mf|amc|iccl|bse\s*star|mfss|kuvera|groww|etmoney|et\s*money|paytm\s*money|ppfas|parag\s*parikh|mirae|nippon|icici\s*pru(?:dential)?|motilal)\b/i;
const EMI_RE =
  /\b(?:emi|loan|bajaj\s*fin\w*|home\s*credit|lic\s*hfl|cholamandalam|tata\s*capital|hdfc\s*ltd)\b/i;
const RENT_RE = /\b(?:rent|house\s*rent|nobroker|landlord|lease)\b/i;
const SUBSCRIPTION_RE =
  /\b(?:netflix|spotify|prime|hotstar|youtube|apple|itunes|google\s*one|google\s*play|chatgpt|openai|claude|anthropic|midjourney|zee5|sonyliv|jiocinema|audible|kindle|linkedin|notion|github|adobe|canva|dropbox|icloud|microsoft|cult\s*fit|cultfit|gym|subscriptions?|ott)\b/i;
const UTILITY_RE =
  /\b(?:electricity|bescom|mseb|msedcl|tata\s*power|adani\s*electricity|torrent\s*power|bses|water|bwssb|gas|indane|hp\s*gas|mahanagar\s*gas|broadband|wifi|fibernet|act|airtel|jio|vodafone|vi|bsnl|postpaid|recharge|dth|tata\s*play|tatasky|maintenance|society|utilit(?:y|ies))\b/i;

/** A ledger category (built-in or custom) → stream kind, when it says one. */
function kindFromCategory(category: string, hay: string): RecurringKind | null {
  const c = category.toLowerCase();
  if (/capital\s*transfer\s*\(out\)|\binvest|\bsip\b|mutual\s*fund/.test(c)) return "sip";
  if (/\bloan\b|\bemi\b/.test(c)) return "emi";
  if (/\brent\b/.test(c)) return "rent";
  if (/subscription|\bott\b/.test(c)) return "subscription";
  if (/utilit|electric|internet|broadband|phone|mobile|water|\bgas\b/.test(c)) return "utility";
  // The Blueprint calls it "Rent / Fixed Runrate" — utilities by narration, else rent.
  if (/runrate/.test(c)) return UTILITY_RE.test(hay) ? "utility" : "rent";
  return null;
}

/**
 * Narration keywords first (they're the most specific), then the row's own
 * category, then the import parser's merchant table (categorizeNarration).
 */
export function classifyRecurringKind(t: RecurringTx, direction: FlowDirection): RecurringKind {
  const hay = (t.notes ?? "").replace(REF_SUFFIX_RE, "");
  if (direction === "credit") {
    if (SALARY_RE.test(hay) || /salary/i.test(t.category)) return "salary";
    if (hay && categorizeNarration(hay, "credit").category === "Salary") return "salary";
    return "other";
  }
  if (SIP_RE.test(hay)) return "sip";
  if (EMI_RE.test(hay)) return "emi";
  if (RENT_RE.test(hay)) return "rent";
  if (SUBSCRIPTION_RE.test(hay)) return "subscription";
  if (UTILITY_RE.test(hay)) return "utility";
  if (t.category && t.category !== "Other") {
    const k = kindFromCategory(t.category, hay);
    if (k) return k;
  }
  if (hay) {
    const k = kindFromCategory(categorizeNarration(hay, "debit").category, hay);
    if (k) return k;
  }
  return "other";
}

// ─── Day arithmetic ──────────────────────────────────────────────────────────
const DAY_MS = 86_400_000;
const daysInMonth = (y: number, m0: number) => new Date(Date.UTC(y, m0 + 1, 0)).getUTCDate();
const isoOfDay = (day: number) => new Date(day * DAY_MS).toISOString().slice(0, 10);
const ymdOfDay = (day: number) => {
  const d = new Date(day * DAY_MS);
  return { y: d.getUTCFullYear(), m0: d.getUTCMonth(), d: d.getUTCDate() };
};
/** Day number of `dom` in month (y, m0 — may overflow), clamped to that month's length. */
function clampedDay(y: number, m0: number, dom: number): number {
  const first = new Date(Date.UTC(y, m0, 1));
  const yy = first.getUTCFullYear();
  const mm = first.getUTCMonth();
  return Date.UTC(yy, mm, Math.min(dom, daysInMonth(yy, mm))) / DAY_MS;
}

const median = (xs: readonly number[]): number => {
  const s = [...xs].sort((a, b) => a - b);
  const mid = s.length >> 1;
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
};
const round2 = (n: number) => Math.round(n * 100) / 100;

// ─── Clustering ──────────────────────────────────────────────────────────────
type Pt = { tx: RecurringTx; day: number; amount: number };
type Cluster = Pt[]; // always sorted by day

const byDay = (a: Pt, b: Pt) => a.day - b.day || a.tx.id.localeCompare(b.tx.id);

/** Amount clusters within ±AMOUNT_TOLERANCE of their median; outliers become singletons. */
function clusterByAmount(points: readonly Pt[]): Cluster[] {
  const sorted = [...points].sort((a, b) => a.amount - b.amount || byDay(a, b));
  const raw: Pt[][] = [];
  let cur: Pt[] = [];
  for (const p of sorted) {
    if (cur.length > 0 && p.amount > cur[0].amount * (1 + 2 * AMOUNT_TOLERANCE)) {
      raw.push(cur);
      cur = [];
    }
    cur.push(p);
  }
  if (cur.length > 0) raw.push(cur);

  const out: Cluster[] = [];
  for (const c of raw) {
    const med = median(c.map((p) => p.amount));
    const keep = c.filter((p) => Math.abs(p.amount - med) <= med * AMOUNT_TOLERANCE);
    const rest = c.filter((p) => !keep.includes(p));
    if (keep.length > 0) out.push(keep.sort(byDay));
    for (const p of rest) out.push([p]);
  }
  return out;
}

/** Cadence by median gap, with at least half the gaps consistent with it. */
function cadenceOf(c: Cluster): Cadence | null {
  if (c.length < 2) return null;
  const gaps = c.slice(1).map((p, i) => p.day - c[i].day);
  const med = median(gaps);
  for (const cadence of CADENCE_ORDER) {
    const s = CADENCES[cadence];
    if (med < s.min || med > s.max) continue;
    const inBand = gaps.filter((g) => g >= s.looseMin && g <= s.looseMax).length;
    const skipped = gaps.filter((g) => g >= 2 * s.looseMin && g <= 2 * s.looseMax).length;
    if (inBand >= 1 && (inBand + skipped) / gaps.length >= 0.5) return cadence;
  }
  return null;
}

/** Does `later` pick up where `earlier` left off — one cycle on, at a 0.5–2× price? */
function continues(earlier: Cluster, later: Cluster): boolean {
  const gap = later[0].day - earlier[earlier.length - 1].day;
  if (gap <= 0) return false;
  const ratio = median(later.map((p) => p.amount)) / median(earlier.map((p) => p.amount));
  if (ratio < 0.5 || ratio > 2) return false;
  return CADENCE_ORDER.some((k) => gap >= CADENCES[k].looseMin && gap <= CADENCES[k].looseMax);
}

/** Merge sequential price clusters; returns clusters with the latest-price segment marked. */
function mergeSequential(clusters: Cluster[]): { pts: Cluster; latest: Cluster }[] {
  const ordered = [...clusters].sort((a, b) => a[0].day - b[0].day || a[0].amount - b[0].amount);
  const merged: { pts: Cluster; latest: Cluster }[] = [];
  for (const c of ordered) {
    const host = merged.find((m) => continues(m.pts, c));
    if (host) {
      host.pts = [...host.pts, ...c].sort(byDay);
      host.latest = c;
    } else {
      merged.push({ pts: c, latest: c });
    }
  }
  return merged;
}

/**
 * Same-amount streams on different days of the month (two ₹5,000 SIPs to one
 * AMC on the 5th and the 20th) look like a 15-day cadence together — split
 * by day of month when the whole cluster fails.
 */
function splitByDayOfMonth(c: Cluster): Cluster[] {
  const byDom = [...c].sort((a, b) => ymdOfDay(a.day).d - ymdOfDay(b.day).d || byDay(a, b));
  const parts: Pt[][] = [];
  let cur: Pt[] = [];
  for (const p of byDom) {
    const prev = cur[cur.length - 1];
    if (prev && ymdOfDay(p.day).d - ymdOfDay(prev.day).d > 5) {
      parts.push(cur);
      cur = [];
    }
    cur.push(p);
  }
  if (cur.length > 0) parts.push(cur);
  return parts.length > 1 ? parts.map((p) => p.sort(byDay)) : [c];
}

/**
 * Typical day of month. A day equal to its month's length in a short month
 * (Feb 28, Apr 30) is ambiguous — it may be a clamped 31st — so the median of
 * the unambiguous days wins; all-ambiguous means "month-end" (31).
 */
function typicalDayOfMonth(c: Cluster): number {
  const recent = c.slice(-6).map((p) => ymdOfDay(p.day));
  const clear = recent.filter((r) => !(r.d === daysInMonth(r.y, r.m0) && r.d < 31)).map((r) => r.d);
  return clear.length > 0 ? Math.round(median(clear)) : 31;
}

function nextExpectedDay(lastDay: number, dom: number, cadence: Cadence): number {
  const approx = lastDay + CADENCES[cadence].days;
  const { y, m0 } = ymdOfDay(Math.floor(approx));
  let best: number | null = null;
  for (const dm of [-1, 0, 1]) {
    const cand = clampedDay(y, m0 + dm, dom);
    if (cand <= lastDay) continue;
    if (best === null || Math.abs(cand - approx) < Math.abs(best - approx)) best = cand;
  }
  return best ?? clampedDay(y, m0 + 1, dom);
}

// ─── Engine ──────────────────────────────────────────────────────────────────
const nonNeg = (n: number) => (Number.isFinite(n) && n > 0 ? n : 0);

export function blueprintCommittedTotal(o: BlueprintObligations): number {
  return round2(nonNeg(o.fixedRunrate) + nonNeg(o.loanEmi) + nonNeg(o.sip) + nonNeg(o.customDues));
}

type Draft = { stream: Omit<RecurringStream, "key">; ended: boolean };

function buildStream(
  fingerprint: string,
  direction: FlowDirection,
  pts: Cluster,
  latest: Cluster,
  cadence: Cadence,
  today: number,
  spare: Pt[],
): Draft {
  // Fold in later one-off-priced rows from the same merchant (a bonus-month
  // salary, a 2.5× hike) when they land where the next cycle was due.
  let all = pts;
  let last = pts[pts.length - 1].day;
  const s = CADENCES[cadence];
  for (const p of spare.filter((x) => x.day > last).sort(byDay)) {
    const gap = p.day - last;
    if (gap < s.looseMin) continue;
    if (gap > s.looseMax) break;
    all = [...all, p];
    last = p.day;
    spare.splice(spare.indexOf(p), 1);
  }

  const latestTx = all[all.length - 1].tx;
  const typicalAmount = round2(median(latest.slice(-3).map((p) => p.amount)));
  const dom = typicalDayOfMonth(pts);
  const next = nextExpectedDay(last, dom, cadence);
  const daysUntilDue = next - today;
  const daysLate = Math.max(0, -daysUntilDue);
  const status: RecurringStatus =
    daysUntilDue < -OVERDUE_GRACE_DAYS
      ? "overdue"
      : daysUntilDue <= DUE_SOON_DAYS
        ? "due_soon"
        : "active";
  const kind = classifyRecurringKind(latestTx, direction);
  const label = fingerprint.startsWith("#") ? latestTx.category : cleanNarration(fingerprint);
  return {
    stream: {
      label,
      kind,
      direction,
      cadence,
      typicalAmount,
      monthlyEquivalent: round2(typicalAmount / s.months),
      annualizedAmount: round2(typicalAmount * (12 / s.months)),
      occurrences: all.length,
      firstDate: isoOfDay(all[0].day),
      lastDate: isoOfDay(last),
      typicalDayOfMonth: dom,
      nextExpectedDate: isoOfDay(next),
      daysUntilDue,
      status,
      daysLate,
      fixedAmount: all.every((p) => p.amount === all[0].amount),
      transactionIds: all.map((p) => p.tx.id),
    },
    ended: daysLate > 2 * s.days,
  };
}

const STATUS_ORDER: Record<RecurringStatus, number> = { overdue: 0, due_soon: 1, active: 2 };

export function detectRecurring(input: {
  transactions: readonly RecurringTx[];
  blueprintObligations: BlueprintObligations;
  dismissedKeys?: ReadonlySet<string>;
  /** "YYYY-MM-DD" — today in the user's timezone. */
  asOfDate: string;
}): RecurringResult {
  const today = dayNumber(input.asOfDate);
  const dismissedKeys = input.dismissedKeys ?? new Set<string>();

  // 1. Group by (fingerprint, direction).
  const groups = new Map<string, { fingerprint: string; direction: FlowDirection; pts: Pt[] }>();
  for (const tx of input.transactions) {
    const day = /^\d{4}-\d{2}-\d{2}/.test(tx.date ?? "") ? dayNumber(isoDay(tx.date)) : NaN;
    if (!Number.isFinite(day) || !(Number.isFinite(tx.amount) && tx.amount > 0)) continue;
    const direction: FlowDirection = tx.type === "income" ? "credit" : "debit";
    const fingerprint = transactionFingerprint(tx);
    const gk = `${direction}|${fingerprint}`;
    const g = groups.get(gk) ?? { fingerprint, direction, pts: [] };
    g.pts.push({ tx, day, amount: tx.amount });
    groups.set(gk, g);
  }

  // 2–4. Cluster, merge, test cadence, build.
  const drafts: { stream: RecurringStream; ended: boolean }[] = [];
  for (const [gk, g] of [...groups].sort(([a], [b]) => a.localeCompare(b))) {
    if (g.pts.length < 2) continue;
    const chrono = [...g.pts].sort(byDay);
    const groupGaps = chrono.slice(1).map((p, i) => p.day - chrono[i].day);
    // A merchant hit several times a month (groceries, cabs) can produce a
    // chance ~30-day amount cluster — only trust recognised kinds there. A
    // bare category (manual rows, no narration) is weak evidence too: one
    // monthly "Groceries" lump isn't a subscription.
    const busy = median(groupGaps) < 20;
    const weak = busy || g.fingerprint.startsWith("#");

    const candidates: { pts: Cluster; latest: Cluster; cadence: Cadence }[] = [];
    const spare: Pt[] = [];
    for (const m of mergeSequential(clusterByAmount(g.pts))) {
      const cadence = cadenceOf(m.pts);
      if (cadence) {
        candidates.push({ ...m, cadence });
        continue;
      }
      let used = false;
      if (m.pts.length >= 4) {
        for (const part of splitByDayOfMonth(m.pts)) {
          const c = cadenceOf(part);
          if (c) {
            candidates.push({ pts: part, latest: part, cadence: c });
            used = true;
          } else spare.push(...part);
        }
      }
      if (!used && m.pts.length < 4) spare.push(...m.pts);
    }

    const built = candidates
      .map((c) => buildStream(g.fingerprint, g.direction, c.pts, c.latest, c.cadence, today, spare))
      .filter((d) => !(weak && d.stream.kind === "other"));
    // Concurrent streams in one group carry their amount in the key — and
    // their day of month too when two share an amount.
    const amountOf = (d: Draft) => Math.round(d.stream.typicalAmount);
    for (const d of built) {
      let key = gk;
      if (built.length > 1) {
        key += `|${amountOf(d)}`;
        if (built.filter((o) => amountOf(o) === amountOf(d)).length > 1)
          key += `@${d.stream.typicalDayOfMonth}`;
      }
      drafts.push({ stream: { key, ...d.stream }, ended: d.ended });
    }
  }

  const sortStreams = (a: RecurringStream, b: RecurringStream) =>
    STATUS_ORDER[a.status] - STATUS_ORDER[b.status] ||
    a.nextExpectedDate.localeCompare(b.nextExpectedDate) ||
    b.typicalAmount - a.typicalAmount ||
    a.key.localeCompare(b.key);

  const ended = drafts
    .filter((d) => d.ended)
    .map((d) => d.stream)
    .sort(sortStreams);
  const live = drafts.filter((d) => !d.ended).map((d) => d.stream);
  const streams = live.filter((s) => !dismissedKeys.has(s.key)).sort(sortStreams);
  const dismissed = live.filter((s) => dismissedKeys.has(s.key)).sort(sortStreams);

  // 5. Totals over the non-dismissed, live streams.
  const debits = streams.filter((s) => s.direction === "debit");
  const upcoming = debits.filter(
    (s) => s.daysUntilDue >= -OVERDUE_GRACE_DAYS && s.daysUntilDue <= UPCOMING_WINDOW_DAYS,
  );
  const monthlyRecurringOutflow = round2(debits.reduce((t, s) => t + s.monthlyEquivalent, 0));
  const blueprintCommitted = blueprintCommittedTotal(input.blueprintObligations);
  return {
    streams,
    dismissed,
    ended,
    summary: {
      monthlyRecurringOutflow,
      annualizedSubscriptions: round2(
        debits.filter((s) => s.kind === "subscription").reduce((t, s) => t + s.annualizedAmount, 0),
      ),
      monthlyRecurringInflow: round2(
        streams
          .filter((s) => s.direction === "credit")
          .reduce((t, s) => t + s.monthlyEquivalent, 0),
      ),
      upcoming14DaysTotal: round2(upcoming.reduce((t, s) => t + s.typicalAmount, 0)),
      upcoming14DaysCount: upcoming.length,
      overdueCount: streams.filter((s) => s.status === "overdue").length,
      blueprintCommitted,
      untrackedInBlueprintDelta: round2(Math.max(0, monthlyRecurringOutflow - blueprintCommitted)),
    },
  };
}
