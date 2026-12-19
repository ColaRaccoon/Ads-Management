import { AsyncLocalStorage } from "node:async_hooks";

// Only enter during a second, synchronous normalization after durable archival.
// Repeated proof checks of the same discrepancy count once.
const orphan = new AsyncLocalStorage<string>();
export function withArchivedOrphan<T>(adId:string|undefined, normalize:()=>T) {
  return adId ? orphan.run(adId,normalize) : normalize();
}
export function archivedOrphan(row:Record<string,unknown>) {
  return typeof row.id === "string" && orphan.getStore() === row.id;
}
const review = new AsyncLocalStorage<Set<string>>();
export function withArchivedCounts<T>(normalize: () => T) {
  return review.run(new Set<string>(), normalize);
}

export function countsDiffer(parent: Record<string, unknown>, field: string, actual: bigint, expected: bigint) {
  if (actual === expected) return false;
  const seen = review.getStore();
  if (!seen || !["impressions","clicks"].includes(field) || expected === 0n || actual === 0n ||
      (actual - expected !== 1n && expected - actual !== 1n)) return true;
  seen.add([parent.id, field, actual, expected].join("/"));
  return seen.size > 6;
}
