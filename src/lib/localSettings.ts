/**
 * Small per-device preferences for the analytics and cashflow panels (tax
 * assumptions, rebalance targets, ignored recurring streams, dismissed
 * anomalies) — localStorage only, no DB migration. Every key here is listed
 * in the store's ALL_LOCAL_KEYS, so a tenant switch or "Delete All Data"
 * wipes them along with the rest of the local cache.
 */

import { useCallback, useEffect, useState } from "react";

export const TAX_ASSUMPTIONS_KEY = "finstride.taxAssumptions";
export const REBALANCE_SETTINGS_KEY = "finstride.rebalanceSettings";
/** Recurring-stream keys the user chose to ignore (Cashflow → Autopilot & Radar). */
export const DISMISSED_RECURRING_KEY = "finstride.autopilot.dismissedStreams";
/** Anomaly ids the user dismissed (Cashflow → Autopilot & Radar). */
export const DISMISSED_ANOMALIES_KEY = "finstride.autopilot.dismissedAnomalies";

export const LOCAL_SETTING_KEYS = [
  TAX_ASSUMPTIONS_KEY,
  REBALANCE_SETTINGS_KEY,
  DISMISSED_RECURRING_KEY,
  DISMISSED_ANOMALIES_KEY,
] as const;

/** Most ids a dismissal list keeps (oldest dropped first). */
const MAX_DISMISSED_IDS = 500;

/** A persisted list of dismissed ids: strings only, de-duplicated, capped. */
export function normalizeIdList(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const ids = [...new Set(raw.filter((v): v is string => typeof v === "string" && v !== ""))];
  return ids.slice(-MAX_DISMISSED_IDS);
}

export function readLocalSetting<T>(key: string, normalize: (raw: unknown) => T): T {
  try {
    const raw = localStorage.getItem(key);
    return normalize(raw ? JSON.parse(raw) : undefined);
  } catch {
    return normalize(undefined);
  }
}

export function writeLocalSetting(key: string, value: unknown): void {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // Storage blocked or full — the in-memory value still works this session.
  }
}

/**
 * A persisted setting. Starts from `normalize(undefined)` (the default) so
 * server and first client render match, then loads the saved value after
 * mount.
 */
export function useLocalSetting<T>(
  key: string,
  normalize: (raw: unknown) => T,
): [T, (next: T) => void] {
  const [value, setValue] = useState<T>(() => normalize(undefined));
  useEffect(() => {
    setValue(readLocalSetting(key, normalize));
    // normalize is a module-level function at every call site.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);
  const update = useCallback(
    (next: T) => {
      setValue(next);
      writeLocalSetting(key, next);
    },
    [key],
  );
  return [value, update];
}
