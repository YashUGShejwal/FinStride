/**
 * Universal importer — ONE "Import a file" entry point for every importer
 * (Track 6). Opened from the header, the command palette, or the `I` hotkey.
 *
 * Drop any supported file → detectImport() decides what it is by running the
 * existing parsers over it (src/lib/importers/detect.ts) → the user confirms
 * (or overrides) → the File is stashed in the in-memory hand-off slot and the
 * app navigates to the owning hub with `?action=import`. That hub's route
 * takes the file and opens its own importer with `initialFile`, so staging,
 * dedup, FIFO reconciliation and charges all stay in the existing importers —
 * this dialog only routes, it never parses rows into the store itself.
 */

import { useEffect, useRef, useState } from "react";
import { useNavigate, useRouterState } from "@tanstack/react-router";
import {
  ArrowRight,
  FileUp,
  Loader2,
  PieChart,
  TrendingUp,
  TriangleAlert,
  Wallet,
  type LucideIcon,
} from "lucide-react";
import { useStore } from "@/lib/store";
import {
  detectImport,
  IMPORT_DESTINATIONS,
  type DetectionResult,
  type ImportKind,
} from "@/lib/importers/detect";
import { stashImportFile } from "@/lib/importers/handoff";
import type { ImportHubTab } from "@/lib/shellActions";
import { ImportHistoryPanel } from "@/components/ImportHistoryPanel";
import { cn } from "@/lib/utils";
import { ImportDropZone } from "@/components/import/ImportDropZone";
import { PrivacyBadge } from "@/components/import/PrivacyBadge";
import { SandboxImportNotice } from "@/components/import/SandboxImportNotice";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";

const HUB_ACCEPT =
  ".csv,.txt,.xlsx,.pdf,text/csv,text/plain,application/pdf,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";

/** Same icons the header nav uses for each destination hub. */
const KIND_ICON: Record<ImportKind, LucideIcon> = {
  tradebook: TrendingUp,
  statement: Wallet,
  ecas: PieChart,
};

const AMBER = "text-[oklch(0.82_0.13_80)]";

/** Which kinds the user may pick for a detected file — a PDF can only be a CAS (eCAS or MF CAS); a sheet can't be one. */
function choicesFor(d: DetectionResult): ImportKind[] {
  if (d.kind === "unsupported") return [];
  if (d.kind === "ecas") return ["ecas"];
  return ["tradebook", "statement"];
}

export function ImportHub({
  open,
  onOpenChange,
  initialTab = "import",
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Which tab to show each time the hub opens ("history" from the palette's History & Undo action). */
  initialTab?: ImportHubTab;
}) {
  const { isSandboxMode, importBatches } = useStore();
  const nav = useNavigate();
  const path = useRouterState({ select: (s) => s.location.pathname });
  const [tab, setTab] = useState<ImportHubTab>(initialTab);
  useEffect(() => {
    if (open) setTab(initialTab);
  }, [open, initialTab]);
  const activeBatches = importBatches.filter((b) => !b.undoneAt).length;

  const [file, setFile] = useState<File | null>(null);
  const [detecting, setDetecting] = useState(false);
  const [detection, setDetection] = useState<DetectionResult | null>(null);
  const [choice, setChoice] = useState<ImportKind | null>(null);
  // Guards against a slow detection for an OLDER file landing after a newer pick.
  const detectRunRef = useRef(0);

  const resetAll = () => {
    detectRunRef.current++;
    setFile(null);
    setDetecting(false);
    setDetection(null);
    setChoice(null);
  };

  const close = () => {
    onOpenChange(false);
    resetAll();
  };

  const handleFile = async (f: File) => {
    const run = ++detectRunRef.current;
    setFile(f);
    setDetection(null);
    setChoice(null);
    setDetecting(true);
    const result = await detectImport(f);
    if (run !== detectRunRef.current) return;
    setDetection(result);
    setChoice(result.kind === "unknown" || result.kind === "unsupported" ? null : result.kind);
    setDetecting(false);
  };

  const handleContinue = () => {
    if (!file || !choice || isSandboxMode) return;
    stashImportFile(choice, file);
    const route = IMPORT_DESTINATIONS[choice].route;
    const replace = path.startsWith(route);
    close();
    if (choice === "tradebook") {
      void nav({ to: "/swing", search: { action: "import" }, replace });
    } else if (choice === "statement") {
      void nav({ to: "/cashflow", search: { tab: "ledger", action: "import" }, replace });
    } else {
      void nav({ to: "/analytics", search: { action: "import" }, replace });
    }
  };

  const choices = detection ? choicesFor(detection) : [];
  const detectedKind =
    detection && detection.kind !== "unknown" && detection.kind !== "unsupported"
      ? detection.kind
      : null;
  const DetectedIcon = detectedKind ? KIND_ICON[detectedKind] : null;

  return (
    <Dialog
      open={open}
      onOpenChange={(v) => {
        onOpenChange(v);
        if (!v) resetAll();
      }}
    >
      <DialogContent className="glass-strong border-glass-border sm:max-w-xl w-[calc(100vw-2rem)] max-h-[88vh] flex flex-col gap-0 p-0 overflow-hidden">
        <DialogHeader className="px-6 pt-6 pb-4 border-b border-glass-border shrink-0">
          <DialogTitle className="font-display tracking-tight flex items-center gap-2">
            <FileUp className="size-4 text-primary" /> Import a file
          </DialogTitle>
          <DialogDescription>
            {tab === "import"
              ? "Drop a broker tradebook, a bank or card statement, or a CAS PDF (CDSL/NSDL eCAS or CAMS/KFintech MF CAS) — FinStride works out what it is and opens the right importer with it."
              : "Every committed import, newest first — undo any of them in one click."}
          </DialogDescription>
          <div
            role="tablist"
            aria-label="Import hub"
            className="grid grid-cols-2 gap-1 rounded-xl border border-glass-border p-1 mt-3"
          >
            {(
              [
                { key: "import", label: "Import File" },
                { key: "history", label: "History & Undo" },
              ] as const
            ).map((t) => (
              <button
                key={t.key}
                type="button"
                role="tab"
                aria-selected={tab === t.key}
                onClick={() => setTab(t.key)}
                className={cn(
                  "flex items-center justify-center gap-2 rounded-lg px-3 py-1.5 text-sm transition-colors",
                  tab === t.key
                    ? "bg-white/[0.09] text-foreground font-medium"
                    : "text-muted-foreground hover:text-foreground",
                )}
              >
                {t.label}
                {t.key === "history" && activeBatches > 0 && (
                  <span className="min-w-[1.25rem] px-1.5 py-0.5 rounded-full bg-primary/20 text-primary text-[10px] font-semibold tnum">
                    {activeBatches}
                  </span>
                )}
              </button>
            ))}
          </div>
        </DialogHeader>

        {tab === "history" ? (
          <div className="px-6 py-5 overflow-y-auto">
            <ImportHistoryPanel />
          </div>
        ) : (
          <>
            <div className="px-6 py-6 space-y-5 overflow-y-auto">
              {isSandboxMode && <SandboxImportNotice />}

              <ImportDropZone
                accept={HUB_ACCEPT}
                onFile={(f) => void handleFile(f)}
                title="Drag & drop any statement or export"
                hint="CSV or Excel (.xlsx) tradebooks and bank statements · CDSL/NSDL eCAS & CAMS/KFintech MF CAS PDFs"
                readyFile={file}
                readyHint="Click or drop to choose a different file"
                disabled={isSandboxMode}
              />

              {detecting && (
                <p className="flex items-center gap-2 text-sm text-muted-foreground">
                  <Loader2 className="size-4 animate-spin" /> Working out what this file is…
                </p>
              )}

              {detection && !detecting && (
                <div className="rounded-2xl border border-glass-border bg-white/[0.03] p-4 space-y-3">
                  {detection.kind === "unsupported" ? (
                    <p className={`flex items-start gap-1.5 text-sm ${AMBER}`}>
                      <TriangleAlert className="size-4 shrink-0 mt-0.5" /> {detection.reason}
                    </p>
                  ) : (
                    <>
                      {detectedKind && DetectedIcon ? (
                        <div className="flex items-start gap-3">
                          <div className="size-9 rounded-xl bg-primary/15 grid place-items-center shrink-0">
                            <DetectedIcon className="size-4 text-primary" />
                          </div>
                          <div className="min-w-0">
                            <p className="text-sm font-medium">
                              {IMPORT_DESTINATIONS[detectedKind].label}
                              <span className="text-muted-foreground font-normal">
                                {" "}
                                → {IMPORT_DESTINATIONS[detectedKind].hub}
                              </span>
                            </p>
                            <p className="text-xs text-muted-foreground mt-0.5">
                              {detection.kind !== "unknown" && detection.sheet && (
                                <>Sheet “{detection.sheet}” · </>
                              )}
                              {detection.kind !== "unknown" && detection.rowCount !== null && (
                                <>
                                  {detection.rowCount} row{detection.rowCount !== 1 ? "s" : ""}{" "}
                                  found ·{" "}
                                </>
                              )}
                              {detection.reason}
                            </p>
                          </div>
                        </div>
                      ) : (
                        <p className={`flex items-start gap-1.5 text-sm ${AMBER}`}>
                          <TriangleAlert className="size-4 shrink-0 mt-0.5" /> {detection.reason}
                        </p>
                      )}

                      {choices.length > 1 && (
                        <div className="space-y-1.5">
                          <p className="text-[11px] text-muted-foreground">
                            {detectedKind ? "Not right? Import it as:" : "Import it as:"}
                          </p>
                          <div
                            className="flex flex-wrap gap-1.5"
                            role="radiogroup"
                            aria-label="Import as"
                          >
                            {choices.map((k) => {
                              const Icon = KIND_ICON[k];
                              const active = choice === k;
                              return (
                                <button
                                  key={k}
                                  type="button"
                                  role="radio"
                                  aria-checked={active}
                                  onClick={() => setChoice(k)}
                                  className={cn(
                                    "inline-flex items-center gap-1.5 text-xs px-3 py-1.5 rounded-full border transition-colors",
                                    active
                                      ? "border-primary/50 bg-primary/15 text-foreground"
                                      : "border-glass-border text-muted-foreground hover:text-foreground hover:border-primary/40",
                                  )}
                                >
                                  <Icon className="size-3.5" /> {IMPORT_DESTINATIONS[k].label}
                                </button>
                              );
                            })}
                          </div>
                        </div>
                      )}
                    </>
                  )}
                </div>
              )}

              <div>
                <PrivacyBadge>
                  Detected 100% on-device — your file never leaves this browser
                </PrivacyBadge>
              </div>
            </div>

            <div className="px-6 py-4 border-t border-glass-border flex items-center justify-between gap-3 shrink-0">
              <Button
                type="button"
                variant="outline"
                className="border-glass-border"
                onClick={close}
              >
                Cancel
              </Button>
              <Button
                type="button"
                onClick={handleContinue}
                disabled={!file || !choice || detecting || isSandboxMode}
                className="gradient-primary text-primary-foreground border-0 gap-2"
              >
                {choice ? `Continue to ${IMPORT_DESTINATIONS[choice].hub}` : "Continue"}
                <ArrowRight className="size-4" />
              </Button>
            </div>
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}
