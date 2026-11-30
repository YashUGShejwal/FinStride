/**
 * Remote-write bookkeeping for the store's "cloud wins" guard.
 *
 * Two separate facts, both persisted in localStorage so they survive a reload
 * or an offline period:
 *
 *   - IN FLIGHT (`finstride.pendingWrites`): writes fired but not yet settled.
 *     trackedWrite() increments it and ALWAYS decrements it in a `finally` —
 *     on success, on a `false` result, and when the write promise rejects.
 *     Before v3.5.1 a failed write never decremented, so a single failure
 *     left the count stuck above zero for good and "cloud wins" never ran
 *     again on that device (and a rejected promise also surfaced as an
 *     unhandled rejection).
 *   - UNSYNCED (`finstride.unsyncedWrite`): a write failed or threw. Set on
 *     failure, cleared by the next write that succeeds — "until the user is
 *     back online and something succeeds", which is what the count alone was
 *     documented to do but never could.
 *
 * The store keeps local state authoritative while either is set
 * (hasUnsyncedWrites), so a load can't silently replace local rows the cloud
 * never received. This is a safety net, not a retry queue: it doesn't know
 * WHICH write failed or replay it.
 */

export const PENDING_WRITES_KEY = "finstride.pendingWrites";
export const UNSYNCED_WRITE_KEY = "finstride.unsyncedWrite";

function storage(): Storage | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null; // access can throw (privacy mode, blocked storage)
  }
}

export function getPendingWriteCount(): number {
  try {
    return Number(storage()?.getItem(PENDING_WRITES_KEY)) || 0;
  } catch {
    return 0;
  }
}

function adjustPendingWriteCount(delta: number): void {
  const s = storage();
  if (!s) return;
  try {
    const next = Math.max(0, getPendingWriteCount() + delta);
    if (next === 0) s.removeItem(PENDING_WRITES_KEY);
    else s.setItem(PENDING_WRITES_KEY, String(next));
  } catch {
    // Ignore — worst case the safety net can't engage this session.
  }
}

export function hasFailedWrite(): boolean {
  try {
    const s = storage();
    return s !== null && s.getItem(UNSYNCED_WRITE_KEY) !== null;
  } catch {
    return false;
  }
}

function setFailedWrite(failed: boolean): void {
  const s = storage();
  if (!s) return;
  try {
    if (failed) s.setItem(UNSYNCED_WRITE_KEY, new Date().toISOString());
    else s.removeItem(UNSYNCED_WRITE_KEY);
  } catch {
    // Ignore — see adjustPendingWriteCount.
  }
}

/** True while a write is in flight or the last failure hasn't been followed by a success. */
export function hasUnsyncedWrites(): boolean {
  return getPendingWriteCount() > 0 || hasFailedWrite();
}

/**
 * A page that closed mid-write leaves its in-flight count behind with nothing
 * left to decrement it. Called once per load: any leftover count becomes the
 * "unsynced" flag (the write may never have landed) and the count resets, so
 * the next successful write can clear it instead of it sticking forever.
 */
export function recoverInterruptedWrites(): void {
  if (getPendingWriteCount() === 0) return;
  setFailedWrite(true);
  try {
    storage()?.removeItem(PENDING_WRITES_KEY);
  } catch {
    // Ignore — see adjustPendingWriteCount.
  }
}

/**
 * Track a remote write (repository functions resolve `true` on success,
 * `false` on a logged failure). Never rejects, so callers can fire and forget.
 */
export async function trackedWrite(write: Promise<boolean>): Promise<void> {
  adjustPendingWriteCount(1);
  try {
    setFailedWrite(!(await write));
  } catch {
    setFailedWrite(true);
  } finally {
    adjustPendingWriteCount(-1);
  }
}
