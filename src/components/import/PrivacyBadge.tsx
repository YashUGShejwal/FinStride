/**
 * The green "parsed on-device" pill every importer shows. Keep the wording
 * scoped to what's true for that importer: PARSING is fully local, but rows
 * the user commits still sync like any manual entry.
 */

import type { ReactNode } from "react";

export function PrivacyBadge({
  children,
  size = "md",
}: {
  children: ReactNode;
  size?: "sm" | "md";
}) {
  return (
    <span
      className={`inline-flex items-center ${size === "sm" ? "gap-1 px-2 py-0.5" : "gap-1.5 px-2.5 py-1"} text-[10px] uppercase tracking-wider rounded-full border border-[oklch(0.72_0.18_155_/_0.35)] text-[oklch(0.78_0.16_155)]`}
    >
      🛡️ {children}
    </span>
  );
}
