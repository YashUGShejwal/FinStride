/**
 * In-memory hand-off of a picked File from ImportHub to a hub route.
 *
 * ImportHub detects the file, stashes it here, then navigates to the hub
 * with `?action=import` (the same self-clearing search-param intent the
 * palette already uses for `action=add`). The route's intent effect takes
 * the file and passes it to its importer as `initialFile`. A File can't
 * travel in a URL, and nothing here is persisted — a reload simply finds
 * nothing stashed and the importer opens empty.
 *
 * One slot, take-once: taking clears it, so a later `?action=import` (e.g.
 * from the palette) can never resurrect a stale file. Taking for a different
 * kind leaves the slot untouched.
 */

import type { ImportKind } from "./detect";

let stashed: { kind: ImportKind; file: File } | null = null;

export function stashImportFile(kind: ImportKind, file: File): void {
  stashed = { kind, file };
}

export function takeImportFile(kind: ImportKind): File | null {
  if (!stashed || stashed.kind !== kind) return null;
  const { file } = stashed;
  stashed = null;
  return file;
}
