/**
 * CAS PDF import — a CDSL/NSDL eCAS or a CAMS/KFintech mutual fund CAS:
 * decrypt, detect holdings (broker accounts for an eCAS, one row per scheme
 * for an MF CAS), map each to a brokerPartition, commit as one batch of
 * portfolio snapshots (Track 3.2; MF CAS in v3.5.1).
 *
 * The parser (src/lib/parsers/ecasParser.ts) is pulled in via a DYNAMIC
 * import inside the submit handler, never a static top-level import here.
 * Two independent reasons: pdfjs-dist is a large, worker-dependent library
 * that most sessions never touch (most users won't import an eCAS the
 * moment the analytics page loads), and — more importantly — this app is
 * server-rendered (TanStack Start), and pdf.js has no SSR-safe entry this
 * app relies on. A static import would put it on the path the server
 * bundle has to resolve; a dynamic import confines it to a lazy chunk that
 * only ever loads from this component's own client-side event handler.
 */

import { useEffect, useMemo, useRef, useState } from "react";
import {
  CheckSquare, Eye, EyeOff, FileLock2, Loader2, Lock, Square, TriangleAlert,
} from "lucide-react";
import { toast } from "sonner";
import { useStore, type BrokerPartition, type PartitionId } from "@/lib/store";
import type { EcasHolding, EcasHoldingCategory, StatementKind } from "@/lib/parsers/ecasText";
import type { MfScheme } from "@/lib/parsers/camsCasText";
import { computeSnapshotRollback } from "@/lib/importers/importHistory";
import { inr, pinToNoonUTC, todayLocalISO } from "@/lib/format";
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

type Step = "upload" | "review";

type StagedHolding = EcasHolding & {
  key: number;
  selected: boolean;
  partitionId: PartitionId;
  /** The scheme row behind this holding — MF CAS only. */
  scheme?: MfScheme;
};

const EMERALD = "text-[oklch(0.78_0.16_155)]";
const AMBER = "text-[oklch(0.82_0.13_80)]";
const ROSE = "text-[oklch(0.78_0.18_25)]";

/** Where to actually get a CAS — CDSL/NSDL cover demat, MFCentral issues the combined CAMS + KFintech MF CAS. */
const ECAS_HELPER_LINKS = [
  { label: "CDSL eCAS", url: "https://www.cdslindia.com/cas/logincas.aspx" },
  { label: "NSDL CAS", url: "https://cas.nsdl.com/" },
  { label: "MFCentral (CAMS + KFintech)", url: "https://www.mfcentral.com/" },
];

const KIND_LABEL: Record<StatementKind, string> = {
  nsdl_cdsl_ecas: "CDSL / NSDL eCAS",
  cams_kfintech_cas: "CAMS / KFintech mutual fund CAS",
};

const unitsFmt = new Intl.NumberFormat("en-IN", { maximumFractionDigits: 3 });
const navFmt = new Intl.NumberFormat("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 4 });

/** First brokerPartition matching the holding's category, else the first partition overall. */
function defaultPartitionFor(category: EcasHoldingCategory, brokerPartitions: BrokerPartition[]): PartitionId {
  return (brokerPartitions.find((p) => p.category === category) ?? brokerPartitions[0])?.id ?? "";
}

/** One staged row per scheme — every scheme defaults to the Mutual Funds partition. */
function schemeHoldings(schemes: MfScheme[]): (EcasHolding & { scheme: MfScheme })[] {
  return schemes.map((s) => ({
    sourceName: s.schemeName || `Folio ${s.folio || "?"}`,
    amount: s.marketValue,
    category: "mutual_funds",
    scheme: s,
  }));
}

export function EcasImportDialog({
  open,
  onOpenChange,
  initialFile = null,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /**
   * A PDF already chosen elsewhere (ImportHub's auto-detection hand-off) —
   * attached on open so the user only has to enter the password.
   */
  initialFile?: File | null;
}) {
  const {
    brokerPartitions,
    partitionLabel,
    portfolioSnapshots,
    addPortfolioSnapshots,
    isSandboxMode,
    recordImportBatch,
  } = useStore();

  const [step, setStep] = useState<Step>("upload");
  const [file, setFile] = useState<File | null>(null);
  const [password, setPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [parsing, setParsing] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [rawPreview, setRawPreview] = useState("");
  const [showRawPreview, setShowRawPreview] = useState(false);

  const [statementDate, setStatementDate] = useState(todayLocalISO());
  const [statementKind, setStatementKind] = useState<StatementKind>("nsdl_cdsl_ecas");
  const [skippedZeroBalance, setSkippedZeroBalance] = useState(0);
  const [staged, setStaged] = useState<StagedHolding[]>([]);
  const [committing, setCommitting] = useState(false);
  /** The last `initialFile` attached — so the same File object is never re-attached after a reset (or a StrictMode double effect). */
  const attachedInitialFileRef = useRef<File | null>(null);

  const resetAll = () => {
    setStep("upload");
    setFile(null);
    setPassword("");
    setShowPassword(false);
    setParsing(false);
    setErrorMsg(null);
    setRawPreview("");
    setShowRawPreview(false);
    setStatementDate(todayLocalISO());
    setStatementKind("nsdl_cdsl_ecas");
    setSkippedZeroBalance(0);
    setStaged([]);
    setCommitting(false);
  };

  const pickFile = (f: File | undefined | null) => {
    if (!f) return;
    if (!/\.pdf$/i.test(f.name) && f.type !== "application/pdf") {
      toast.error("That doesn't look like a PDF file");
      return;
    }
    setFile(f);
    setErrorMsg(null);
  };

  useEffect(() => {
    if (!open || !initialFile || attachedInitialFileRef.current === initialFile) return;
    attachedInitialFileRef.current = initialFile;
    pickFile(initialFile);
  }, [open, initialFile]);

  // ── Decrypt + parse ────────────────────────────────────────────────────────
  const handleDecrypt = async () => {
    if (parsing) return; // Enter-key + button-click race — avoid overlapping parses
    if (isSandboxMode) {
      toast.error("Exit the demo sandbox to import real data");
      return;
    }
    if (!file) {
      toast.error("Choose your CAS PDF first");
      return;
    }
    setParsing(true);
    setErrorMsg(null);
    try {
      const buffer = await file.arrayBuffer();
      // Dynamic import — see the file-level doc comment for why this can
      // never become a static import.
      const { parseEcasPdf } = await import("@/lib/parsers/ecasParser");
      const outcome = await parseEcasPdf(buffer, password);

      if (outcome.status === "password-required") {
        setErrorMsg("This PDF is password-protected — enter the password above.");
        return;
      }
      if (outcome.status === "wrong-password") {
        setErrorMsg(
          "That password didn't unlock the file — an eCAS uses your PAN/DOB, an MF CAS the password you set when requesting it.",
        );
        return;
      }
      if (outcome.status === "error") {
        setErrorMsg(outcome.reason);
        return;
      }

      setRawPreview(outcome.rawTextPreview ?? "");
      setStatementDate(outcome.statementDate || todayLocalISO());
      setStatementKind(outcome.statementKind);
      setSkippedZeroBalance(outcome.skippedZeroBalance);
      const holdings: (EcasHolding & { scheme?: MfScheme })[] =
        outcome.statementKind === "cams_kfintech_cas"
          ? schemeHoldings(outcome.schemes)
          : outcome.holdings;
      setStaged(
        holdings.map((h, i) => ({
          ...h,
          key: i,
          selected: true,
          partitionId: defaultPartitionFor(h.category, brokerPartitions),
        })),
      );
      setStep("review");
    } catch {
      setErrorMsg("Couldn't process this PDF — it may be corrupted or in an unsupported format.");
    } finally {
      setParsing(false);
    }
  };

  // ── Review derivations ─────────────────────────────────────────────────────
  const pinnedDate = useMemo(() => pinToNoonUTC(statementDate), [statementDate]);
  const willUpdate = (partitionId: PartitionId) =>
    portfolioSnapshots.some((s) => s.brokerPartition === partitionId && s.snapshotDate === pinnedDate);

  const selectedRows = staged.filter((r) => r.selected);
  const selectedTotal = selectedRows.reduce((s, r) => s + r.amount, 0);

  // A snapshot is ONE value per partition per date, but several detected
  // holdings can map to the same partition (e.g. Zerodha and Dhan both
  // defaulting to the first equity partition). They're summed into a single
  // entry at commit — two entries for one (date, partition) would create
  // duplicate local rows AND make the cloud upsert fail outright ("ON
  // CONFLICT DO UPDATE command cannot affect row a second time").
  const partitionTotals = new Map<PartitionId, { total: number; count: number }>();
  for (const r of selectedRows) {
    const acc = partitionTotals.get(r.partitionId) ?? { total: 0, count: 0 };
    partitionTotals.set(r.partitionId, { total: acc.total + r.amount, count: acc.count + 1 });
  }
  const snapshotEntries = [...partitionTotals].map(([brokerPartition, { total }]) => ({
    brokerPartition,
    currentValue: Math.round(total * 100) / 100,
  }));
  const isSharedPartition = (id: PartitionId) => (partitionTotals.get(id)?.count ?? 0) > 1;

  const patchRow = (key: number, patch: Partial<StagedHolding>) =>
    setStaged((s) => s.map((r) => (r.key === key ? { ...r, ...patch } : r)));

  const isMfCas = statementKind === "cams_kfintech_cas";
  /** The partition every row shares, if they all share one — shown by the "Map all schemes to…" picker. */
  const commonPartition =
    staged.length > 0 && staged.every((r) => r.partitionId === staged[0].partitionId)
      ? staged[0].partitionId
      : "";
  const mapAllTo = (partitionId: PartitionId) =>
    setStaged((s) => s.map((r) => ({ ...r, partitionId })));

  // ── Commit ─────────────────────────────────────────────────────────────────
  const handleCommit = async () => {
    if (!statementDate) {
      toast.error("Pick a statement date first");
      return;
    }
    if (selectedRows.length === 0) {
      toast.error("Select at least one holding to record");
      return;
    }
    if (isSandboxMode) {
      toast.error("Exit the demo sandbox to import real data");
      return;
    }
    setCommitting(true);
    await new Promise((r) => setTimeout(r, 60)); // let the spinner paint before the sync batch write
    const { written, replaced } = addPortfolioSnapshots(
      snapshotEntries,
      isMfCas ? "Imported from CAMS/KFintech MF CAS" : "Imported from eCAS PDF",
      pinnedDate,
    );
    // Import history: new snapshots are deleted on undo, overwritten
    // (same date + partition) ones are restored to their prior value.
    const kind = isMfCas ? "cams_cas" : "ecas";
    const rollback = computeSnapshotRollback({ kind, before: replaced, written });
    recordImportBatch({
      kind,
      fileName: file?.name ?? "statement.pdf",
      sheetName: null,
      sourceLabel: KIND_LABEL[statementKind],
      summary: {
        added: rollback.createdSnapshotIds.length,
        updated: rollback.restoredSnapshots.length,
        closed: 0,
        skipped: staged.length - selectedRows.length,
      },
      rollback,
    });
    setCommitting(false);
    const combined = selectedRows.length - snapshotEntries.length;
    toast.success(
      `Recorded ${snapshotEntries.length} snapshot${snapshotEntries.length !== 1 ? "s" : ""} from your ${isMfCas ? "MF CAS" : "eCAS"}` +
        (combined > 0
          ? ` (${isMfCas ? "schemes" : "holdings"} sharing a partition were combined)`
          : ""),
    );
    onOpenChange(false);
    resetAll();
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(v) => {
        onOpenChange(v);
        if (!v) resetAll();
      }}
    >
      <DialogContent className="glass-strong border-glass-border sm:max-w-2xl w-[calc(100vw-2rem)] max-h-[88vh] flex flex-col gap-0 p-0 overflow-hidden">
        <DialogHeader className="px-6 pt-6 pb-4 border-b border-glass-border shrink-0">
          <DialogTitle className="font-display tracking-tight flex items-center gap-2">
            <FileLock2 className="size-4 text-primary" /> Import a CAS statement
          </DialogTitle>
          <DialogDescription>
            Decrypt a CDSL/NSDL eCAS or a CAMS/KFintech mutual fund CAS and record its holdings as
            portfolio snapshots.
          </DialogDescription>
        </DialogHeader>

        {/* ── Step 1: upload & password ────────────────────────────────────── */}
        {step === "upload" && (
          <div className="px-6 py-6 space-y-5 overflow-y-auto">
            {isSandboxMode && <SandboxImportNotice />}

            <ImportDropZone
              accept=".pdf,application/pdf"
              onFile={pickFile}
              title="Drag & drop your CAS PDF"
              hint="or click to browse — a CDSL/NSDL eCAS, or a CAMS/KFintech MF CAS (e.g. from MFCentral)"
              readyFile={file}
              readyHint="Click to choose a different file"
              disabled={isSandboxMode}
            />

            <HelperLinks heading="Need your statement? Generate or download here:" links={ECAS_HELPER_LINKS} />

            <div>
              <Label htmlFor="ecas-pw" className="text-[10px] uppercase tracking-wider text-muted-foreground">
                PDF Password
              </Label>
              <div className="relative mt-1.5">
                <Lock className="size-4 absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground" />
                <Input
                  id="ecas-pw"
                  type={showPassword ? "text" : "password"}
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  onKeyDown={(e) => e.key === "Enter" && (e.preventDefault(), void handleDecrypt())}
                  className="pl-9 pr-10 bg-input/40 border-glass-border"
                  placeholder="••••••••"
                  autoComplete="off"
                />
                <button
                  type="button"
                  onClick={() => setShowPassword((v) => !v)}
                  aria-label={showPassword ? "Hide password" : "Show password"}
                  className="absolute right-3 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground"
                >
                  {showPassword ? <EyeOff className="size-4" /> : <Eye className="size-4" />}
                </button>
              </div>
              <p className="text-[11px] text-muted-foreground mt-1.5">
                eCAS: usually your PAN in UPPERCASE, or your date of birth as DDMMYYYY. CAMS/KFintech
                MF CAS: the password you chose when requesting it.
              </p>
            </div>

            {errorMsg && (
              <p className={`flex items-start gap-1.5 text-xs ${AMBER}`}>
                <TriangleAlert className="size-3.5 shrink-0 mt-0.5" /> {errorMsg}
              </p>
            )}

            <div>
              <PrivacyBadge>
                100% client-side decryption — runs in your browser's memory; the PDF and password
                never leave this device
              </PrivacyBadge>
            </div>

            <div className="flex justify-between pt-1">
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
                onClick={() => void handleDecrypt()}
                disabled={!file || parsing || isSandboxMode}
                className="gradient-primary text-primary-foreground border-0 gap-2"
              >
                {parsing ? <Loader2 className="size-4 animate-spin" /> : <FileLock2 className="size-4" />}
                Decrypt &amp; continue
              </Button>
            </div>
          </div>
        )}

        {/* ── Step 2: mapping & review ──────────────────────────────────────── */}
        {step === "review" && (
          <>
            <div className="px-6 py-4 space-y-3 border-b border-glass-border shrink-0">
              <div>
                <Label className="text-[10px] uppercase tracking-wider text-muted-foreground">
                  Statement date
                </Label>
                <Input
                  type="date"
                  value={statementDate}
                  onChange={(e) => setStatementDate(e.target.value)}
                  className="bg-input/40 border-glass-border mt-1.5 max-w-[12rem]"
                />
                {!statementDate && (
                  <p className={`text-[11px] mt-1 ${AMBER}`}>Couldn't detect a date — pick one above.</p>
                )}
              </div>
              <div className="flex items-center justify-between gap-3 text-xs">
                <span className="text-muted-foreground">
                  <span className="text-foreground font-medium">{KIND_LABEL[statementKind]}</span> ·{" "}
                  {staged.length} {isMfCas ? "scheme" : "holding"}
                  {staged.length !== 1 ? "s" : ""} detected · {selectedRows.length} selected
                  {isMfCas && skippedZeroBalance > 0 && (
                    <>
                      {" "}
                      · {skippedZeroBalance} closed folio{skippedZeroBalance !== 1 ? "s" : ""} skipped
                    </>
                  )}
                </span>
                <span className={`tnum font-semibold shrink-0 ${EMERALD}`}>
                  <Sensitive>{inr(selectedTotal)}</Sensitive>
                </span>
              </div>
              {isMfCas && staged.length > 1 && brokerPartitions.length > 0 && (
                <div className="flex flex-wrap items-center gap-2">
                  <Label className="text-[10px] uppercase tracking-wider text-muted-foreground">
                    Map all schemes to
                  </Label>
                  <Select value={commonPartition} onValueChange={(v: PartitionId) => mapAllTo(v)}>
                    <SelectTrigger
                      aria-label="Map all schemes to a partition"
                      className="h-8 w-48 text-xs bg-input/40 border-glass-border"
                    >
                      <SelectValue placeholder="Map all schemes to…" />
                    </SelectTrigger>
                    <SelectContent>
                      {brokerPartitions.map((p) => (
                        <SelectItem key={p.id} value={p.id}>
                          {p.name}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                  {commonPartition && selectedRows.length > 1 && (
                    <span className="text-[10px] text-muted-foreground">
                      Recorded as one snapshot — schemes in the same partition are summed
                    </span>
                  )}
                </div>
              )}
            </div>

            <div className="flex-1 overflow-y-auto px-6 py-3">
              {staged.length === 0 ? (
                <div className="text-center py-8 space-y-3">
                  <p className="text-sm text-muted-foreground">
                    {isMfCas
                      ? `No live schemes were detected in this ${KIND_LABEL[statementKind]}${
                          skippedZeroBalance > 0 ? ` (${skippedZeroBalance} closed folio${skippedZeroBalance !== 1 ? "s" : ""} skipped)` : ""
                        }.`
                      : "No holdings were auto-detected in this statement."}{" "}
                    Your data model here doesn't change what's in the PDF — you can still add
                    snapshots manually from the values shown in your statement.
                  </p>
                  {rawPreview && (
                    <button
                      type="button"
                      onClick={() => setShowRawPreview((v) => !v)}
                      className="text-xs text-primary underline underline-offset-2"
                    >
                      {showRawPreview ? "Hide" : "Show"} extracted text (for troubleshooting)
                    </button>
                  )}
                  {showRawPreview && (
                    <pre className="text-left text-[10px] leading-relaxed text-muted-foreground bg-white/[0.03] border border-glass-border rounded-xl p-3 max-h-56 overflow-y-auto whitespace-pre-wrap">
                      {rawPreview}
                    </pre>
                  )}
                </div>
              ) : (
                <ul className="space-y-1.5">
                  {staged.map((r) => (
                    <li
                      key={r.key}
                      className={`flex items-center gap-3 px-3 py-2.5 rounded-xl border transition-colors ${
                        r.selected ? "border-glass-border bg-white/[0.04]" : "border-glass-border/50 opacity-60"
                      }`}
                    >
                      <button
                        type="button"
                        onClick={() => patchRow(r.key, { selected: !r.selected })}
                        className={`shrink-0 ${r.selected ? "text-primary" : "text-muted-foreground"}`}
                        aria-label={r.selected ? "Exclude this holding" : "Include this holding"}
                      >
                        {r.selected ? <CheckSquare className="size-4" /> : <Square className="size-4" />}
                      </button>
                      <div className="min-w-0 flex-1">
                        <p className="text-sm font-medium truncate" title={r.sourceName}>
                          {r.sourceName}
                        </p>
                        {r.scheme && <SchemeDetails scheme={r.scheme} />}
                        {willUpdate(r.partitionId) && (
                          <p className={`text-[10px] ${AMBER}`}>
                            Updates the existing snapshot for {partitionLabel(r.partitionId)} on this date
                          </p>
                        )}
                        {r.selected && isSharedPartition(r.partitionId) && (
                          <p className="text-[10px] text-muted-foreground">
                            Combined with other {isMfCas ? "schemes" : "holdings"} mapped to{" "}
                            {partitionLabel(r.partitionId)}
                          </p>
                        )}
                      </div>
                      <span className="tnum text-sm font-semibold shrink-0">
                        <Sensitive>{inr(r.amount)}</Sensitive>
                      </span>
                      <Select
                        value={r.partitionId}
                        onValueChange={(v: PartitionId) => patchRow(r.key, { partitionId: v })}
                      >
                        <SelectTrigger
                          aria-label={`Partition for ${r.sourceName}`}
                          className="h-8 w-40 text-xs bg-input/40 border-glass-border shrink-0"
                        >
                          <SelectValue placeholder="Pick partition" />
                        </SelectTrigger>
                        <SelectContent>
                          {brokerPartitions.map((p) => (
                            <SelectItem key={p.id} value={p.id}>
                              {p.name}
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    </li>
                  ))}
                </ul>
              )}
            </div>

            <div className="px-6 py-4 border-t border-glass-border flex items-center justify-between gap-3 shrink-0">
              <Button
                type="button"
                variant="outline"
                className="border-glass-border"
                onClick={() => setStep("upload")}
              >
                Back
              </Button>
              <Button
                type="button"
                onClick={() => void handleCommit()}
                disabled={
                  committing || isSandboxMode || selectedRows.length === 0 || brokerPartitions.length === 0
                }
                className="gradient-primary text-primary-foreground border-0 gap-2 glow"
              >
                {committing ? <Loader2 className="size-4 animate-spin" /> : <FileLock2 className="size-4" />}
                Record {snapshotEntries.length} snapshot{snapshotEntries.length !== 1 ? "s" : ""}
              </Button>
            </div>
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}

/** Folio · units · NAV, then cost and gain when the statement printed a cost value. */
function SchemeDetails({ scheme }: { scheme: MfScheme }) {
  const gain = scheme.costValue !== undefined ? scheme.marketValue - scheme.costValue : null;
  const gainPct = gain !== null && scheme.costValue ? (gain / scheme.costValue) * 100 : null;
  return (
    <div className="text-[11px] text-muted-foreground space-y-0.5 mt-0.5">
      <p className="truncate">
        {scheme.folio && <>Folio {scheme.folio} · </>}
        <Sensitive>{unitsFmt.format(scheme.units)}</Sensitive> units
        {scheme.nav !== undefined && <> · NAV ₹{navFmt.format(scheme.nav)}</>}
        {scheme.isin && <> · {scheme.isin}</>}
      </p>
      {gain !== null && scheme.costValue !== undefined && (
        <p>
          Cost <Sensitive>{inr(scheme.costValue)}</Sensitive> ·{" "}
          <span className={gain >= 0 ? EMERALD : ROSE}>
            Gain{" "}
            <Sensitive>
              {gain >= 0 ? "+" : "−"}
              {inr(Math.abs(gain))}
            </Sensitive>
            {gainPct !== null && (
              <>
                {" "}
                ({gainPct >= 0 ? "+" : "−"}
                {Math.abs(gainPct).toFixed(1)}%)
              </>
            )}
          </span>
        </p>
      )}
    </div>
  );
}
