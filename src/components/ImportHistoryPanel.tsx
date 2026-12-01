/**
 * ImportHub's "History & Undo" tab — every committed import, newest first,
 * with a one-click undo (two-step: preview exactly what will change, then
 * confirm). All rollback logic lives in src/lib/importers/importHistory.ts;
 * the store's undoImportBatch applies it and syncs the result.
 */

import { useState } from "react";
import { CloudOff, History, RotateCcw, TriangleAlert } from "lucide-react";
import { toast } from "sonner";
import {
  describeUndo,
  IMPORT_BATCH_KIND_LABEL,
  summarizeBatch,
  type ImportBatch,
  type ImportBatchKind,
} from "@/lib/importers/importHistory";
import { useStore } from "@/lib/store";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";

const KIND_BADGE: Record<ImportBatchKind, string> = {
  tradebook: "border-primary/30 bg-primary/10 text-primary",
  statement: "border-success/30 bg-success/10 text-success",
  ecas: "border-warning/30 bg-warning/10 text-warning",
  cams_cas: "border-warning/30 bg-warning/10 text-warning",
};

// Built-in Intl formatters, not date-fns: this panel ships in the app shell
// (ImportHub), and date-fns would add its own chunk to every page load.
const EXACT_FMT = new Intl.DateTimeFormat("en-IN", {
  day: "numeric",
  month: "short",
  year: "numeric",
  hour: "2-digit",
  minute: "2-digit",
  hour12: false,
});
const RELATIVE_FMT = new Intl.RelativeTimeFormat("en", { numeric: "auto" });
const RELATIVE_STEPS: [Intl.RelativeTimeFormatUnit, number][] = [
  ["second", 60],
  ["minute", 60],
  ["hour", 24],
  ["day", 30],
  ["month", 12],
  ["year", Infinity],
];

function relativeTime(d: Date): string {
  let value = (d.getTime() - Date.now()) / 1000;
  for (const [unit, size] of RELATIVE_STEPS) {
    if (Math.abs(value) < size) return RELATIVE_FMT.format(Math.round(value), unit);
    value /= size;
  }
  return "";
}

function when(iso: string): { relative: string; exact: string } {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return { relative: "", exact: iso };
  return { relative: relativeTime(d), exact: EXACT_FMT.format(d) };
}

export function ImportHistoryPanel() {
  const { importBatches, importHistorySync, undoImportBatch, isSandboxMode } = useStore();
  const [confirmId, setConfirmId] = useState<string | null>(null);

  const confirmUndo = (b: ImportBatch) => {
    const result = undoImportBatch(b.id);
    setConfirmId(null);
    if (!result.ok) {
      toast.error(result.reason);
      return;
    }
    const { removed, restored, missing } = result.report;
    const parts = [`${removed} removed`];
    if (restored) parts.push(`${restored} restored`);
    if (missing) parts.push(`${missing} already gone`);
    toast.success(`Undid ${IMPORT_BATCH_KIND_LABEL[b.kind]} import — ${parts.join(" · ")}`);
  };

  return (
    <div className="space-y-3">
      {importHistorySync === "local-only" && (
        <p className="flex items-start gap-2 rounded-xl border border-glass-border bg-white/[0.03] px-3 py-2 text-[11px] text-muted-foreground">
          <CloudOff className="size-3.5 shrink-0 mt-0.5" />
          Local history only — run migration 0009 in Supabase to sync across devices.
        </p>
      )}
      {isSandboxMode && (
        <p className="flex items-start gap-2 text-[11px] text-warning">
          <TriangleAlert className="size-3.5 shrink-0 mt-0.5" />
          Exit the demo sandbox to undo real imports.
        </p>
      )}

      {importBatches.length === 0 ? (
        <div className="rounded-2xl border border-dashed border-glass-border p-8 text-center space-y-2">
          <History className="size-6 mx-auto text-muted-foreground" />
          <p className="text-sm text-muted-foreground">
            No imports yet — files you import appear here, with one-click undo.
          </p>
        </div>
      ) : (
        <ul className="space-y-2">
          {importBatches.map((b) => {
            const created = when(b.createdAt);
            const undone = b.undoneAt ? when(b.undoneAt) : null;
            const confirming = confirmId === b.id;
            return (
              <li
                key={b.id}
                className={cn(
                  "rounded-2xl border border-glass-border bg-white/[0.03] px-4 py-3",
                  undone && "opacity-60",
                )}
              >
                <div className="flex items-start gap-3">
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span
                        className={cn(
                          "text-[10px] font-medium px-2 py-0.5 rounded-full border",
                          KIND_BADGE[b.kind],
                        )}
                      >
                        {IMPORT_BATCH_KIND_LABEL[b.kind]}
                      </span>
                      <span
                        className={cn(
                          "text-[10px] font-medium",
                          undone ? "text-muted-foreground" : "text-success",
                        )}
                      >
                        {undone ? `Undone ${undone.relative}` : "Active"}
                      </span>
                    </div>
                    <p className="text-sm font-medium truncate" title={b.fileName}>
                      {b.fileName}
                      {b.sheetName && (
                        <span className="text-muted-foreground font-normal"> · {b.sheetName}</span>
                      )}
                    </p>
                    <p className="text-xs text-muted-foreground">
                      {summarizeBatch(b)} → {b.sourceLabel}
                    </p>
                    <p className="text-[11px] text-muted-foreground" title={created.exact}>
                      {created.relative} · {created.exact}
                    </p>
                  </div>
                  {!undone && !confirming && (
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      className="border-glass-border gap-1.5 shrink-0"
                      disabled={isSandboxMode}
                      onClick={() => setConfirmId(b.id)}
                    >
                      <RotateCcw className="size-3.5" /> Undo Import
                    </Button>
                  )}
                </div>
                {confirming && (
                  <div className="mt-3 rounded-xl border border-warning/30 bg-warning/10 px-3 py-2.5 space-y-2.5">
                    <p className="text-xs text-foreground">{describeUndo(b)}</p>
                    <div className="flex justify-end gap-2">
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        className="border-glass-border"
                        onClick={() => setConfirmId(null)}
                      >
                        Cancel
                      </Button>
                      <Button
                        type="button"
                        size="sm"
                        className="bg-destructive text-white hover:bg-destructive/90 gap-1.5"
                        onClick={() => confirmUndo(b)}
                      >
                        <RotateCcw className="size-3.5" /> Confirm Undo
                      </Button>
                    </div>
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
