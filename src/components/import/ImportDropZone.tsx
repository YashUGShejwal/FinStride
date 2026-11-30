/**
 * Shared drag-and-drop / click-to-browse file target for every importer
 * (TradeImportModal, CsvImportDrawer, EcasImportDialog, ImportHub).
 *
 * Owns its own drag-hover state and hidden <input type="file">. When a file
 * is already attached — handed off from ImportHub via an importer's
 * `initialFile` prop, or picked earlier — pass it as `readyFile` and the zone
 * shows that file's name instead of the idle prompt; dropping or browsing
 * again still swaps it.
 */

import { useRef, useState } from "react";
import { UploadCloud } from "lucide-react";

export function ImportDropZone({
  accept,
  onFile,
  title,
  hint,
  readyFile = null,
  readyHint = "Ready — click or drop to choose a different file",
  disabled = false,
  size = "md",
}: {
  /** `accept` attribute for the hidden file input. */
  accept: string;
  onFile: (file: File) => void;
  /** Idle headline, e.g. "Drag & drop your tradebook (CSV or .xlsx)". */
  title: string;
  /** Idle sub-line, e.g. "or click to browse — from Zerodha, Groww, Dhan…". */
  hint: string;
  /** A file already attached — shown in place of the idle prompt. */
  readyFile?: File | null;
  readyHint?: string;
  disabled?: boolean;
  size?: "md" | "lg";
}) {
  const [dragging, setDragging] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const large = size === "lg";

  const take = (file: File | undefined | null) => {
    if (file && !disabled) onFile(file);
  };

  return (
    <>
      <button
        type="button"
        disabled={disabled}
        onClick={() => inputRef.current?.click()}
        onDragOver={(e) => {
          e.preventDefault();
          if (!disabled) setDragging(true);
        }}
        onDragLeave={() => setDragging(false)}
        onDrop={(e) => {
          e.preventDefault();
          setDragging(false);
          take(e.dataTransfer.files?.[0]);
        }}
        className={`w-full rounded-2xl border-2 border-dashed ${large ? "p-10" : "p-8"} flex flex-col items-center gap-3 transition-all disabled:opacity-50 disabled:cursor-not-allowed ${
          dragging
            ? "border-primary bg-primary/10 shadow-[0_0_40px_-8px_oklch(0.72_0.18_155)] animate-pulse"
            : readyFile
              ? "border-primary/50 bg-primary/[0.06] hover:bg-primary/[0.09]"
              : "border-glass-border hover:border-primary/40 hover:bg-white/[0.03]"
        }`}
      >
        <UploadCloud
          className={`${large ? "size-10" : "size-9"} ${dragging || readyFile ? "text-primary" : "text-muted-foreground"}`}
        />
        <div className="text-center min-w-0 max-w-full">
          <p className="text-sm font-medium break-all">
            {dragging ? "Drop it here" : readyFile ? readyFile.name : title}
          </p>
          <p className="text-xs text-muted-foreground mt-1">
            {readyFile && !dragging ? readyHint : hint}
          </p>
        </div>
      </button>
      <input
        ref={inputRef}
        type="file"
        accept={accept}
        className="hidden"
        onChange={(e) => {
          take(e.target.files?.[0]);
          e.target.value = ""; // allow re-picking the same file
        }}
      />
    </>
  );
}
