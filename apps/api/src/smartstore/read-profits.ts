import { NotFoundException } from "@nestjs/common";
import type { PoolClient } from "pg";
import { getCostSettingForDate, repairMojibakeText, roundHalfUp } from "./domain/helpers";
import type { DailySalesUnitProfit as Unit, DashboardSummary as Summary } from "./domain/shared";

// Only saved native profit-v2 results are eligible. These amounts already contain
// Naver fees, VAT and ad costs. Never apply another platform's cost calculation.
const common = [
  "totalRevenue",
  "totalProductRevenue",
  "totalDeliveryFeeAmount",
  "totalAdCost",
  "roughProfit",
] as const;
const unitFields = [
  ...common,
  "totalQuantity",
  "totalUnitCost",
  "totalFeeCost",
  "totalOtherCost",
  "vatAmount",
  "vatAdjustedRevenue",
] as const;
const summaryFields = [
  ...common,
  "salesUnitCount",
  "incompleteCostSalesUnitCount",
  "unmappedOrderItemCount",
  "conflictOrderItemCount",
  "unmappedCampaignCount",
  "conflictCampaignCount",
  "intentionalUnmappedCampaignCount",
  "excludedOrderRevenue",
  "excludedUnmappedOrderRevenue",
  "excludedConflictOrderRevenue",
  "excludedNonSaleOrderRevenue",
  "excludedAdCost",
  "excludedUnmappedAdCost",
  "excludedConflictAdCost",
  "excludedIntentionalUnmappedAdCost",
  "totalVatAmount",
  "totalVatAdjustedRevenue",
  "uniquePackageCount",
  "deliveryUnitCost",
  "estimatedDeliveryBaseCost",
  "customerPaidDeliveryFee",
  "deliveryMargin",
] as const;
const identity = ["date", "profitStatus", "estimatedNetProfit"];
const selectedUnit = [
  ...identity,
  ...unitFields,
  "displayName",
  "canonicalSalesUnitId",
  "isStoreLevel",
  "isGroup",
  "parentSalesUnitId",
];
type Profit = Unit | Summary;
type Day = { summary: Summary; calculatedAt: string; valid: boolean; fake: number };
type Stored = { item: Unit; children: Unit[]; calculatedAt: string; valid: boolean };

// Keys/aliases below are all module constants. Do not forward whole JSON payloads or nested child objects.
const projection = (field: "s.payload" | "u.payload" | "child" | "m.payload" | "e.payload", keys: string[]) =>
  `jsonb_build_object(${keys.map((key) => `'${key}',${field}->'${key}'`).join(",")})`;

function validProfit<T extends Profit>(value: T, keys: readonly (keyof T)[]) {
  return (
    keys.every((key) => Number.isFinite(value[key])) &&
    (value.profitStatus === "COMPLETE"
      ? Number.isFinite(value.estimatedNetProfit)
      : value.profitStatus === "INCOMPLETE_COST" && value.estimatedNetProfit === null)
  );
}

function consistent(day: Day, rows: Stored[]) {
  const s = day.summary;
  if (
    !day.valid ||
    !Number.isFinite(Date.parse(day.calculatedAt)) ||
    !Number.isFinite(day.fake) ||
    !validProfit(s, summaryFields) ||
    s.salesUnitCount !== rows.length ||
    s.incompleteCostSalesUnitCount !== rows.filter((r) => r.item.estimatedNetProfit === null).length
  )
    return false;
  const seen = new Set<string>();
  for (const row of rows) {
    if (!row.valid || row.calculatedAt !== day.calculatedAt || row.item.parentSalesUnitId) return false;
    for (const unit of [row.item, ...row.children]) {
      if (
        unit.date !== s.date ||
        !unit.canonicalSalesUnitId ||
        seen.has(unit.canonicalSalesUnitId) ||
        !validProfit(unit, unitFields)
      )
        return false;
      seen.add(unit.canonicalSalesUnitId);
    }
  }
  const sum = (key: "totalProductRevenue" | "totalAdCost" | "vatAmount" | "estimatedNetProfit") =>
    rows.reduce((total, r) => total + (r.item[key] ?? 0), 0);
  return (
    sum("totalProductRevenue") === s.totalProductRevenue &&
    sum("totalAdCost") === s.totalAdCost &&
    sum("vatAmount") === s.totalVatAmount &&
    s.deliveryMargin === s.customerPaidDeliveryFee - s.estimatedDeliveryBaseCost &&
    (s.incompleteCostSalesUnitCount > 0
      ? s.estimatedNetProfit === null
      : s.estimatedNetProfit !== null &&
        Math.abs(sum("estimatedNetProfit") + s.deliveryMargin - s.estimatedNetProfit) < 0.00001)
  );
}

// The caller validates the business dates and opens one repeatable-read, read-only transaction.
export async function getProfits(client: PoolClient, storeId: string, dateFrom: string, dateTo: string) {
  const args = [storeId, dateFrom, dateTo];
  const days = await client.query<Day>(
    `
    SELECT ${projection("s.payload", [...identity, ...summaryFields])} AS summary,
      s.payload->>'calculatedAt' AS "calculatedAt",
      s.payload->>'calculationVersion'='profit-v2' AND
        (s.payload->>'deliveryUnitCost')::numeric=coalesce((st.payload->>'deliveryUnitCost')::numeric,3500)
        AND count(*) OVER (PARTITION BY s.payload->>'date')=1 AS valid,
      CASE WHEN f.id IS NULL THEN 0 ELSE (f.payload->>'amount')::float8 END AS fake
    FROM public.daily_store_summaries s
    JOIN public.stores st ON st.id=$1 AND st.payload->>'platformType'='NAVER_SMARTSTORE'
    LEFT JOIN public.daily_fake_purchases f ON f.payload->>'storeId'=$1 AND f.payload->>'date'=s.payload->>'date'
    WHERE s.payload->>'storeId'=$1 AND s.payload->>'date' BETWEEN $2 AND $3`,
    args,
  );
  const saved = await client.query<Stored>(
    `
    SELECT ${projection("u.payload", selectedUnit)} AS item,
      u.payload->>'calculatedAt' AS "calculatedAt",
      u.payload->>'calculationVersion'='profit-v2' AND unit.id IS NOT NULL AND coalesce(children.ok,true) AS valid,
      coalesce(children.items,'[]'::jsonb) AS children
    FROM public.daily_sales_unit_profits u
    LEFT JOIN public.canonical_sales_units unit ON unit.id=u.payload->>'canonicalSalesUnitId' AND unit.payload->>'storeId'=$1
    LEFT JOIN LATERAL (
      SELECT jsonb_agg(${projection("child", selectedUnit)} ORDER BY ord) AS items,
        bool_and(c.id IS NOT NULL AND coalesce(child->>'storeId',$1)=$1
          AND (c.payload->>'parentSalesUnitId'=unit.id) IS TRUE) AS ok
      FROM jsonb_array_elements(coalesce(nullif(u.payload->'childRows','null'::jsonb),'[]'::jsonb))
        WITH ORDINALITY AS sub(child,ord)
      LEFT JOIN public.canonical_sales_units c ON c.id=child->>'canonicalSalesUnitId' AND c.payload->>'storeId'=$1
    ) children ON true
    WHERE u.payload->>'storeId'=$1 AND u.payload->>'date' BETWEEN $2 AND $3`,
    args,
  );

  const byDay = new Map(days.rows.map((day) => [day.summary.date, day]));
  const grouped = new Map<string, Stored[]>();
  for (const row of saved.rows) {
    const group = grouped.get(row.item.date) ?? [];
    group.push(row);
    grouped.set(row.item.date, group);
  }
  const items: Unit[] = [],
    summaries: (Summary & { fakePurchaseAmount: number })[] = [],
    missingDates: string[] = [];
  let latestAt: string | null = null;
  const unmapped = { orderCount: 0, orderAmount: 0, adCount: 0, adAmount: 0 };
  for (let ms = Date.parse(dateFrom); ms <= Date.parse(dateTo); ms += 86400000) {
    const date = new Date(ms).toISOString().slice(0, 10);
    const day = byDay.get(date),
      rows = grouped.get(date) ?? [];
    if (!day || !consistent(day, rows)) {
      missingDates.push(date);
      continue;
    }
    const s = day.summary;
    summaries.push({ ...s, fakePurchaseAmount: day.fake });
    for (const row of rows) items.push({ ...row.item, childRows: row.children });
    if (!latestAt || Date.parse(day.calculatedAt) > Date.parse(latestAt)) latestAt = day.calculatedAt;
    unmapped.orderCount += s.unmappedOrderItemCount + s.conflictOrderItemCount;
    unmapped.orderAmount += s.excludedUnmappedOrderRevenue + s.excludedConflictOrderRevenue;
    unmapped.adCount += s.unmappedCampaignCount + s.conflictCampaignCount;
    unmapped.adAmount += s.excludedUnmappedAdCost + s.excludedConflictAdCost;
  }
  items.sort((a, b) => a.date.localeCompare(b.date) || a.displayName.localeCompare(b.displayName, "ko"));
  return { items, summaries, missingDates, unmapped, latestAt };
}

// Match PC cost precedence. An expired setting or an omitted entry in the latest
// full snapshot must not silently bring back an older fee rate.
async function feeRate(client: PoolClient, args: string[]) {
  type CostArgs = Parameters<typeof getCostSettingForDate>;
  const costs = ["unitCost", "otherCost", "feeRate"];
  const snapshots = await client.query<CostArgs[0][number]>(
    `
    SELECT ${projection("s.payload", ["id", "storeId", "effectiveFrom", "updatedAt"])} AS snapshot,
      CASE WHEN e.id IS NOT NULL THEN ${projection("e.payload", costs)} END AS entry
    FROM public.sales_unit_cost_snapshots s LEFT JOIN public.sales_unit_cost_snapshot_entries e
      ON e.payload->>'snapshotId'=s.id AND e.payload->>'storeId'=$1 AND e.payload->>'canonicalSalesUnitId'=$2
    WHERE s.payload->>'storeId'=$1 AND s.payload->>'effectiveFrom'<=$3
    ORDER BY s.payload->>'effectiveFrom' DESC LIMIT 1`,
    args,
  );
  const manual = await client.query<{ cost: NonNullable<CostArgs[2]>[number] }>(
    `
    SELECT ${projection("m.payload", [...costs, "id", "isActive", "effectiveFrom", "effectiveTo", "costValuesUpdatedAt", "updatedAt"])} AS cost
    FROM public.sales_unit_cost_settings m WHERE m.payload->>'storeId'=$1
      AND m.payload->>'canonicalSalesUnitId'=$2 AND m.payload->>'isActive'='true' AND m.payload->>'effectiveFrom'<=$3
    ORDER BY m.payload->>'effectiveFrom' DESC,m.payload->>'updatedAt' DESC LIMIT 1`,
    args,
  );
  return (
    getCostSettingForDate(
      snapshots.rows,
      args[2],
      manual.rows.map((row) => row.cost),
    )?.feeRate ?? null
  );
}

const commissionKeys = [
  "paymentCommission",
  "knowledgeShoppingSellingInterlockCommission",
  "saleCommission",
  "channelCommission",
] as const;
type Order = {
  id: string;
  paymentDate: string;
  rawProductName: string;
  rawOptionInfo: string | null;
  quantity: number;
  productPaymentAmount: number;
  saleStatus: "SALE";
  canonicalSalesUnitId: string;
};
export async function getProfitDetail(client: PoolClient, storeId: string, unitId: string, date: string) {
  const args = [storeId, unitId, date];
  const unit = await client.query(
    `SELECT 1 FROM public.canonical_sales_units u
    JOIN public.stores st ON st.id=$1 AND st.payload->>'platformType'='NAVER_SMARTSTORE'
    WHERE u.id=$2 AND u.payload->>'storeId'=$1`,
    args.slice(0, 2),
  );
  if (!unit.rowCount) throw new NotFoundException("판매단위를 찾을 수 없습니다.");
  const { rows } = await client.query<Order & Record<(typeof commissionKeys)[number], number | null>>(
    `
    SELECT o.id,o.payload->>'paymentDate' AS "paymentDate",o.payload->>'saleStatus' AS "saleStatus",
      o.payload->>'canonicalSalesUnitId' AS "canonicalSalesUnitId",
      coalesce(nullif(s.payload->>'rawProductNameSnapshot',''),o.payload->>'rawProductName','') AS "rawProductName",
      coalesce(nullif(s.payload->>'rawOptionInfoSnapshot',''),o.payload->>'rawOptionInfo') AS "rawOptionInfo",
      (o.payload->>'quantity')::float8 AS quantity,(o.payload->>'productPaymentAmount')::float8 AS "productPaymentAmount",
      ${commissionKeys.map((k) => `(o.payload->>'${k}')::float8 AS "${k}"`).join(",")}
    FROM public.order_items o LEFT JOIN public.order_source_signatures s
      ON s.id=o.payload->>'orderSourceSignatureId' AND s.payload->>'storeId'=$1
    WHERE o.payload->>'storeId'=$1 AND o.payload->>'canonicalSalesUnitId'=$2
      AND o.payload->>'paymentDate'=$3 AND o.payload->>'saleStatus'='SALE'
    ORDER BY o.id`,
    args,
  );
  const ads = await client.query<{ id: string; campaignName: string; totalCost: number }>(
    `
    SELECT a.id,a.payload->>'campaignName' AS "campaignName",(a.payload->>'totalCost')::float8 AS "totalCost"
    FROM public.ad_campaign_daily_costs a JOIN public.ad_excel_uploads u ON u.id=a.payload->>'sourceUploadId'
      AND u.payload->>'storeId'=$1 AND u.payload->>'reportDate'=$3 AND u.payload->>'sourceType'='NAVER_DA_XLSX'
      AND u.payload->>'isActive'='true' AND u.payload->>'state'='CONFIRMED' AND u.payload->>'weekdayValidationStatus'='PASSED'
    WHERE a.payload->>'storeId'=$1 AND a.payload->>'canonicalSalesUnitId'=$2 AND a.payload->>'reportDate'=$3
    ORDER BY a.id`,
    args,
  );
  const fees = {
    paymentCommission: 0,
    knowledgeShoppingSellingInterlockCommission: 0,
    saleCommission: 0,
    channelCommission: 0,
    fallbackAmount: 0,
  };
  const absent = (row: (typeof rows)[number]) => commissionKeys.every((key) => row[key] === null);
  const rate = rows.some(absent) ? await feeRate(client, args) : null;
  const orders = rows.map((row) => {
    for (const key of commissionKeys) fees[key] += row[key] ?? 0;
    if (absent(row) && rate !== null) fees.fallbackAmount += roundHalfUp(row.productPaymentAmount * rate);
    const {
      id,
      paymentDate,
      rawProductName,
      rawOptionInfo,
      quantity,
      productPaymentAmount,
      saleStatus,
      canonicalSalesUnitId,
    } = row;
    return {
      id,
      paymentDate,
      rawProductName,
      rawOptionInfo,
      quantity,
      productPaymentAmount,
      saleStatus,
      canonicalSalesUnitId,
    };
  });
  return {
    orders,
    ads: ads.rows.map((ad) => ({ ...ad, campaignName: repairMojibakeText(ad.campaignName) })),
    fees,
  };
}
