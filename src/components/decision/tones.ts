import { CircleAlert, CircleCheck, CircleX, type LucideIcon } from "lucide-react";
import type { Verdict } from "@/lib/affordabilityEngine";

/** Verdict → the app's success / warning / destructive tokens (shared by both decision tools). */
export const VERDICT_TONE: Record<Verdict, { text: string; panel: string; icon: LucideIcon }> = {
  green: { text: "text-success", panel: "border-success/30 bg-success/10", icon: CircleCheck },
  amber: { text: "text-warning", panel: "border-warning/30 bg-warning/10", icon: CircleAlert },
  red: {
    text: "text-destructive",
    panel: "border-destructive/30 bg-destructive/10",
    icon: CircleX,
  },
};

/** "1,50,000" / "150000.5" → number; anything unparsable → 0. */
export function parseRupees(text: string): number {
  const n = Number(text.replace(/[^\d.]/g, ""));
  return Number.isFinite(n) ? n : 0;
}
