import { stableMetadataJson } from "../domain/meta-current-metadata";
import { missingLinkDigest } from "./meta-count-review";
import { createHash } from "node:crypto";
import { metaSpendHierarchyEvidence } from "../domain/meta-spend-reconciliation";
import { Prisma } from "@prisma/client";
import { gzipSync, gunzipSync } from "node:zlib";
import type { FileStorage } from "../storage/file-storage";
import { META_REPORTING_FIELDS } from "../domain/meta-reporting-measurements";
import { validateMetaMcpCapture } from "./meta-mcp-capture";
import type { MetaMcpWireSnapshot } from "./meta-mcp-wire-reader";
import { metaReconciliationFailure } from "./meta-failure-diagnostic";

export type MetaReceipt = { metricDigest?:string; differences?:string[]; warnings?:string[]; key: string; hash: string; rows: number; excluded: number; orphan?: NonNullable<ReturnType<typeof exactSpendOrphans>>["evidence"] };
type Row = Record<string, unknown>;
export const META_BASIC_METRICS = ["impressions","clicks","reach","frequency"] as const;
export const META_ARCHIVED_METRICS = [...META_BASIC_METRICS,"link_click","omni_purchase","omni_purchase_values"] as const;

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
  // A zero-spend placeholder can have a real parent but no delivery metrics.
  // Keep it in the archive. Never remove the last child of a reported set.
  const placeholder = (row: Row) => raw.profile === "REPORTING_V4" &&
    ["impressions","clicks","reach","frequency"].some(field => row[field] === null) && inactive(row);
  const retained = new Set(raw.levels.ad.filter(row => !placeholder(row)).map(row => row.adset_id));
  const ad = raw.levels.ad.filter(row => missing.has(String(row.adset_id))
    ? !inactive(row) : !retained.has(row.adset_id) || !placeholder(row));
  if (!ad.length || ad.length === raw.levels.ad.length) return raw;
  const remaining = [...raw.levels.adset,...ad];
  const setIds = new Set(ad.map(row=>row.adset_id));
  return {...raw, levels:{...raw.levels, ad}, missingParentIds:{
    adset: [...missing].filter(id => setIds.has(id)),
    campaign: (raw.missingParentIds?.campaign ?? []).filter(id => remaining.some(row => row.campaign_id === id))
  }};
}

// Preserve every provider ad identity without creating an adset metric.
export function exactSpendOrphans(wire: MetaMcpWireSnapshot) {
  if (wire.profile !== "REPORTING_V4" || !wire.missingParentIds?.adset.length ||
      !wire.levels.adset.length || !wire.levels.campaign.length) return;
  const missing = new Set(wire.missingParentIds.adset);
  const campaigns = new Map(wire.levels.campaign.map(row => [row.id,row.name]));
  const parents = new Map<string,unknown>();
  const links = [];
  for (const row of wire.levels.ad) {
    const adsetId = String(row.adset_id);
    if (!missing.has(adsetId)) continue;
    if (!campaigns.has(row.campaign_id) || campaigns.get(row.campaign_id) !== row.campaign_name ||
        (parents.has(adsetId) && parents.get(adsetId) !== row.campaign_id)) return;
    parents.set(adsetId,row.campaign_id);
    links.push({adId:String(row.id), adsetId, campaignId:String(row.campaign_id)});
  }
  if (parents.size !== missing.size) return;
  const totals = metaSpendHierarchyEvidence(wire.levels,wire.day);
  if ([totals.adSpendUsd,totals.adsetSpendUsd,totals.campaignSpendUsd].some(v=>v!==totals.accountSpendUsd)) return;
  return {links, evidence:{count:links.length, digest:missingLinkDigest(links), day:wire.day, spend:totals.accountSpendUsd}};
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
  const projected = projectInactiveOrphans(wire);
  return {key,hash,metricDigest:wireMetricDigest(wire),differences:metricDifferences(wire),rows:wire.levels.ad.length + wire.levels.adset.length,
    excluded:wire.levels.ad.length - projected.levels.ad.length,
    orphan: exactSpendOrphans(projected)?.evidence};
}

export async function readMetaReview(storage: FileStorage, key: string, runId: string, day: string, accountId: string) {
  const hash = key.split("/").pop()?.split(".")[0];
  if (!hash || !/^[a-f0-9]{64}$/.test(hash) || key !== ["meta-review",runId,day,hash+".json.gz"].join("/"))
    throw metaReconciliationFailure("CAPTURE_INVALID");
  const file = await storage.getStream(key);
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const part of file.stream) {
    const chunk = Buffer.from(part);
    bytes += chunk.length;
    if (bytes > 24*1024*1024) throw metaReconciliationFailure("CAPTURE_INVALID");
    chunks.push(chunk);
  }
  const body = Buffer.concat(chunks);
  if (bytes !== file.size || createHash("sha256").update(body).digest("hex") !== hash)
    throw metaReconciliationFailure("CAPTURE_INVALID");
  const wire = validateMetaMcpCapture(JSON.parse(gunzipSync(body,{maxOutputLength:48*1024*1024}).toString()));
  if (wire.day !== day || wire.accountId !== accountId || wire.moneyUnits.join() !== "USD")
    throw metaReconciliationFailure("CAPTURE_INVALID");
  const missing = new Set(wire.missingParentIds?.adset);
  const campaigns = new Set(wire.missingParentIds?.campaign);
  const levels = (["ad_account","campaign","adset","ad"] as const).map(level => {
    const rows = wire.levels[level].map(row => ({
      id: row.id, name: row.name, set: row.adset_name ?? null, campaign:row.campaign_name ?? null,
      spend: (row.amount_spent as Row).value as string, impressions:row.impressions, clicks:row.clicks,
      purchases:row.omni_purchase, linkClicks:row.link_click,
      missing: missing.has(String(row.adset_id)) || campaigns.has(String(row.campaign_id))
    }));
    return {level, rows, spend: rows.reduce((sum,row)=>sum.plus(row.spend),new Prisma.Decimal(0)).toFixed(4)};
  });
  return {day,observedAt:wire.observedAtUtc,levels};
}

// Only run on validated, durably archived data. Nonnegative delivery counts
// must have no remainder in the same adset, even during relaxed review.
export function projectUndeliveredAds(wire: MetaMcpWireSnapshot) {
  if (wire.profile !== "REPORTING_V4") return wire;
  const fields = META_BASIC_METRICS;
  const eligible = new Set<unknown>();
  for (const parent of wire.levels.adset) {
    const children = wire.levels.ad.filter(row => row.adset_id === parent.id);
    const missing = children.filter(row => fields.every(field => row[field] === null));
    if (!missing.length || !["impressions","clicks"].every(field =>
      typeof parent[field] === "string" &&
      children.every(row => typeof row[field] === "string" || missing.includes(row)) &&
      children.reduce((sum,row)=>sum+BigInt((row[field] ?? "0") as string),0n) === BigInt(parent[field] as string))) continue;
    for (const row of missing) eligible.add(row.id);
  }
  if (!eligible.size) return wire;
  // No impressions implies no reach. Frequency is undefined and restored
  // to null on the published row after the numeric proof checks.
  const ad = wire.levels.ad.map(row => eligible.has(row.id) ?
    {...row,impressions:"0",clicks:"0",reach:"0",frequency:"0"} : row);
  return {...wire,levels:{...wire.levels,ad}};
}

// Bind the warning-only publication to the exact archived rows, independently
// of how much the four provider reports disagree with each other.
export function metricDigest(rows: unknown[][]) {
  return createHash("sha256").update(JSON.stringify(rows.map(row=>JSON.stringify(row)).sort())).digest("hex");
}
function wireMetricDigest(wire: MetaMcpWireSnapshot) {
  return metricDigest((["ad","adset"] as const).flatMap(level=>wire.levels[level].map(row=>[
    level, row.id, level==="ad"?row.adset_id:row.id, row.campaign_id,
    new Prisma.Decimal((row.amount_spent as Row).value as string).toFixed(4),
    row.impressions??"0", Number(row.clicks), Number(row.link_click), Number(row.reach),
    row.frequency===null?null:new Prisma.Decimal(row.frequency as string).toFixed(6),
    Number(row.omni_purchase), new Prisma.Decimal((row.omni_purchase_values as Row|null)?.value as string??"0").toFixed(4),
    createHash("sha256").update(stableMetadataJson(row)).digest("hex")
  ])));
}

function metricDifferences(wire:MetaMcpWireSnapshot) {
  const warnings=new Set<string>();
  if (Object.values(wire.levels).some(rows =>
    rows.some(row => META_ARCHIVED_METRICS.some(field => row[field] === null)))) {
    warnings.add("META_MISSING_METRICS");
  }
  const metrics:Record<string,string>={
    amount_spent:"META_SPEND_MISMATCH",omni_purchase_values:"META_PURCHASE_VALUE_MISMATCH",
    omni_purchase:"META_PURCHASE_MISMATCH",impressions:"META_DELIVERY_MISMATCH",
    clicks:"META_DELIVERY_MISMATCH",link_click:"META_DELIVERY_MISMATCH"
  };
  for(const [children,parents,key] of [
    [wire.levels.ad,wire.levels.adset,"adset_id"],
    [wire.levels.adset,wire.levels.campaign,"campaign_id"],
    [wire.levels.campaign,wire.levels.ad_account,""]
  ] as const) {
    const groups=new Map<unknown,Row[]>();
    for(const child of children){
      const id=key?child[key]:parents[0].id;
      if(!groups.has(id))groups.set(id,[]);
      groups.get(id)!.push(child);
    }
    for(const parent of parents){
      const group=groups.get(parent.id)??[];
      groups.delete(parent.id);
      for(const [field,code] of Object.entries(metrics)){
        const value=(row:Row)=>new Prisma.Decimal(((row[field] as Row|null)?.value??row[field]??"0") as string);
        if(!group.reduce((sum,row)=>sum.plus(value(row)),new Prisma.Decimal(0)).eq(value(parent)))warnings.add(code);
      }
    }
    if(groups.size)warnings.add("META_PARENT_MISMATCH");
  }
  return [...warnings];
}
