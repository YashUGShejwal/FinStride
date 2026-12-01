/**
 * Tradebook CSV import — staging & review modal for the Swing Desk.
 *
 * Three linear steps: drop (target partition + file) -> (map, only on
 * auto-detect failure) -> review (stage, edit target/stop, commit).
 *
 * The FOUR-PASS RECONCILIATION ENGINE (intra-CSV round trips → DB open-
 * position auto-closes → new open longs → orphan sells), the staging row
 * types and the execution-fingerprint dedup all live in
 * src/lib/importers/tradeStagingEngine.ts (pure, unit-tested) — this modal
 * stages via stageTradeRows() and renders/commits the result.
 *
 * The parser is a plain, isomorphic CSV reader (like csvStatementParser.ts) —
 * no dynamic import needed, unlike EcasImportDialog's pdf.js dependency.
 */

import { useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowRight, CheckSquare, FileSpreadsheet, Loader2, Search, Square, TriangleAlert,
} from "lucide-react";
import { toast } from "sonner";
import { useStore, type BrokerPartition, type PartitionId, type Trade } from "@/lib/store";
import {
  executionFingerprint,
  riskSuggestions,
  ROW_RENDER_CAP,
  stageTradeRows,
  type StagedBuyRow,
  type StagedCloseRow,
  type StagedRoundTripRow,
  type StagedTradeRow,
  type StagedUnmatchedSellRow,
} from "@/lib/importers/tradeStagingEngine";
import {
  applyTradeMapping,
  buildManualTradeMapping,
  parseTradebookGrid,
  suggestTradeColumns,
  type ParsedTradeRow,
} from "@/lib/parsers/tradebookParser";
import {
  classifyImportFile,
  LEGACY_XLS_REASON,
  pickBestSheet,
  readImportSheets,
  SPREADSHEET_ACCEPT,
} from "@/lib/importers/readImportFile";
import { computeTradebookRollback } from "@/lib/importers/importHistory";
import { inr, fmtDate } from "@/lib/format";
import { Sensitive } from "@/components/Sensitive";
import { ImportDropZone } from "@/components/import/ImportDropZone";
import { HelperLinks } from "@/components/import/HelperLinkPill";
import { PrivacyBadge } from "@/components/import/PrivacyBadge";
import { SandboxImportNotice } from "@/components/import/SandboxImportNotice";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import {
  Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle,
} from "@/components/ui/dialog";

// Staging row types, the 4-pass engine, dedup keys and execution
// fingerprints live in src/lib/importers/tradeStagingEngine.ts.

type Step = "drop" | "map" | "review";

/** Quick portals to each broker's tradebook/order-history export page. */
const TRADEBOOK_HELPER_LINKS = [
  { label: "Zerodha Console Tradebook", url: "https://console.zerodha.com/reports/tradebook" },
  { label: "Groww Order History", url: "https://groww.in/user/orders" },
  { label: "Dhan Tradebook", url: "https://login.dhan.co/" },
];

const EMERALD = "text-[oklch(0.78_0.16_155)]";
const ROSE = "text-[oklch(0.78_0.18_25)]";
const AMBER = "text-[oklch(0.82_0.13_80)]";
const SKY = "text-[oklch(0.75_0.14_230)]";
const CYAN = "text-[oklch(0.76_0.13_195)]";

export function TradeImportModal({
  open,
  onOpenChange,
  initialFile = null,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /**
   * A file already chosen elsewhere (ImportHub's auto-detection hand-off).
   * It's attached on open — not parsed — so the user still confirms the
   * target partition (dedup + reconciliation depend on it) with one click
   * instead of picking the file a second time.
   */
  initialFile?: File | null;
}) {
  const {
    trades, addTrades, closeTrade, brokerPartitions, blueprintSettings, enableFnoTracking, isSandboxMode,
    recordImportBatch, partitionLabel,
  } = useStore();

  // Shared by the useState initializer AND resetAll — without a single
  // source of truth, resetAll drifting out of sync with the initializer is
  // exactly how a stale partition silently carries over into the next,
  // unrelated import (see resetAll's own comment below).
  const defaultPartition = () =>
    (brokerPartitions.find((p) => p.id === blueprintSettings.riskCapPartition) ?? brokerPartitions[0])?.id ?? "";

  const [step, setStep] = useState<Step>("drop");
  const [fileName, setFileName] = useState("");
  /** Workbook sheet the rows came from (an .xlsx import), shown beside the file name. */
  const [sheetName, setSheetName] = useState<string | null>(null);
  const [partition, setPartition] = useState<PartitionId>(defaultPartition);
  /** A handed-off file waiting on the drop step for the user's Continue (see `initialFile`). */
  const [pendingFile, setPendingFile] = useState<File | null>(null);
  const [staged, setStaged] = useState<StagedTradeRow[]>([]);
  const [skippedRows, setSkippedRows] = useState(0);
  const [fnoSkipped, setFnoSkipped] = useState(0);
  const [mapCtx, setMapCtx] = useState<{ headers: string[]; headerRowIndex: number; grid: string[][] } | null>(
    null,
  );
  const [mapSymbol, setMapSymbol] = useState("");
  const [mapDate, setMapDate] = useState("");
  const [mapSide, setMapSide] = useState("");
  const [mapQty, setMapQty] = useState("");
  const [mapPrice, setMapPrice] = useState("");
  // Optional manual-mapper columns — "" or NO_COLUMN means "not in this file".
  const [mapExecId, setMapExecId] = useState("");
  const [mapExecTime, setMapExecTime] = useState("");
  const [mapCharges, setMapCharges] = useState<number[]>([]);
  const [q, setQ] = useState("");
  const [importing, setImporting] = useState(false);
  /** The last `initialFile` attached — so the same File object is never re-attached after a reset (or a StrictMode double effect). */
  const attachedInitialFileRef = useRef<File | null>(null);

  useEffect(() => {
    if (!open || !initialFile || attachedInitialFileRef.current === initialFile) return;
    attachedInitialFileRef.current = initialFile;
    setPendingFile(initialFile);
  }, [open, initialFile]);

  const resetAll = () => {
    setStep("drop");
    setFileName("");
    setSheetName(null);
    setPendingFile(null);
    // Re-derive rather than leave whatever the user picked for the PREVIOUS
    // import — this modal is never unmounted between opens (only `open`
    // toggles), so without this an unrelated later import would silently
    // default to whatever partition was last selected instead of the user's
    // configured risk-cap partition.
    setPartition(defaultPartition());
    setStaged([]);
    setSkippedRows(0);
    setFnoSkipped(0);
    setMapCtx(null);
    setMapSymbol("");
    setMapDate("");
    setMapSide("");
    setMapQty("");
    setMapPrice("");
    setMapExecId("");
    setMapExecTime("");
    setMapCharges([]);
    setQ("");
    setImporting(false);
  };

  // Default target/stop from the risk cap — see riskSuggestions() in
  // src/lib/importers/tradeStagingEngine.ts.
  const { suggestTarget, suggestStop } = riskSuggestions(blueprintSettings.defaultRiskCapPct);

  // ── Staging from parsed rows — the pure 4-pass engine ──────────────────────
  const stageRows = (rows: ParsedTradeRow[], skipped: number) => {
    const { staged: final, fnoSkipped } = stageTradeRows(rows, {
      trades,
      partition,
      enableFnoTracking,
      defaultRiskCapPct: blueprintSettings.defaultRiskCapPct,
    });
    setStaged(final);
    setSkippedRows(skipped);
    setFnoSkipped(fnoSkipped);
    setStep("review");
  };

  // ── File intake ────────────────────────────────────────────────────────────
  const handleFile = async (file: File | undefined | null) => {
    if (!file) return;
    if (isSandboxMode) {
      toast.error("Exit the demo sandbox to import real data");
      return;
    }
    const kind = classifyImportFile(file);
    if (kind !== "csv" && kind !== "xlsx") {
      toast.error(kind === "xls" ? LEGACY_XLS_REASON : "That doesn't look like a CSV or Excel (.xlsx) file");
      return;
    }
    if (!partition) {
      toast.error("Pick a target partition first");
      return;
    }
    setFileName(file.name);
    setSheetName(null);
    // CSV → one grid; .xlsx → one grid per sheet (reader lazily imported).
    // The sheet the tradebook parser reads best wins.
    const read = await readImportSheets(file);
    if (read.status === "error") {
      toast.error(read.reason);
      return;
    }
    const { result, sheet } = pickBestSheet(read.sheets, parseTradebookGrid);
    setSheetName(sheet);
    if (result.status === "error") {
      toast.error(result.reason);
      return;
    }
    if (result.status === "needs-mapping") {
      setMapCtx({ headers: result.headers, headerRowIndex: result.headerRowIndex, grid: result.grid });
      // Pre-fill whatever the header DOES reveal — including the optional
      // trade id / charges / execution time columns, which dedup, net P&L
      // and same-day FIFO ordering depend on.
      const s = suggestTradeColumns(result.headers);
      const pick = (idx: number | undefined) => (idx === undefined ? "" : String(idx));
      setMapSymbol(pick(s.symbol));
      setMapDate(pick(s.date));
      setMapSide(pick(s.side));
      setMapQty(pick(s.quantity));
      setMapPrice(pick(s.price));
      setMapExecId(pick(s.executionId));
      setMapExecTime(pick(s.executionTime));
      setMapCharges(s.chargeColumns ?? []);
      setStep("map");
      return;
    }
    stageRows(result.rows, result.skippedRows);
  };

  const applyManualMapping = () => {
    if (!mapCtx) return;
    const idx = (v: string) => (v === "" || v === NO_COLUMN ? undefined : Number(v));
    const built = buildManualTradeMapping({
      symbol: idx(mapSymbol),
      date: idx(mapDate),
      side: idx(mapSide),
      quantity: idx(mapQty),
      price: idx(mapPrice),
      executionId: idx(mapExecId),
      executionTime: idx(mapExecTime),
      chargeColumns: mapCharges,
    });
    if (!built.ok) {
      toast.error(built.reason);
      return;
    }
    const { rows, skippedRows: skipped } = applyTradeMapping(
      mapCtx.grid,
      mapCtx.headerRowIndex,
      built.mapping,
    );
    if (rows.length === 0) {
      toast.error("No parsable trades with that mapping — check the column choices");
      return;
    }
    stageRows(rows, skipped);
  };

  // ── Review derivations ─────────────────────────────────────────────────────
  const filtered = useMemo(() => {
    const s = q.trim().toLowerCase();
    return s ? staged.filter((r) => r.symbol.toLowerCase().includes(s)) : staged;
  }, [staged, q]);

  const roundTripRowsAll = staged.filter((r): r is StagedRoundTripRow => r.kind === "round-trip");
  const buyRows = staged.filter((r): r is StagedBuyRow => r.kind === "buy");
  const closeRows = staged.filter((r): r is StagedCloseRow => r.kind === "close");
  const unmatchedSellRows = staged.filter((r): r is StagedUnmatchedSellRow => r.kind === "unmatched-sell");
  const selectedRoundTrips = roundTripRowsAll.filter((r) => r.selected);
  const selectedBuys = buyRows.filter((r) => r.selected);
  const selectedCloses = closeRows.filter((r) => r.selected);
  const buyVolume =
    buyRows.reduce((s, r) => s + r.quantity * r.price, 0) +
    roundTripRowsAll.reduce((s, r) => s + r.qty * r.entryPrice, 0);
  const sellVolume =
    [...closeRows, ...unmatchedSellRows].reduce((s, r) => s + r.quantity * r.price, 0) +
    roundTripRowsAll.reduce((s, r) => s + r.qty * r.exitPrice, 0);
  const tickerCount = new Set(staged.map((r) => r.symbol)).size;
  const dupCount =
    buyRows.filter((r) => r.isDuplicate).length + roundTripRowsAll.filter((r) => r.isDuplicate).length;
  // Counts only STILL-unchecked mismatches (not the total) — once the user
  // manually re-checks one after reviewing it, it must drop out of this
  // count, or the banner would keep claiming rows are unreviewed forever.
  const qtyMismatchCount =
    closeRows.filter((r) => r.qtyMismatch && !r.selected).length +
    roundTripRowsAll.filter((r) => r.qtyMismatch && !r.selected).length;
  const estimatedNetPnl =
    selectedRoundTrips.reduce((s, r) => s + r.netPnl, 0) + selectedCloses.reduce((s, r) => s + r.netPnl, 0);

  // Loose patch type + one cast at the merge point — every call site below
  // controls exactly which fields it passes for a row it already knows the
  // kind of, so this sidesteps TS's awkward distribution of Partial<...>
  // over a discriminated union for zero real safety loss.
  const patchRow = (key: number, patch: Record<string, unknown>) =>
    setStaged((s) => s.map((r) => (r.key === key ? ({ ...r, ...patch } as StagedTradeRow) : r)));

  const toggleAllRoundTrips = () => {
    const target = !roundTripRowsAll.every((r) => r.selected);
    setStaged((s) => s.map((r) => (r.kind === "round-trip" ? { ...r, selected: target } : r)));
  };

  const toggleAllBuys = () => {
    const target = !buyRows.every((r) => r.selected);
    setStaged((s) => s.map((r) => (r.kind === "buy" ? { ...r, selected: target } : r)));
  };

  const toggleAllCloses = () => {
    const target = !closeRows.every((r) => r.selected);
    setStaged((s) => s.map((r) => (r.kind === "close" ? { ...r, selected: target } : r)));
  };

  const deselectDuplicates = () =>
    setStaged((s) =>
      s.map((r) =>
        (r.kind === "buy" && r.isDuplicate) || (r.kind === "round-trip" && r.isDuplicate)
          ? { ...r, selected: false }
          : r,
      ),
    );

  // ── Commit ─────────────────────────────────────────────────────────────────
  const invalidSelected = selectedBuys.some(
    (r) => !(Number(r.targetPrice) > 0) || !(Number(r.stopLoss) > 0),
  );

  const handleCommit = async () => {
    if (isSandboxMode) {
      toast.error("Exit the demo sandbox to import real data");
      return;
    }
    if (selectedRoundTrips.length === 0 && selectedBuys.length === 0 && selectedCloses.length === 0) {
      toast.error("Select at least one row to import");
      return;
    }
    if (invalidSelected) {
      toast.error("Every selected buy needs a target and stop loss greater than zero");
      return;
    }
    setImporting(true);
    await new Promise((r) => setTimeout(r, 60));

    // Import history: every id this commit creates, plus a pre-close copy of
    // every existing open trade it auto-closes — undo needs both.
    const createdTradeIds: string[] = [];
    const closedTradesBefore: Trade[] = [];

    if (selectedRoundTrips.length > 0) {
      // Created ALREADY CLOSED — status:"closed" plus the full exit shape —
      // via the same batch mutator as ordinary buys (addTrades now accepts
      // an optional per-entry status override for exactly this case).
      const entries = selectedRoundTrips.map((r) => ({
        ticker: r.symbol,
        entryDate: r.entryDate,
        direction: r.side === "short" ? ("SHORT" as const) : ("LONG" as const),
        qty: r.qty,
        entryPrice: r.entryPrice,
        // Structural filler, not a real plan: the position is already
        // closed by the time this exists, so target/stop can never be
        // tested again — the closed-card UI leads with entry/exit/P&L
        // instead of these. Kept only because Trade requires them. Flipped
        // for a short (target below entry, stop above) so they at least
        // read correctly if ever inspected — e.g. via the edit modal.
        targetPrice: Number(r.side === "short" ? suggestStop(r.entryPrice) : suggestTarget(r.entryPrice)),
        stopLoss: Number(r.side === "short" ? suggestTarget(r.entryPrice) : suggestStop(r.entryPrice)),
        source: "Self" as const,
        partition,
        notes: `Round-trip from tradebook (${r.rawSymbol})`.slice(0, 140),
        status: "closed" as const,
        exitDate: r.exitDate,
        exitPrice: r.exitPrice,
        pnl: (r.exitPrice - r.entryPrice) * r.qty,
        netPnl: r.netPnl,
        charges: r.charges,
        closeReason: "other" as const,
        closeExecutionId: r.closeExecutionId,
        exitReason: "tradebook_sync" as const,
        ...(r.assetClass === "fno"
          ? {
              assetClass: "fno" as const,
              expiry: r.fno?.expiry,
              strike: r.fno?.strike ?? undefined,
              optionType: r.fno?.optionType,
            }
          : {}),
      }));
      createdTradeIds.push(...addTrades(entries).ids);
    }

    if (selectedBuys.length > 0) {
      const entries: Array<Omit<Trade, "id" | "status">> = selectedBuys.map((r) => ({
        ticker: r.symbol,
        entryDate: r.dateISO,
        direction: "LONG",
        qty: r.quantity,
        entryPrice: r.price,
        targetPrice: Number(r.targetPrice),
        stopLoss: Number(r.stopLoss),
        source: "Self",
        partition,
        // rawSymbol is already capped at the parser (see MAX_TICKER_LEN's
        // sibling cap in tradebookParser.ts), but slice again here too —
        // matching CsvImportDrawer's NOTES_MAX convention exactly, so this
        // stays correct even if that upstream cap ever changes independently.
        notes: `Imported from tradebook (${r.rawSymbol})`.slice(0, 140),
        // Recorded on the OPEN trade so a future import's Pass 2 can add the
        // exit leg's charges to this entry leg's when it eventually closes.
        charges: r.charges,
        ...(r.assetClass === "fno"
          ? {
              assetClass: "fno" as const,
              expiry: r.fno?.expiry,
              strike: r.fno?.strike ?? undefined,
              optionType: r.fno?.optionType,
            }
          : {}),
      }));
      createdTradeIds.push(...addTrades(entries).ids);
    }

    // Looped rather than a new batch mutator: import-driven closes are
    // bounded by how many positions are currently open (realistically dozens
    // for a personal swing book), unlike bulk buys which can be hundreds of
    // historical rows — addTrades exists for that volume difference, this
    // doesn't need the same treatment.
    for (const r of selectedCloses) {
      const before = closeTrade(
        r.matchedTradeId,
        "other",
        `Auto-closed from tradebook SELL (${r.rawSymbol})`.slice(0, 140),
        {
          exitDate: r.dateISO,
          exitPrice: r.price,
          pnl: r.pnl,
          netPnl: r.netPnl,
          charges: r.charges,
          closeExecutionId: executionFingerprint(r, partition),
        },
      );
      if (before) closedTradesBefore.push(before);
    }

    recordImportBatch({
      kind: "tradebook",
      fileName,
      sheetName,
      sourceLabel: partitionLabel(partition),
      summary: {
        added: selectedRoundTrips.length + selectedBuys.length,
        updated: 0,
        closed: closedTradesBefore.length,
        skipped: staged.length - selectedRoundTrips.length - selectedBuys.length - selectedCloses.length,
      },
      rollback: computeTradebookRollback({ createdTradeIds, closedTradesBefore }),
    });

    setImporting(false);
    const parts: string[] = [];
    if (selectedRoundTrips.length)
      parts.push(`${selectedRoundTrips.length} round trip${selectedRoundTrips.length !== 1 ? "s" : ""}`);
    if (selectedBuys.length) parts.push(`${selectedBuys.length} new trade${selectedBuys.length !== 1 ? "s" : ""}`);
    if (selectedCloses.length)
      parts.push(`${selectedCloses.length} closed position${selectedCloses.length !== 1 ? "s" : ""}`);
    toast.success(`Imported ${parts.join(", ")}`);
    onOpenChange(false);
    resetAll();
  };

  const rendered = filtered.slice(0, ROW_RENDER_CAP);
  const commitLabel = (() => {
    const parts: string[] = [];
    if (selectedRoundTrips.length) parts.push(`${selectedRoundTrips.length} round trip${selectedRoundTrips.length !== 1 ? "s" : ""}`);
    if (selectedBuys.length) parts.push(`${selectedBuys.length} new`);
    if (selectedCloses.length) parts.push(`${selectedCloses.length} close${selectedCloses.length !== 1 ? "s" : ""}`);
    return parts.length ? `Import ${parts.join(" + ")}` : "Import";
  })();

  return (
    <Dialog
      open={open}
      onOpenChange={(v) => {
        onOpenChange(v);
        if (!v) resetAll();
      }}
    >
      <DialogContent className="glass-strong border-glass-border sm:max-w-4xl w-[calc(100vw-2rem)] max-h-[88vh] flex flex-col gap-0 p-0 overflow-hidden">
        <DialogHeader className="px-6 pt-6 pb-4 border-b border-glass-border shrink-0">
          <DialogTitle className="font-display tracking-tight flex items-center gap-2">
            <FileSpreadsheet className="size-4 text-primary" /> Import tradebook
          </DialogTitle>
          <DialogDescription>
            Reconciles round trips, new positions, and closes in one pass — review, then import.
          </DialogDescription>
        </DialogHeader>

        {/* ── Step 1: drop ─────────────────────────────────────────────────── */}
        {step === "drop" && (
          <div className="px-6 py-6 space-y-5 overflow-y-auto">
            <div>
              <Label className="text-[10px] uppercase tracking-wider text-muted-foreground">
                Target partition
              </Label>
              {brokerPartitions.length === 0 ? (
                <p className="text-sm text-muted-foreground mt-2">
                  No broker partitions configured yet — add one in Settings first.
                </p>
              ) : (
                <Select value={partition} onValueChange={(v: PartitionId) => setPartition(v)}>
                  <SelectTrigger className="bg-input/40 border-glass-border mt-1.5">
                    <SelectValue placeholder="Pick a partition" />
                  </SelectTrigger>
                  <SelectContent>
                    {brokerPartitions.map((p: BrokerPartition) => (
                      <SelectItem key={p.id} value={p.id}>
                        {p.name}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              )}
            </div>

            {isSandboxMode && <SandboxImportNotice />}

            <ImportDropZone
              accept={SPREADSHEET_ACCEPT}
              onFile={(f) => void handleFile(f)}
              title="Drag & drop your tradebook (CSV or .xlsx)"
              hint="or click to browse — from Zerodha, Groww, Dhan, or another broker export"
              readyFile={pendingFile}
              readyHint="Ready — confirm the partition above, then continue (or drop a different file)"
              disabled={isSandboxMode}
            />

            {pendingFile && (
              <div className="flex justify-end">
                <Button
                  type="button"
                  onClick={() => void handleFile(pendingFile)}
                  disabled={!partition || isSandboxMode}
                  className="gradient-primary text-primary-foreground border-0 gap-2"
                >
                  Continue <ArrowRight className="size-4" />
                </Button>
              </div>
            )}

            <HelperLinks heading="Get your tradebook from:" links={TRADEBOOK_HELPER_LINKS} />

            <div>
              <PrivacyBadge>100% client-side tradebook parsing — runs entirely in your browser's memory</PrivacyBadge>
            </div>
          </div>
        )}

        {/* ── Step 1.5: manual column mapper (only on auto-detect failure) ──── */}
        {step === "map" && mapCtx && (
          <div className="px-6 py-6 space-y-4 overflow-y-auto">
            <p className="text-sm text-muted-foreground">
              Couldn't auto-detect the columns — map them by hand below. Anything we could recognise
              is already filled in.
            </p>
            <div className="grid sm:grid-cols-2 gap-3">
              <MapField label="Symbol column" value={mapSymbol} onChange={setMapSymbol} headers={mapCtx.headers} />
              <MapField label="Date column" value={mapDate} onChange={setMapDate} headers={mapCtx.headers} />
              <MapField label="Buy/Sell column" value={mapSide} onChange={setMapSide} headers={mapCtx.headers} />
              <MapField label="Quantity column" value={mapQty} onChange={setMapQty} headers={mapCtx.headers} />
              <MapField label="Price column" value={mapPrice} onChange={setMapPrice} headers={mapCtx.headers} />
            </div>
            <div className="rounded-2xl border border-glass-border bg-white/[0.03] p-4 space-y-3">
              <p className="text-[11px] text-muted-foreground">
                Optional — map these if your file has them: the order/trade ID stops a re-import from
                applying the same close twice, charges give you net P&amp;L, and the execution time
                orders same-day buys and sells correctly.
              </p>
              <div className="grid sm:grid-cols-2 gap-3">
                <MapField
                  label="Order / Trade ID column"
                  value={mapExecId}
                  onChange={setMapExecId}
                  headers={mapCtx.headers}
                  optional
                />
                <MapField
                  label="Execution time column"
                  value={mapExecTime}
                  onChange={setMapExecTime}
                  headers={mapCtx.headers}
                  optional
                />
              </div>
              <ChargeColumnsField
                headers={mapCtx.headers}
                value={mapCharges}
                onChange={setMapCharges}
                exclude={[mapSymbol, mapDate, mapSide, mapQty, mapPrice, mapExecId, mapExecTime]}
              />
            </div>
            <div className="flex justify-between pt-2">
              <Button variant="outline" className="border-glass-border" onClick={resetAll}>
                Back
              </Button>
              <Button onClick={applyManualMapping} className="gradient-primary text-primary-foreground border-0">
                Continue to review
              </Button>
            </div>
          </div>
        )}

        {/* ── Step 2: staging review ────────────────────────────────────────── */}
        {step === "review" && (
          <>
            <div className="px-6 py-4 space-y-3 border-b border-glass-border shrink-0">
              <div className="flex flex-wrap gap-x-5 gap-y-1 text-xs">
                <SummaryStat label="Total rows" value={String(staged.length)} />
                {roundTripRowsAll.length > 0 && (
                  <SummaryStat label="Round trips matched" value={String(roundTripRowsAll.length)} tone={CYAN} />
                )}
                <SummaryStat label="New buys" value={String(buyRows.length)} tone={EMERALD} />
                {unmatchedSellRows.length > 0 && (
                  <SummaryStat label="Unmatched sells" value={String(unmatchedSellRows.length)} tone={ROSE} />
                )}
                {(roundTripRowsAll.length > 0 || closeRows.length > 0) && (
                  <SummaryStat
                    label="Estimated net P&L"
                    value={inr(estimatedNetPnl)}
                    tone={estimatedNetPnl >= 0 ? EMERALD : ROSE}
                    sensitive
                  />
                )}
                {closeRows.length > 0 && (
                  <SummaryStat label="Auto-close matches" value={String(closeRows.length)} tone={SKY} />
                )}
                {dupCount > 0 && <SummaryStat label="Duplicates" value={String(dupCount)} tone={AMBER} />}
                {(skippedRows > 0 || fnoSkipped > 0) && (
                  <SummaryStat label="Skipped" value={String(skippedRows + fnoSkipped)} tone={AMBER} />
                )}
                <span
                  className="text-muted-foreground ml-auto truncate max-w-[14rem]"
                  title={sheetName ? `${fileName} · sheet "${sheetName}"` : fileName}
                >
                  {sheetName ? `${fileName} · ${sheetName}` : fileName}
                </span>
              </div>
              {!enableFnoTracking && fnoSkipped > 0 && (
                <p className={`flex items-start gap-1.5 text-[11px] ${AMBER}`}>
                  <TriangleAlert className="size-3.5 shrink-0 mt-0.5" />
                  {fnoSkipped} row{fnoSkipped !== 1 ? "s" : ""} skipped — F&O instruments aren't
                  tracked (turn on F&O tracking in Settings to import them).
                </p>
              )}
              <p className="text-[11px] text-muted-foreground">
                <span className={CYAN}>ROUND-TRIP</span> pairs two fills for the same ticker found in
                this file into one already-closed trade — buy-then-sell is <span className={EMERALD}>LONG</span>,
                sell-then-buy is <span className={ROSE}>SHORT</span>.{" "}
                <span className={SKY}>CLOSE</span> matches a SELL to an existing open position.
                Unpaired <span className={EMERALD}>BUY</span> rows open new trades. Orphan sells (no
                match anywhere) are shown for context only.
              </p>
              <div className="flex flex-wrap items-center gap-2">
                <div className="relative flex-1 min-w-[10rem]">
                  <Search className="size-3.5 absolute left-2.5 top-1/2 -translate-y-1/2 text-muted-foreground" />
                  <Input
                    value={q}
                    onChange={(e) => setQ(e.target.value)}
                    placeholder="Search ticker…"
                    className="pl-8 h-8 text-sm bg-input/40 border-glass-border"
                  />
                </div>
                {roundTripRowsAll.length > 0 && (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    className="h-8 border-glass-border gap-1.5"
                    onClick={toggleAllRoundTrips}
                  >
                    {roundTripRowsAll.every((r) => r.selected) ? (
                      <CheckSquare className="size-3.5" />
                    ) : (
                      <Square className="size-3.5" />
                    )}
                    {roundTripRowsAll.every((r) => r.selected) ? "Deselect all round trips" : "Select all round trips"}
                  </Button>
                )}
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="h-8 border-glass-border gap-1.5"
                  onClick={toggleAllBuys}
                  disabled={buyRows.length === 0}
                >
                  {buyRows.every((r) => r.selected) && buyRows.length > 0 ? (
                    <CheckSquare className="size-3.5" />
                  ) : (
                    <Square className="size-3.5" />
                  )}
                  {buyRows.every((r) => r.selected) && buyRows.length > 0 ? "Deselect all buys" : "Select all buys"}
                </Button>
                {closeRows.length > 0 && (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    className="h-8 border-glass-border gap-1.5"
                    onClick={toggleAllCloses}
                  >
                    {closeRows.every((r) => r.selected) ? (
                      <CheckSquare className="size-3.5" />
                    ) : (
                      <Square className="size-3.5" />
                    )}
                    {closeRows.every((r) => r.selected) ? "Deselect all closes" : "Select all closes"}
                  </Button>
                )}
                {dupCount > 0 && (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    className="h-8 border-glass-border"
                    onClick={deselectDuplicates}
                  >
                    Deselect duplicates
                  </Button>
                )}
              </div>
            </div>

            <div className="flex-1 overflow-y-auto px-6 py-3">
              {rendered.length === 0 ? (
                <p className="text-center text-sm text-muted-foreground py-10">
                  No rows match the current search.
                </p>
              ) : (
                <ul className="space-y-1.5">
                  {rendered.map((r) => {
                    if (r.kind === "round-trip") {
                      return (
                        <li
                          key={r.key}
                          className={`flex items-center gap-3 px-3 py-2.5 rounded-xl border transition-colors ${
                            r.selected
                              ? "border-[oklch(0.76_0.13_195_/_0.4)] bg-[oklch(0.76_0.13_195_/_0.06)]"
                              : "border-glass-border/50 opacity-60"
                          }`}
                        >
                          <button
                            type="button"
                            onClick={() => patchRow(r.key, { selected: !r.selected })}
                            className={`shrink-0 ${r.selected ? CYAN : "text-muted-foreground"}`}
                            aria-label={r.selected ? "Deselect row" : "Select row"}
                          >
                            {r.selected ? <CheckSquare className="size-4" /> : <Square className="size-4" />}
                          </button>
                          <span
                            className="text-xs font-semibold tracking-wider px-2 py-0.5 rounded-md bg-white/[0.06] border border-glass-border shrink-0"
                            title={r.rawSymbol}
                          >
                            {r.symbol}
                          </span>
                          <span
                            className={`text-[9px] font-semibold tracking-wider px-1.5 py-0.5 rounded-md shrink-0 border border-[oklch(0.76_0.13_195_/_0.4)] ${CYAN}`}
                          >
                            ROUND-TRIP
                          </span>
                          <span
                            className={`text-[9px] font-semibold tracking-wider px-1.5 py-0.5 rounded-md shrink-0 border ${
                              r.side === "short"
                                ? `border-[oklch(0.7_0.22_20_/_0.4)] ${ROSE}`
                                : `border-[oklch(0.72_0.18_155_/_0.4)] ${EMERALD}`
                            }`}
                            title={
                              r.side === "short"
                                ? "Sold to open, bought to cover"
                                : "Bought to open, sold to close"
                            }
                          >
                            {r.side === "short" ? "SHORT" : "LONG"}
                          </span>
                          {r.assetClass === "fno" && (
                            <span
                              className={`text-[9px] font-semibold tracking-wider px-1.5 py-0.5 rounded-md border border-glass-border shrink-0 ${AMBER}`}
                              title={
                                r.fno
                                  ? `${r.fno.instrument} ${r.fno.optionType}${r.fno.strike ? ` ${r.fno.strike}` : ""} · ${r.fno.expiry}`
                                  : "F&O contract — couldn't decode the symbol shape"
                              }
                            >
                              F&O{r.fno?.optionType ? ` ${r.fno.optionType}` : ""}
                            </span>
                          )}
                          {r.qtyMismatch && (
                            <span
                              className={`shrink-0 inline-flex items-center gap-1 text-[9px] font-semibold tracking-wider px-1.5 py-0.5 rounded-md border border-[oklch(0.78_0.14_80_/_0.4)] ${AMBER}`}
                              title="The buy and sell legs in this file had different quantities — review before confirming"
                            >
                              <TriangleAlert className="size-2.5" /> QTY MISMATCH
                            </span>
                          )}
                          {r.isDuplicate && (
                            <span
                              className={`shrink-0 inline-flex items-center gap-1 text-[9px] font-semibold tracking-wider px-1.5 py-0.5 rounded-md border border-[oklch(0.78_0.14_80_/_0.4)] ${AMBER}`}
                              title="A trade with this same execution already exists from a past import"
                            >
                              <TriangleAlert className="size-2.5" /> DUP
                            </span>
                          )}
                          <span className="text-[11px] text-muted-foreground shrink-0 tnum">
                            <Sensitive>{inr(r.entryPrice)}</Sensitive> ➔ <Sensitive>{inr(r.exitPrice)}</Sensitive>
                          </span>
                          <span className="text-[10px] text-muted-foreground shrink-0">
                            {r.durationDays === 0 ? "Intraday" : `${r.durationDays}d`}
                          </span>
                          <span className="text-[10px] text-muted-foreground shrink-0 tnum ml-auto md:ml-0">
                            Charges <Sensitive>{inr(r.charges)}</Sensitive>
                          </span>
                          <span className={`tnum text-xs font-semibold shrink-0 ${r.netPnl >= 0 ? EMERALD : ROSE}`}>
                            <Sensitive>
                              {r.netPnl >= 0 ? "+" : ""}
                              {inr(r.netPnl)}
                            </Sensitive>
                          </span>
                          <span className={`tnum text-[10px] shrink-0 ${r.roiPct >= 0 ? EMERALD : ROSE}`}>
                            {r.roiPct >= 0 ? "+" : ""}
                            {(r.roiPct * 100).toFixed(1)}%
                          </span>
                        </li>
                      );
                    }
                    return (
                    <li
                      key={r.key}
                      className={`flex items-center gap-3 px-3 py-2.5 rounded-xl border transition-colors ${
                        r.kind === "unmatched-sell"
                          ? "border-glass-border/40 opacity-50"
                          : r.kind === "close"
                            ? r.selected
                              ? "border-[oklch(0.75_0.14_230_/_0.4)] bg-[oklch(0.75_0.14_230_/_0.06)]"
                              : "border-glass-border/50 opacity-60"
                            : r.selected
                              ? "border-glass-border bg-white/[0.04]"
                              : "border-glass-border/50 opacity-60"
                      }`}
                    >
                      {r.kind !== "unmatched-sell" ? (
                        <button
                          type="button"
                          onClick={() => patchRow(r.key, { selected: !r.selected })}
                          className={`shrink-0 ${r.selected ? (r.kind === "close" ? SKY : "text-primary") : "text-muted-foreground"}`}
                          aria-label={r.selected ? "Deselect row" : "Select row"}
                        >
                          {r.selected ? <CheckSquare className="size-4" /> : <Square className="size-4" />}
                        </button>
                      ) : (
                        <span className="size-4 shrink-0" />
                      )}
                      <span className="tnum text-xs text-muted-foreground shrink-0 w-16">
                        {fmtDate(r.dateISO).slice(0, 6)}
                      </span>
                      <span
                        className="text-xs font-semibold tracking-wider px-2 py-0.5 rounded-md bg-white/[0.06] border border-glass-border shrink-0"
                        title={r.rawSymbol}
                      >
                        {r.symbol}
                      </span>
                      <span
                        className={`text-[9px] font-semibold tracking-wider px-1.5 py-0.5 rounded-md shrink-0 ${
                          r.kind === "close"
                            ? `border border-[oklch(0.75_0.14_230_/_0.4)] ${SKY}`
                            : r.side === "buy"
                              ? `border border-[oklch(0.72_0.18_155_/_0.4)] ${EMERALD}`
                              : `border border-[oklch(0.7_0.22_20_/_0.4)] ${ROSE}`
                        }`}
                      >
                        {r.kind === "close" ? "CLOSE" : r.side.toUpperCase()}
                      </span>
                      {r.kind === "buy" && r.assetClass === "fno" && (
                        <span
                          className={`text-[9px] font-semibold tracking-wider px-1.5 py-0.5 rounded-md border border-glass-border shrink-0 ${AMBER}`}
                          title={
                            r.fno
                              ? `${r.fno.instrument} ${r.fno.optionType}${r.fno.strike ? ` ${r.fno.strike}` : ""} · ${r.fno.expiry}`
                              : "F&O contract — couldn't decode the symbol shape"
                          }
                        >
                          F&O{r.fno?.optionType ? ` ${r.fno.optionType}` : ""}
                          {r.fno?.strike ? ` ${r.fno.strike}` : ""}
                        </span>
                      )}
                      {r.kind === "buy" && r.isDuplicate && (
                        <span
                          className={`shrink-0 inline-flex items-center gap-1 text-[9px] font-semibold tracking-wider px-1.5 py-0.5 rounded-md border border-[oklch(0.78_0.14_80_/_0.4)] ${AMBER}`}
                          title="An open trade with the same ticker, date, quantity and price already exists in this partition"
                        >
                          <TriangleAlert className="size-2.5" /> DUP
                        </span>
                      )}
                      {r.kind === "close" && r.qtyMismatch && (
                        <span
                          className={`shrink-0 inline-flex items-center gap-1 text-[9px] font-semibold tracking-wider px-1.5 py-0.5 rounded-md border border-[oklch(0.78_0.14_80_/_0.4)] ${AMBER}`}
                          title={`Sold ${r.quantity} but the matched open position was ${r.matchedTrade.qty} — review before confirming`}
                        >
                          <TriangleAlert className="size-2.5" /> QTY {r.quantity}≠{r.matchedTrade.qty}
                        </span>
                      )}
                      {r.kind === "unmatched-sell" && !r.alreadyClosed && (
                        <span
                          className={`shrink-0 inline-flex items-center gap-1 text-[9px] font-semibold tracking-wider px-1.5 py-0.5 rounded-md border border-[oklch(0.78_0.14_80_/_0.4)] ${AMBER}`}
                        >
                          <TriangleAlert className="size-2.5" /> NO MATCH
                        </span>
                      )}
                      <span className="tnum text-xs text-muted-foreground shrink-0 w-14 text-right">
                        {r.quantity}
                      </span>
                      <span className="tnum text-sm shrink-0 w-24 text-right">
                        <Sensitive>{inr(r.price)}</Sensitive>
                      </span>
                      <span className="tnum text-sm font-semibold shrink-0 w-28 text-right">
                        <Sensitive>{inr(r.quantity * r.price)}</Sensitive>
                      </span>
                      {r.kind === "buy" && (
                        <div className="flex items-center gap-1.5 shrink-0">
                          <Input
                            type="number"
                            step="0.05"
                            value={r.targetPrice}
                            onChange={(e) => patchRow(r.key, { targetPrice: e.target.value })}
                            className="h-7 w-20 text-xs bg-input/40 border-glass-border tnum"
                            placeholder="Target"
                            title="Target price"
                          />
                          <Input
                            type="number"
                            step="0.05"
                            value={r.stopLoss}
                            onChange={(e) => patchRow(r.key, { stopLoss: e.target.value })}
                            className="h-7 w-20 text-xs bg-input/40 border-glass-border tnum"
                            placeholder="Stop"
                            title="Stop loss"
                          />
                        </div>
                      )}
                      {r.kind === "close" && (
                        <div className="flex items-center gap-2 shrink-0 w-[15rem] justify-end">
                          <span
                            className="text-[10px] text-muted-foreground truncate max-w-[5.5rem]"
                            title={`Entered ${fmtDate(r.matchedTrade.entryDate)} @ ${inr(r.matchedTrade.entryPrice)}`}
                          >
                            vs {inr(r.matchedTrade.entryPrice)}
                          </span>
                          {r.charges > 0 && (
                            <span className="text-[10px] text-muted-foreground tnum" title="Charges deducted">
                              -{inr(r.charges)}
                            </span>
                          )}
                          <span className={`tnum text-xs font-semibold ${r.netPnl >= 0 ? EMERALD : ROSE}`}>
                            <Sensitive>{inr(r.netPnl)}</Sensitive>
                          </span>
                          <span className={`tnum text-[10px] ${r.roiPct >= 0 ? EMERALD : ROSE}`}>
                            {r.roiPct >= 0 ? "+" : ""}
                            {(r.roiPct * 100).toFixed(1)}%
                          </span>
                        </div>
                      )}
                      {r.kind === "unmatched-sell" && (
                        <span className="text-[10px] text-muted-foreground shrink-0 w-[10.5rem]">
                          {r.alreadyClosed ? "already closed (past import)" : "no matching open position"}
                        </span>
                      )}
                    </li>
                    );
                  })}
                </ul>
              )}
              {filtered.length > ROW_RENDER_CAP && (
                <p className="text-center text-xs text-muted-foreground py-3">
                  Showing first {ROW_RENDER_CAP} of {filtered.length} matching rows — refine the
                  search to see the rest. Selection still applies to all of them.
                </p>
              )}
            </div>

            <div className="px-6 py-4 border-t border-glass-border shrink-0 space-y-2">
              {/* Persistent, not just a toast on click — a disabled button
                  with no visible reason (e.g. every suggested stop landed on
                  ₹0 because Settings has the risk cap configured at 100%) is
                  a silent dead end otherwise. */}
              {invalidSelected && (
                <p className={`flex items-start gap-1.5 text-[11px] ${AMBER}`}>
                  <TriangleAlert className="size-3.5 shrink-0 mt-0.5" />
                  Every selected buy needs a target and stop loss greater than zero — check the
                  highlighted rows above.
                </p>
              )}
              {qtyMismatchCount > 0 && (
                <p className={`flex items-start gap-1.5 text-[11px] ${AMBER}`}>
                  <TriangleAlert className="size-3.5 shrink-0 mt-0.5" />
                  {qtyMismatchCount} row{qtyMismatchCount !== 1 ? "s" : ""} left unchecked — the buy
                  and sell quantities didn't exactly match. Review before including them.
                </p>
              )}
              <div className="flex items-center justify-between gap-3">
                <Button
                  type="button"
                  variant="outline"
                  className="border-glass-border"
                  onClick={() => {
                    onOpenChange(false);
                    resetAll();
                  }}
                >
                  Cancel
                </Button>
                <Button
                  type="button"
                  onClick={() => void handleCommit()}
                  disabled={
                    importing ||
                    isSandboxMode ||
                    (selectedRoundTrips.length === 0 && selectedBuys.length === 0 && selectedCloses.length === 0) ||
                    invalidSelected
                  }
                  className="gradient-primary text-primary-foreground border-0 gap-2 glow"
                >
                  {importing ? <Loader2 className="size-4 animate-spin" /> : <FileSpreadsheet className="size-4" />}
                  {commitLabel}
                </Button>
              </div>
            </div>
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}

// ─── Small pieces ────────────────────────────────────────────────────────────
function SummaryStat({
  label,
  value,
  tone,
  sensitive,
}: {
  label: string;
  value: string;
  tone?: string;
  sensitive?: boolean;
}) {
  const val = <span className={`tnum font-semibold ${tone ?? "text-foreground"}`}>{value}</span>;
  return (
    <span className="text-muted-foreground">
      {label}: {sensitive ? <Sensitive>{val}</Sensitive> : val}
    </span>
  );
}

/** Select value for "this file has no such column" — Radix Select items can't use "". */
const NO_COLUMN = "none";

function MapField({
  label,
  value,
  onChange,
  headers,
  optional = false,
}: {
  label: string;
  value: string;
  onChange: (v: string) => void;
  headers: string[];
  /** Adds a "Not in this file" choice and a matching placeholder. */
  optional?: boolean;
}) {
  return (
    <div>
      <Label className="text-[10px] uppercase tracking-wider text-muted-foreground">{label}</Label>
      <Select value={value} onValueChange={onChange}>
        <SelectTrigger aria-label={label} className="bg-input/40 border-glass-border mt-1.5">
          <SelectValue placeholder={optional ? "Not in this file" : "Pick a column"} />
        </SelectTrigger>
        <SelectContent>
          {optional && <SelectItem value={NO_COLUMN}>Not in this file</SelectItem>}
          {headers.map((h, i) => (
            <SelectItem key={i} value={String(i)}>
              {h}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </div>
  );
}

/**
 * Multi-pick for charge columns — every picked column is summed per fill
 * (brokerage + STT + GST…, or one combined "Charges" column). Columns already
 * used by another field are hidden so one column can't mean two things.
 */
function ChargeColumnsField({
  headers,
  value,
  onChange,
  exclude,
}: {
  headers: string[];
  value: number[];
  onChange: (v: number[]) => void;
  exclude: string[];
}) {
  const choices = headers
    .map((h, i) => ({ h, i }))
    .filter(({ i }) => value.includes(i) || !exclude.includes(String(i)));
  const toggle = (i: number) =>
    onChange(value.includes(i) ? value.filter((v) => v !== i) : [...value, i].sort((a, b) => a - b));
  return (
    <div>
      <p className="text-[10px] uppercase tracking-wider text-muted-foreground">
        Charges columns <span className="normal-case tracking-normal">(summed per trade)</span>
      </p>
      <div className="flex flex-wrap gap-1.5 mt-1.5" role="group" aria-label="Charges columns">
        {choices.map(({ h, i }) => {
          const active = value.includes(i);
          return (
            <button
              key={i}
              type="button"
              aria-pressed={active}
              onClick={() => toggle(i)}
              className={`text-xs px-2.5 py-1 rounded-full border transition-colors ${
                active
                  ? "border-primary/50 bg-primary/15 text-foreground"
                  : "border-glass-border text-muted-foreground hover:text-foreground hover:border-primary/40"
              }`}
            >
              {h}
            </button>
          );
        })}
      </div>
      {value.length === 0 && (
        <p className="text-[11px] text-muted-foreground mt-1.5">
          None picked — P&amp;L will be gross of charges.
        </p>
      )}
    </div>
  );
}
