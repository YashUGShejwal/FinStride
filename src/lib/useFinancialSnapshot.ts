import { useMemo } from "react";
import { deriveFinancialSnapshot, type FinancialSnapshot } from "./financialSnapshot";
import { getSnapshotTargets, useStore } from "./store";

/** The live FinancialSnapshot (see financialSnapshot.ts) from the store — demo sandbox data included. */
export function useFinancialSnapshot(): FinancialSnapshot {
  const {
    blueprintSettings,
    customObligations,
    brokerPartitions,
    accountModes,
    latestSnapshotValues,
    currentNetWorth,
    projectionSettings,
  } = useStore();
  return useMemo(
    () =>
      deriveFinancialSnapshot({
        blueprint: blueprintSettings,
        customObligations,
        snapshotTargets: getSnapshotTargets(brokerPartitions, accountModes),
        latestSnapshotValues,
        currentNetWorth,
        projection: projectionSettings,
      }),
    [
      blueprintSettings,
      customObligations,
      brokerPartitions,
      accountModes,
      latestSnapshotValues,
      currentNetWorth,
      projectionSettings,
    ],
  );
}
