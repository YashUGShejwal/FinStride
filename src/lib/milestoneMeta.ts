/**
 * Milestone categories and their affordability bands — pure data, no React,
 * so the decision engines (affordabilityEngine, stressTestEngine) and their
 * Vitest suites can import them without loading the store. store.tsx
 * re-exports everything here, so existing `@/lib/store` imports keep working.
 */

/**
 * WHAT KIND of goal a milestone represents — independent of who created it
 * (see Milestone.isCustom). `net_worth` is a direct target the user types in;
 * the other three are "affordability" categories where the user enters an
 * item's cost and a % of net worth it's allowed to consume, and targetAmount
 * is DERIVED — see calculateRequiredNetWorth in projectionEngine.ts.
 */
export type MilestoneTargetType = "net_worth" | "need" | "major_want" | "minor_want";

/**
 * Per-category defaults for the MilestoneModal's pill selector + safety
 * slider. `defaultAllocationPercent` is always the HIGH end of the range
 * (the least-conservative, lowest-multiplier position) — sliding toward
 * `minAllocationPercent` asks for a bigger safety buffer.
 */
export const MILESTONE_TARGET_TYPE_META: Record<
  MilestoneTargetType,
  {
    label: string;
    icon: string;
    minAllocationPercent: number;
    maxAllocationPercent: number;
    defaultAllocationPercent: number;
  }
> = {
  net_worth: {
    label: "Net Worth Goal",
    icon: "👑",
    minAllocationPercent: 100,
    maxAllocationPercent: 100,
    defaultAllocationPercent: 100,
  },
  need: {
    label: "Need / Asset",
    icon: "🏠",
    minAllocationPercent: 20,
    maxAllocationPercent: 50,
    defaultAllocationPercent: 50,
  },
  major_want: {
    label: "Major Want",
    icon: "🎮",
    minAllocationPercent: 10,
    maxAllocationPercent: 20,
    defaultAllocationPercent: 20,
  },
  minor_want: {
    label: "Minor Want",
    icon: "☕",
    minAllocationPercent: 3,
    maxAllocationPercent: 10,
    defaultAllocationPercent: 10,
  },
};

export const MILESTONE_TARGET_TYPE_ORDER: readonly MilestoneTargetType[] = [
  "net_worth",
  "need",
  "major_want",
  "minor_want",
];
