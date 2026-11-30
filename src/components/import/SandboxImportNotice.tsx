/**
 * Shown by every importer while the demo sandbox is active.
 *
 * Imports are blocked there on purpose: sandbox writes land in throwaway
 * demo state (trades/transactions/snapshots are discarded on exit), while
 * some settings changes — e.g. broker partitions — are NOT sandboxed and
 * would leak into the user's real data. See store.tsx loadDemoData /
 * exitSandboxMode.
 */

import { TriangleAlert } from "lucide-react";

export function SandboxImportNotice() {
  return (
    <p className="flex items-start gap-1.5 text-xs text-[oklch(0.82_0.13_80)]">
      <TriangleAlert className="size-3.5 shrink-0 mt-0.5" />
      You're exploring the demo sandbox — exit the demo (banner at the top) to import your real
      data.
    </p>
  );
}
