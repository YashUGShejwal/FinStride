/**
 * The tradebook FOUR-PASS RECONCILIATION ENGINE — pure, extracted verbatim
 * from TradeImportModal's former `stageRows` closure (v3.7.0, zero behavior
 * change) so it can be unit-tested. Deterministic, in this order, each pass
 * only ever seeing what the previous one left unclaimed:
 *
 *   Pass 1 — Intra-CSV round trips, LONG or SHORT. Within the uploaded file
 *     itself, two fills for the same ticker/contract are paired FIFO,
 *     chronologically (by exact execution timestamp when the export has
 *     one — see tradebookParser's applyExecutionTime — else by date, file
 *     order preserved for same-instant ties). Whichever fill comes FIRST
 *     decides the direction: BUY-then-SELL is a LONG round trip, SELL-then-
 *     BUY is a SHORT one (sold to open, bought to cover). Either way the
 *     pair imports ALREADY CLOSED — both entry and exit are known from the
 *     file — EXCEPT an opening SELL is only ever queued as a short-open
 *     candidate when there's no DB-open position for that ticker already;
 *     otherwise it's left for Pass 2, which is almost certainly what a sell
 *     with an existing open position actually means.
 *   Pass 2 — DB open-position matching. A SELL the file couldn't pair with
 *     its own BUY (or that Pass 1 deliberately left alone — see above) is
 *     matched against the OLDEST open trade for the same ticker in the
 *     target partition (FIFO again — there is no per-lot tracking engine,
 *     so this is the standard, defensible convention when more than one
 *     open lot could match) and staged as an auto-close.
 *   Pass 3 — Unpaired BUYs become new open LONG trades, target/stop
 *     suggested from the configured risk cap (same heuristic the manual
 *     entry form's risk meter uses). There is no equivalent "open a new
 *     standalone short" here — a short only ever exists as a fully-
 *     reconciled Pass 1 round trip.
 *   Pass 4 — Whatever SELL is left after passes 1-2 is an orphan: no CSV-
 *     side buy, no DB-side open position. Still shown (so the user sees
 *     everything the file contains) but flagged and never actionable.
 *
 * Every close (round-trip or auto-close) carries an execution fingerprint
 * (the source SELL row's trade/order id, or a synthetic date+symbol+qty+
 * price key) stamped onto the closed Trade's closeExecutionId — checked
 * against already-closed trades on every future import so a re-uploaded/
 * overlapping tradebook can never re-apply (or misapply) the same close
 * twice.
 *
 * P&L is NET of charges wherever the underlying trade has that data —
 * netPnl = (exitPrice - entryPrice) * qty - charges; `pnl` stays gross.
 *
 * F&O: FNO_REGEX-matched rows are skipped entirely (Blueprint Rule 2) UNLESS
 * enableFnoTracking is on, in which case they flow through all four passes
 * exactly like equity rows, tagged with a best-effort decoded contract.
 */

import { decodeFnoSymbol, FNO_REGEX, type FnoContractInfo } from "../blueprintRules";
import type { ParsedTradeRow } from "../parsers/tradebookParser";
import type { Trade } from "../store";

// ─── Staging model ───────────────────────────────────────────────────────────
// A discriminated union rather than one flat shape with placeholder ""
// strings on irrelevant fields — a round-trip has no target/stop to edit, an
// unmatched sell has neither those nor P&L, and this keeps each variant only
// carrying the fields that are actually meaningful for it.
//
// StagedRoundTripRow does NOT extend ParsedTradeRow (unlike the other three)
// since it represents a MERGED pair of rows, not one — it declares its own
// symbol/rawSymbol rather than inheriting a single row's.
export type StagedRoundTripRow = {
  kind: "round-trip";
  key: number;
  selected: boolean;
  symbol: string;
  rawSymbol: string;
  /**
   * "long" — the file's earlier fill was a BUY (opened), later a SELL
   * (closed). "short" — earlier fill was a SELL (sold to open), later a BUY
   * (bought to cover). entryPrice/entryDate always refer to whichever fill
   * OPENED the position, exitPrice/exitDate to whichever CLOSED it — the
   * rest of this row's math and rendering stays side-agnostic because of
   * that, with the sign flip between long/short folded into netPnl once,
   * here, at construction time.
   */
  side: "long" | "short";
  assetClass: "equity" | "fno";
  fno: FnoContractInfo | null;
  entryDate: string;
  exitDate: string;
  entryPrice: number;
  exitPrice: number;
  qty: number;
  charges: number;
  /** LONG: (exitPrice - entryPrice) * qty - charges. SHORT: (entryPrice - exitPrice) * qty - charges. */
  netPnl: number;
  /** netPnl / (entryPrice * qty). */
  roiPct: number;
  durationDays: number;
  /** True when the CSV's buy leg and sell leg had different quantities — a partial exit relative to the single lot this app tracks. */
  qtyMismatch: boolean;
  /** This exact SELL leg's fingerprint already matches a trade closed by a PAST import. */
  isDuplicate: boolean;
  closeExecutionId: string;
};

export type StagedBuyRow = ParsedTradeRow & {
  kind: "buy";
  key: number;
  selected: boolean;
  isDuplicate: boolean;
  targetPrice: string;
  stopLoss: string;
  assetClass: "equity" | "fno";
  /** Decoded contract info — only set when assetClass is "fno" and the symbol was decodable. */
  fno: FnoContractInfo | null;
};

export type StagedCloseRow = ParsedTradeRow & {
  kind: "close";
  key: number;
  /** Checked by default — unchecked automatically only when qtyMismatch flags something worth a second look. */
  selected: boolean;
  matchedTradeId: string;
  matchedTrade: Trade;
  /** Combined entry-leg + exit-leg charges (the open trade's own charges, if any, plus this SELL's). */
  charges: number;
  /** (price - matchedTrade.entryPrice) * min(quantity, matchedTrade.qty) — gross, no charges deducted. */
  pnl: number;
  /** pnl - charges. */
  netPnl: number;
  /** netPnl / (matchedTrade.entryPrice * min(quantity, matchedTrade.qty)). */
  roiPct: number;
  /** True when this SELL's quantity doesn't exactly match the open trade's — a partial exit or an oversell relative to the single lot this app tracks. */
  qtyMismatch: boolean;
};

export type StagedUnmatchedSellRow = ParsedTradeRow & {
  kind: "unmatched-sell";
  key: number;
  /** This SELL's fingerprint already matches a trade closed by a PAST import — shown for transparency, never actionable. */
  alreadyClosed?: boolean;
};

export type StagedTradeRow =
  | StagedRoundTripRow
  | StagedBuyRow
  | StagedCloseRow
  | StagedUnmatchedSellRow;

// Trade counts are typically much smaller than bank-statement transaction
// counts, so this is a generous ceiling — but it must still hold regardless
// of size: see the render-cap pass at the end of stageTradeRows, which keeps
// "what's shown" and "what's committed" in sync even if a file somehow
// exceeds it.
export const ROW_RENDER_CAP = 500;

/** Same-day + ticker + qty + price + partition — mirrors the CSV importer's dupKey shape. */
export const dupKey = (
  dayISO: string,
  symbol: string,
  qty: number,
  price: number,
  partition: string,
) => `${dayISO.slice(0, 10)}|${symbol}|${qty}|${price}|${partition}`;

/** Native trade/order id when the source CSV had one; else a synthetic date+symbol+qty+price key — stamped onto a closed Trade so a re-import can never re-apply the same close twice. */
export const executionFingerprint = (r: ParsedTradeRow, partition: string): string =>
  r.executionId
    ? `id:${r.executionId}`
    : `synth:${dupKey(r.dateISO, r.symbol, r.quantity, r.price, partition)}`;

/**
 * Default target/stop: the same risk-cap convention the manual entry form's
 * risk meter uses, applied as a starting 1:2 R:R placeholder — always
 * visible and editable before commit, never silently fabricated numbers the
 * user doesn't see. Clamped below 100%: Settings only rejects a risk cap
 * ABOVE 100%, so a legally-saved 100% value would otherwise make the stop
 * land on exactly 0 for every row, which trips the commit-blocking
 * validation with no on-screen explanation.
 */
export function riskSuggestions(defaultRiskCapPct: number) {
  const riskPct = Math.min(defaultRiskCapPct, 0.9);
  return {
    suggestTarget: (entryPrice: number) => (entryPrice * (1 + 2 * riskPct)).toFixed(2),
    suggestStop: (entryPrice: number) => (entryPrice * (1 - riskPct)).toFixed(2),
  };
}

export type StagingContext = {
  /** Every existing trade (all partitions, open and closed). */
  trades: readonly Trade[];
  /** Target partition for this import. */
  partition: string;
  enableFnoTracking: boolean;
  /** blueprintSettings.defaultRiskCapPct (0–1). */
  defaultRiskCapPct: number;
};

export type StagingResult = {
  staged: StagedTradeRow[];
  /** F&O rows skipped because enableFnoTracking is off. */
  fnoSkipped: number;
};

// ─── The 4-pass engine ───────────────────────────────────────────────────────
export function stageTradeRows(rows: ParsedTradeRow[], ctx: StagingContext): StagingResult {
  const { trades, partition, enableFnoTracking } = ctx;
  const { suggestTarget, suggestStop } = riskSuggestions(ctx.defaultRiskCapPct);

  const fnoRows = enableFnoTracking ? [] : rows.filter((r) => FNO_REGEX.test(r.symbol));
  const workingRows = enableFnoTracking ? rows : rows.filter((r) => !FNO_REGEX.test(r.symbol));

  // Fingerprints of executions that already closed a trade in a PAST
  // import — checked by both Pass 1 and Pass 2 so a re-uploaded/
  // overlapping tradebook can never re-apply (or misapply) the same close
  // twice, regardless of which pass would otherwise claim it.
  const closedFingerprints = new Set(
    trades
      .filter((t) => t.status === "closed" && t.closeExecutionId)
      .map((t) => t.closeExecutionId as string),
  );

  // FIFO pool of DB-open trades per ticker, oldest first — built BEFORE
  // Pass 1 runs (not just before Pass 2) because Pass 1 needs to consult
  // its EXISTENCE, not just Pass 2 its contents: see the sell-queue guard
  // below for why. Consumption (`.shift()`) still only ever happens in
  // Pass 2 — Pass 1 only ever reads `.length`, never claims a lot from it.
  const openByTicker = new Map<string, Trade[]>();
  for (const t of trades) {
    if (t.status !== "open" || t.partition !== partition) continue;
    const list = openByTicker.get(t.ticker) ?? [];
    list.push(t);
    openByTicker.set(t.ticker, list);
  }
  for (const list of openByTicker.values()) {
    list.sort((a, b) => a.entryDate.localeCompare(b.entryDate));
  }

  // ── Pass 1: intra-CSV round-trip matching (LONG and SHORT) ─────────────
  // Grouped by symbol, then sorted CHRONOLOGICALLY within each group
  // (not left in file order) — some broker exports list newest-first, and
  // pairing off raw file order in that case would match a later fill to
  // an earlier one, producing a negative-duration "round trip" AND could
  // misclassify a long as a short (or vice versa) by getting which fill
  // came first backwards. dateISO carries real time-of-day precision when
  // the export has it (see tradebookParser's applyExecutionTime), so
  // same-day fills sort correctly too, not just same-day-arbitrarily.
  //
  // Two FIFO queues per symbol, not one: a BUY first tries to COVER the
  // oldest still-open SHORT (an earlier unclaimed SELL); only when there
  // isn't one does it become a new LONG-opening fill waiting for its own
  // sell. Symmetrically a SELL first tries to CLOSE the oldest open LONG;
  // only then does it become a new SHORT-opening fill waiting for a cover.
  // By construction at most one of the two queues is ever non-empty for a
  // given symbol at any point — this models a single running position that
  // flips between flat/long/short, never both directions at once.
  const bySymbol = new Map<string, ParsedTradeRow[]>();
  for (const r of workingRows) {
    const list = bySymbol.get(r.symbol) ?? [];
    list.push(r);
    bySymbol.set(r.symbol, list);
  }

  const buildRoundTrip = (
    entryLeg: ParsedTradeRow,
    exitLeg: ParsedTradeRow,
    side: "long" | "short",
    symbol: string,
  ): StagedRoundTripRow => {
    const matchedQty = Math.min(entryLeg.quantity, exitLeg.quantity);
    const qtyMismatch = entryLeg.quantity !== exitLeg.quantity;
    const charges = entryLeg.charges + exitLeg.charges;
    const grossDelta =
      side === "long" ? exitLeg.price - entryLeg.price : entryLeg.price - exitLeg.price;
    const netPnl = grossDelta * matchedQty - charges;
    const roiPct = entryLeg.price > 0 ? netPnl / (entryLeg.price * matchedQty) : 0;
    const durationDays = Math.max(
      0,
      Math.round(
        (new Date(exitLeg.dateISO).getTime() - new Date(entryLeg.dateISO).getTime()) / 86400000,
      ),
    );
    const isFno = FNO_REGEX.test(symbol);
    const fp = executionFingerprint(exitLeg, partition);
    return {
      kind: "round-trip",
      key: exitLeg.sourceIndex,
      selected: !qtyMismatch && !closedFingerprints.has(fp),
      symbol,
      rawSymbol: exitLeg.rawSymbol,
      side,
      assetClass: isFno ? "fno" : "equity",
      fno: isFno ? decodeFnoSymbol(symbol) : null,
      entryDate: entryLeg.dateISO,
      exitDate: exitLeg.dateISO,
      entryPrice: entryLeg.price,
      exitPrice: exitLeg.price,
      qty: matchedQty,
      charges,
      netPnl,
      roiPct,
      durationDays,
      qtyMismatch,
      isDuplicate: closedFingerprints.has(fp),
      closeExecutionId: fp,
    };
  };

  const roundTripRows: StagedRoundTripRow[] = [];
  const consumed = new Set<number>();

  for (const [symbol, group] of bySymbol) {
    const chronological = [...group].sort((a, b) => a.dateISO.localeCompare(b.dateISO));
    const buyQueue: ParsedTradeRow[] = [];
    const sellQueue: ParsedTradeRow[] = [];
    for (const r of chronological) {
      if (r.side === "buy") {
        const shortEntryLeg = sellQueue.shift();
        if (shortEntryLeg) {
          roundTripRows.push(buildRoundTrip(shortEntryLeg, r, "short", symbol));
          consumed.add(shortEntryLeg.sourceIndex);
          consumed.add(r.sourceIndex);
          continue;
        }
        buyQueue.push(r); // no short to cover — opens/extends a potential LONG
        continue;
      }
      const longEntryLeg = buyQueue.shift();
      if (longEntryLeg) {
        roundTripRows.push(buildRoundTrip(longEntryLeg, r, "long", symbol));
        consumed.add(longEntryLeg.sourceIndex);
        consumed.add(r.sourceIndex);
        continue;
      }
      // No file-side buy to close. Only treat this as a SHORT-opening fill
      // when there is genuinely no DB-open position for this ticker —
      // otherwise a sell that closes an EXISTING (not-in-this-file) long,
      // followed later in the file by an unrelated fresh buy of the same
      // ticker, would get wrongly paired into a short round trip instead
      // of leaving the sell for Pass 2 to correctly close that DB position
      // and the later buy to correctly open its own new long in Pass 3.
      if (!openByTicker.get(r.symbol)?.length) {
        sellQueue.push(r);
      }
    }
  }

  const remainingRows = workingRows.filter((r) => !consumed.has(r.sourceIndex));

  // ── Pass 2 (DB open-position matching) / Pass 3 (unpaired buys) / Pass 4 (orphan sells) ──
  // Count-aware BUY duplicate matching against ALL existing trades (open
  // AND closed) in the target partition — mirrors the CSV importer's
  // approach: N existing trades flag at most N staged rows, so two
  // distinct same-day/same-price buys don't both get wrongly flagged off
  // one existing match. Deliberately not scoped to status==="open": a
  // trade that's since been closed keeps the exact same dedup key it had
  // while open, and most broker exports are date-range/since-inception
  // rather than incremental — excluding closed trades would make
  // re-uploading an overlapping tradebook silently re-create every
  // position the user already closed out.
  const buyDupCounts = new Map<string, number>();
  for (const t of trades) {
    if (t.partition !== partition) continue;
    const k = dupKey(t.entryDate, t.ticker, t.qty, t.entryPrice, t.partition);
    buyDupCounts.set(k, (buyDupCounts.get(k) ?? 0) + 1);
  }

  // openByTicker (FIFO pool of open trades per ticker) was already built
  // above, before Pass 1 — consumed here via `.shift()` as SELL rows below
  // claim a match, so two sells for the same ticker in one file each close
  // a DIFFERENT lot rather than double-matching the same one. Still just a
  // per-ticker queue, not a full lot-accounting engine: a SELL always
  // matches exactly one open trade (the oldest), never splits across
  // several — see qtyMismatch below for when that doesn't line up.
  const rest: StagedTradeRow[] = [];
  for (const r of remainingRows) {
    if (r.side === "sell") {
      const fp = executionFingerprint(r, partition);
      if (closedFingerprints.has(fp)) {
        rest.push({ ...r, kind: "unmatched-sell", key: r.sourceIndex, alreadyClosed: true });
        continue;
      }
      const pool = openByTicker.get(r.symbol);
      const candidate = pool && pool.length > 0 ? pool[0] : undefined;
      if (!candidate) {
        rest.push({ ...r, kind: "unmatched-sell", key: r.sourceIndex }); // Pass 4: orphan
        continue;
      }
      pool!.shift();
      const qtyMismatch = candidate.qty !== r.quantity;
      const matchedQty = Math.min(candidate.qty, r.quantity);
      const totalCharges = (candidate.charges ?? 0) + r.charges;
      const pnl = (r.price - candidate.entryPrice) * matchedQty;
      const netPnl = pnl - totalCharges;
      const roiPct = candidate.entryPrice > 0 ? netPnl / (candidate.entryPrice * matchedQty) : 0;
      rest.push({
        ...r,
        kind: "close",
        key: r.sourceIndex,
        selected: !qtyMismatch,
        matchedTradeId: candidate.id,
        matchedTrade: candidate,
        charges: totalCharges,
        pnl,
        netPnl,
        roiPct,
        qtyMismatch,
      });
      continue;
    }

    // Pass 3: remaining unpaired BUY rows become new open trades.
    const isFno = FNO_REGEX.test(r.symbol);
    let isDuplicate = false;
    const k = dupKey(r.dateISO, r.symbol, r.quantity, r.price, partition);
    const remainingCount = buyDupCounts.get(k) ?? 0;
    if (remainingCount > 0) {
      buyDupCounts.set(k, remainingCount - 1);
      isDuplicate = true;
    }
    rest.push({
      ...r,
      kind: "buy",
      key: r.sourceIndex,
      selected: !isDuplicate,
      isDuplicate,
      targetPrice: suggestTarget(r.price),
      stopLoss: suggestStop(r.price),
      assetClass: isFno ? "fno" : "equity",
      fno: isFno ? decodeFnoSymbol(r.symbol) : null,
    });
  }

  // Merge all four passes into one chronologically-coherent list (a
  // round-trip sorts at its SELL leg's position — the "closing" event is
  // the more salient anchor of a completed trade), then apply the render
  // cap LAST, across the unified order — computing it per-pass earlier
  // would have let a round-trip beyond the cap stay auto-selected just
  // because Pass 1 never rate-limited itself.
  const merged = [...roundTripRows, ...rest].sort((a, b) => a.key - b.key);
  const staged = merged.map((r, idx) =>
    idx >= ROW_RENDER_CAP && "selected" in r ? ({ ...r, selected: false } as StagedTradeRow) : r,
  );

  return { staged, fnoSkipped: fnoRows.length };
}
