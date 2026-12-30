import { Prisma } from "@prisma/client";
import type { SalesMetricsService } from "./sales-metrics.service";

type Report = Awaited<ReturnType<SalesMetricsService["productPerformance"]>>;
type SourceRow = Report["rows"][number];
type CouponStatus = SourceRow["couponStatus"];
const Decimal = Prisma.Decimal.clone({ precision: 60 });

// The same allowlists govern what is saved, combined and returned from JSON.
// Never copy an entire source entity, order, payment detail or diagnostic.
type Fields = Record<string, "count" | "amount" | "nullable">;
type Values<F extends Fields> = { -readonly [K in keyof F]: F[K] extends "nullable" ? number | null : number };

const couponFields = {
  couponExactOrderCount: "count", couponEstimatedOrderCount: "count",
  couponUnmatchedOrderCount: "count", couponUnknownOrderCount: "count",
  couponIgnoredResidualKrw: "amount", couponDeductionKrw: "nullable"
} as const;
const summaryFields = {
  ...couponFields, salesLineCount: "count", salesUnmatchedCount: "count",
  adUnmatchedMetricCount: "count", adUnmatchedSpendUsd: "amount", adUnmatchedSpendKrw: "nullable",
  couponDetectedOrderCount: "count", couponAppliedOrderCount: "count", couponMissingTotalOrderCount: "count"
} as const;
const totalFields = {
  quantity: "amount", revenueKrw: "amount", couponDeductionKrw: "nullable",
  adSpendKrw: "nullable", totalCostKrw: "nullable", marginBeforeCouponKrw: "nullable", marginKrw: "nullable"
} as const;
const rowFields = {
  ...totalFields, ...couponFields, adSpendUsd: "amount", grossCostKrw: "nullable", couponOrderCount: "count"
} as const;
const ratios = { roas: "nullable", cpaKrw: "nullable" } as const;
const displayedRow = { ...rowFields, ...ratios };
const displayedTotals = { ...totalFields, ...ratios };
const couponStatuses = new Set<CouponStatus>(["NO_COUPON", "EXACT", "ESTIMATED", "UNMATCHED", "UNKNOWN", "MIXED"]);

function project<F extends Fields>(fields: F, source: Values<F>): Values<F> {
  return Object.fromEntries(Object.keys(fields).map(key => [key, source[key]])) as Values<F>;
}

function sum<F extends Fields>(fields: F, rows: Values<F>[]): Values<F> {
  return Object.fromEntries(Object.keys(fields).map(key => {
    let amount = new Decimal(0);
    for (const row of rows) {
      const value = row[key];
      if (value === null) return [key, null];
      if (value !== 0) amount = amount.plus(value);
    }
    return [key, amount.toNumber()];
  })) as Values<F>;
}

function withRatios<T extends Values<typeof totalFields>>(totals: T) {
  const { revenueKrw, adSpendKrw, quantity } = totals;
  return {
    ...totals,
    roas: adSpendKrw === null || adSpendKrw === 0 ? null : new Decimal(revenueKrw).div(adSpendKrw).toNumber(),
    cpaKrw: adSpendKrw === null || quantity === 0 ? null : new Decimal(adSpendKrw).div(quantity).toNumber()
  };
}

function couponStatus(row: Values<typeof couponFields>): CouponStatus {
  const statuses: CouponStatus[] = [];
  if (row.couponExactOrderCount > 0) statuses.push("EXACT");
  if (row.couponEstimatedOrderCount > 0) statuses.push("ESTIMATED");
  if (row.couponUnmatchedOrderCount > 0) statuses.push("UNMATCHED");
  if (row.couponUnknownOrderCount > 0) statuses.push("UNKNOWN");
  return statuses.length > 1 ? "MIXED" : statuses[0] ?? "NO_COUPON";
}

function hasActivity(row: SourceRow) {
  return [row.quantity, row.revenueKrw, row.totalPaidKrw, row.adSpendUsd, row.adSpendKrw,
    row.couponDeductionKrw, row.couponUnmatchedOrderCount, row.couponUnknownOrderCount]
    .some(value => value !== null && Number.isFinite(value) && value !== 0);
}

function checked<T>(result: T): T {
  if (!isDailySalesPresentation(result)) throw new Error("INVALID_DAILY_SALES_PRESENTATION");
  return result;
}

export function snapshotSalesDay(report: Report) {
  const rows = report.rows.filter(hasActivity).map(row => ({
    productId: row.productId,
    product: { displayName: row.product?.displayName ?? row.product?.name ?? row.productId },
    ...project(displayedRow, row), couponStatus: row.couponStatus
  }));
  return checked({
    rows, summary: project(summaryFields, report.summary),
    totals: withRatios(sum(totalFields, rows))
  });
}

export type DailySalesPresentation = ReturnType<typeof snapshotSalesDay>;

/** The caller supplies saved days in ascending date order. A rename keeps the latest visible name. */
export function combineSalesDays(days: DailySalesPresentation[]): DailySalesPresentation {
  if (!days.length) throw new Error("DAILY_SALES_DAYS_REQUIRED");
  if (days.length === 1) return days[0];
  const groups = new Map<string, DailySalesPresentation["rows"]>();
  for (const day of days) for (const row of day.rows) {
    const group = groups.get(row.productId);
    if (group) group.push(row);
    else groups.set(row.productId, [row]);
  }
  const rows = Array.from(groups, ([productId, group]) => {
    const amounts = sum(rowFields, group);
    return {
      productId, product: { displayName: group[group.length - 1].product.displayName },
      ...withRatios(amounts), couponStatus: couponStatus(amounts)
    };
  }).sort((a, b) => a.product.displayName.localeCompare(b.product.displayName) || a.productId.localeCompare(b.productId));

  // An order can include several products. Only daily summaries count it once.
  return checked({
    rows, summary: sum(summaryFields, days.map(day => day.summary)),
    totals: withRatios(sum(totalFields, days.map(day => day.totals)))
  });
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function validNumbers(value: unknown, fields: Fields, extraFields = 0): value is Record<string, unknown> {
  if (!record(value) || Object.keys(value).length !== Object.keys(fields).length + extraFields) return false;
  for (const key of Object.keys(fields)) {
    const number = value[key];
    if (number === null && fields[key] === "nullable") continue;
    if (typeof number !== "number" || !Number.isFinite(number)) return false;
    if (fields[key] === "count" && (!Number.isSafeInteger(number) || number < 0)) return false;
  }
  return true;
}

/** A read validates the stored shape without invoking calculators or rebuilding totals. */
export function isDailySalesPresentation(value: unknown): value is DailySalesPresentation {
  if (!record(value) || Object.keys(value).length !== 3 || !Array.isArray(value.rows) ||
      !validNumbers(value.summary, summaryFields) || !validNumbers(value.totals, displayedTotals)) return false;
  const ids = new Set<string>();
  for (const row of value.rows) {
    if (!validNumbers(row, displayedRow, 3) ||
        typeof row.productId !== "string" || !row.productId.trim() || ids.has(row.productId) ||
        !record(row.product) || Object.keys(row.product).length !== 1 || typeof row.product.displayName !== "string" ||
        !couponStatuses.has(row.couponStatus as CouponStatus)) return false;
    ids.add(row.productId);
  }
  return true;
}
