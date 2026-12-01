/**
 * In-memory hand-off of a pre-filled milestone from the decision tools
 * (Affordability Simulator, Emergency Stress Test) to the Wealth Hub —
 * the same take-once slot pattern as src/lib/importers/handoff.ts.
 *
 * The tool stashes a draft, then navigates to `/wealth?action=add-milestone`;
 * the Wealth route takes it and opens the Add Milestone dialog pre-filled.
 * Nothing is persisted: a reload finds the slot empty and the dialog simply
 * opens blank.
 */

import type { MilestoneInput } from "./store";

let stashed: MilestoneInput | null = null;

export function stashMilestoneDraft(draft: MilestoneInput): void {
  stashed = draft;
}

export function takeMilestoneDraft(): MilestoneInput | null {
  const draft = stashed;
  stashed = null;
  return draft;
}
