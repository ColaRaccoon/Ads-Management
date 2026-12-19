import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";
import type { FileStorage } from "../storage/file-storage";
import { META_REPORTING_FIELDS } from "../domain/meta-reporting-measurements";
import { validateMetaMcpCapture } from "./meta-mcp-capture";
import type { MetaMcpWireSnapshot } from "./meta-mcp-wire-reader";
import { metaReconciliationFailure } from "./meta-failure-diagnostic";

export type MetaReceipt = { key: string; hash: string; rows: number; excluded: number };
type Row = Record<string, unknown>;

function inactive(row: Row) {
  const zero = (value: unknown) => typeof value === "string" && /^0+(\.0+)?$/.test(value);
  const money = (value: unknown) => {
    const amount = value as Row | null;
    return amount?.unit === "USD" && zero(amount.value);
  };
  return money(row.amount_spent) &&
    ["impressions","reach","frequency","clicks","link_click",...Object.values(META_REPORTING_FIELDS)]
      .every(field => row[field] == null || zero(row[field])) &&
    ["omni_purchase","offsite_conversion_fb_pixel_purchase"].every(field =>
      row[field] === null ? row[field+"_values"] === null : zero(row[field]) && money(row[field+"_values"]));
}

// Only a working copy is filtered. Never fabricate a parent or move performance to another set.
export function projectInactiveOrphans(raw: MetaMcpWireSnapshot) {
  const missing = new Set(raw.missingParentIds?.adset);
  const ad = raw.levels.ad.filter(row => !missing.has(String(row.adset_id)) || !inactive(row));
  if (!ad.length || ad.length === raw.levels.ad.length) return raw;
  const remaining = [...raw.levels.adset,...ad];
  return {...raw, levels:{...raw.levels, ad}, missingParentIds:{
    adset: [...missing].filter(id => ad.some(row => row.adset_id === id)),
    campaign: (raw.missingParentIds?.campaign ?? []).filter(id => remaining.some(row => row.campaign_id === id))
  }};
}

export async function archiveMetaDay(storage: FileStorage, raw: MetaMcpWireSnapshot,
  scope: { runId:string; accountId:string; day:string; currency:string|null; zone:string|null }) {
  const wire = validateMetaMcpCapture(raw);
  if (wire.profile !== "REPORTING_V4" || wire.accountId !== scope.accountId || wire.day !== scope.day ||
      wire.levels.ad_account[0].timezone_name !== scope.zone || scope.currency !== "USD" ||
      wire.moneyUnits.join() !== "USD") throw metaReconciliationFailure("CAPTURE_INVALID");
  const body = gzipSync(JSON.stringify(wire));
  const hash = createHash("sha256").update(body).digest("hex");
  const key = ["meta-review",scope.runId,wire.day,hash+".json.gz"].join("/");
  const stored = await storage.put({key,body,expectedHashSha256:hash});
  if (stored.hash !== hash || stored.size !== body.length) throw new Error("META_ARCHIVE_INTEGRITY");
  return {key,hash,rows:wire.levels.ad.length + wire.levels.adset.length,
    excluded:wire.levels.ad.length - projectInactiveOrphans(wire).levels.ad.length};
}
