import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  getPendingWriteCount,
  hasFailedWrite,
  hasUnsyncedWrites,
  PENDING_WRITES_KEY,
  recoverInterruptedWrites,
  trackedWrite,
} from "./pendingWrites";

/** Minimal in-memory Storage — Vitest runs in node, which has no localStorage. */
function memoryStorage(): Storage {
  const data = new Map<string, string>();
  return {
    get length() {
      return data.size;
    },
    clear: () => data.clear(),
    getItem: (k) => data.get(k) ?? null,
    key: (i) => [...data.keys()][i] ?? null,
    removeItem: (k) => void data.delete(k),
    setItem: (k, v) => void data.set(k, String(v)),
  };
}

/** A write promise the test settles by hand. */
function deferred() {
  let resolve!: (ok: boolean) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<boolean>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

beforeEach(() => {
  vi.stubGlobal("localStorage", memoryStorage());
});
afterEach(() => {
  vi.unstubAllGlobals();
});

describe("trackedWrite", () => {
  it("counts a write while it's in flight and clears it on success", async () => {
    const w = deferred();
    const tracked = trackedWrite(w.promise);
    expect(getPendingWriteCount()).toBe(1);
    w.resolve(true);
    await tracked;
    expect(getPendingWriteCount()).toBe(0);
    expect(hasUnsyncedWrites()).toBe(false);
  });

  it("decrements the counter when the write promise REJECTS (regression: stuck counter)", async () => {
    const w = deferred();
    const tracked = trackedWrite(w.promise);
    w.reject(new Error("network down"));
    await expect(tracked).resolves.toBeUndefined(); // never rejects itself
    expect(getPendingWriteCount()).toBe(0);
    // …but the failure still keeps local data authoritative.
    expect(hasFailedWrite()).toBe(true);
    expect(hasUnsyncedWrites()).toBe(true);
  });

  it("decrements on a `false` (logged failure) result too, and a later success clears the flag", async () => {
    await trackedWrite(Promise.resolve(false));
    expect(getPendingWriteCount()).toBe(0);
    expect(hasUnsyncedWrites()).toBe(true);
    await trackedWrite(Promise.resolve(true));
    expect(hasUnsyncedWrites()).toBe(false);
  });

  it("tracks overlapping writes independently", async () => {
    const a = deferred();
    const b = deferred();
    const ta = trackedWrite(a.promise);
    const tb = trackedWrite(b.promise);
    expect(getPendingWriteCount()).toBe(2);
    a.reject(new Error("boom"));
    await ta;
    expect(getPendingWriteCount()).toBe(1);
    b.resolve(true);
    await tb;
    expect(getPendingWriteCount()).toBe(0);
  });

  it("still settles when storage is unavailable", async () => {
    vi.stubGlobal("localStorage", undefined);
    await expect(trackedWrite(Promise.reject(new Error("x")))).resolves.toBeUndefined();
    expect(getPendingWriteCount()).toBe(0);
  });
});

describe("recoverInterruptedWrites", () => {
  it("turns a count left by a closed page into the unsynced flag, so a success can clear it", async () => {
    localStorage.setItem(PENDING_WRITES_KEY, "3");
    recoverInterruptedWrites();
    expect(getPendingWriteCount()).toBe(0);
    expect(hasUnsyncedWrites()).toBe(true);
    await trackedWrite(Promise.resolve(true));
    expect(hasUnsyncedWrites()).toBe(false);
  });

  it("does nothing when no writes were left in flight", () => {
    recoverInterruptedWrites();
    expect(hasUnsyncedWrites()).toBe(false);
  });
});
