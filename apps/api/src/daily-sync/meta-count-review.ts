import { AsyncLocalStorage } from "node:async_hooks";

import { createHash } from "node:crypto";

type AdLink = { adId:string; adsetId:string; campaignId:string };
function linkKey(row: AdLink) {
  return JSON.stringify([row.adId, row.adsetId, row.campaignId]);
}

// Keep audit receipts bounded and independent of provider row order.
export function missingLinkDigest(rows: AdLink[]) {
  return createHash("sha256").update(JSON.stringify(rows.map(linkKey).sort())).digest("hex");
}

const orphanLinks = new AsyncLocalStorage<ReadonlySet<string>>();
export function withArchivedOrphans<T>(links: AdLink[] | undefined, normalize:()=>T) {
  return orphanLinks.run(new Set(links?.map(linkKey)), normalize);
}
export function archivedOrphan(row:Record<string,unknown>) {
  return orphanLinks.getStore()?.has(linkKey({
    adId:String(row.id), adsetId:String(row.adset_id), campaignId:String(row.campaign_id)
  })) ?? false;
}

// Repeated proof checks of the same discrepancy count once.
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
