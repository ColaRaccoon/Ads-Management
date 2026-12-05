export const META_PURCHASE_WARNING = "META_PURCHASE_DIFFERENCE_WITHIN_2";
const boundaries = ["adToAdset", "adsetToCampaign", "adToCampaign", "campaignToAccount", "adsetToAccount", "adToAccount"] as const;
type Row = Record<string, unknown>;
export type MetaPurchaseReconciliation = {
  version: 1; policy: "DAILY_HIERARCHY_L1_PURCHASE_2"; day: string; limit: 2; perEntityLimit: 1;
  adCount: number; adsetCount: number; campaignCount: number; accountCount: number;
  absoluteDifferences: Record<typeof boundaries[number], number>; maxAbsoluteDifference: number;
  countsAllocated: false;
};
/** Nulls must already have independent exact zero evidence before calling this function. */
export function metaPurchaseHierarchyEvidence(levels: {ad: Row[]; adset: Row[]; campaign: Row[]; ad_account: Row[]}, day: string): MetaPurchaseReconciliation {
  const count = (row: Row) => {
    const raw = row.omni_purchase;
    if (typeof raw !== "string" || !/^(0|[1-9]\d{0,9})$/.test(raw) || Number(raw) > 2147483647) throw Error("INVALID_META_PURCHASE_COUNT");
    return Number(raw);
  };
  const sum = (rows: Row[]) => rows.reduce((n, row) => n + count(row), 0);
  if (levels.ad_account.length !== 1) throw Error("INVALID_META_PURCHASE_SCOPE");
  const l1 = (parents: Row[], children: Row[], field: string) => parents.reduce((n, parent) => n + Math.abs(count(parent) - sum(children.filter(row => row[field] === parent.id))), 0);
  const adCount=sum(levels.ad), adsetCount=sum(levels.adset), campaignCount=sum(levels.campaign), accountCount=sum(levels.ad_account);
  const absoluteDifferences = {adToAdset:l1(levels.adset,levels.ad,"adset_id"), adsetToCampaign:l1(levels.campaign,levels.adset,"campaign_id"), adToCampaign:l1(levels.campaign,levels.ad,"campaign_id"), campaignToAccount:Math.abs(campaignCount-accountCount), adsetToAccount:Math.abs(adsetCount-accountCount), adToAccount:Math.abs(adCount-accountCount)};
  return {version:1,policy:"DAILY_HIERARCHY_L1_PURCHASE_2",day,limit:2,perEntityLimit:1,adCount,adsetCount,campaignCount,accountCount,absoluteDifferences,maxAbsoluteDifference:Math.max(...Object.values(absoluteDifferences)),countsAllocated:false};
}
export function validMetaPurchaseReconciliation(value: unknown): value is MetaPurchaseReconciliation {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const v=value as MetaPurchaseReconciliation;
  if(Object.keys(v).sort().join()!=="absoluteDifferences,accountCount,adCount,adsetCount,campaignCount,countsAllocated,day,limit,maxAbsoluteDifference,perEntityLimit,policy,version" || v.version!==1 || v.policy!=="DAILY_HIERARCHY_L1_PURCHASE_2" || v.limit!==2 || v.perEntityLimit!==1 || v.countsAllocated!==false || typeof v.day!=="string" || !/^\d{4}-\d{2}-\d{2}$/.test(v.day) || !v.absoluteDifferences || Object.keys(v.absoluteDifferences).sort().join()!==[...boundaries].sort().join()) return false;
  if(![v.adCount,v.adsetCount,v.campaignCount,v.accountCount,v.maxAbsoluteDifference,...Object.values(v.absoluteDifferences)].every(n=>Number.isSafeInteger(n)&&n>=0))return false;
  const d=v.absoluteDifferences;
  return [d.adToAccount,d.adsetToAccount,d.campaignToAccount].every(n=>n<=1) && v.maxAbsoluteDifference>0 && v.maxAbsoluteDifference<=2 && Math.max(...Object.values(d))===v.maxAbsoluteDifference && d.adToAdset>=Math.abs(v.adCount-v.adsetCount) && d.adsetToCampaign>=Math.abs(v.adsetCount-v.campaignCount) && d.adToCampaign>=Math.abs(v.adCount-v.campaignCount) && d.adToAccount===Math.abs(v.adCount-v.accountCount) && d.adsetToAccount===Math.abs(v.adsetCount-v.accountCount) && d.campaignToAccount===Math.abs(v.campaignCount-v.accountCount);
}
