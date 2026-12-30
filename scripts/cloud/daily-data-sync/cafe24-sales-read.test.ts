import "reflect-metadata";
import test from "node:test";
import assert from "node:assert/strict";
import { Prisma } from "@prisma/client";
import { SalesMetricsService } from "../../../apps/api/src/sales/sales-metrics.service";

const day = "2026-12-29";
const range = { from: day, to: day };
const date = new Date(day + "T00:00:00Z");
const decimal = (n: number) => new Prisma.Decimal(n);

// Respect the actual select list so a dropped financial column changes the test result.
function project(row: Record<string, any>, select?: Record<string, any>): Record<string, any> {
  if (!select) return row;
  return Object.fromEntries(Object.entries(select).map(([key, field]) => [
    key, field === true || row[key] == null ? row[key] : project(row[key], field.select)
  ]));
}

function fixture(source: "CSV" | "API") {
  const api = source === "API";
  const connectionId = api ? "11111111-1111-4111-8111-111111111111" : null;
  const product = { id: "active", displayName: "Report name", isActive: true, code: "A", name: "Full name" };
  const lines = [product, { ...product, id: "inactive", isActive: false }, null].map((item, index) => ({
    id: String(index), source, connectionId, orderDate: date, orderNo: "order-" + index,
    productId: item?.id ?? null, product: item, uploadBatchId: api ? null : "batch",
    matchRule: item ? { displayName: "1+1", salePriceKrwOverride: decimal(20000) } : null,
    validationStatus: item ? "VALID" : "UNMATCHED", quantity: decimal(1), salePriceKrw: decimal(20000),
    paymentMethod: index ? "card" : "쿠폰", totalPaidKrw: decimal(19000), totalOrderKrw: decimal(20000),
    providerCouponSignal: (index === 0) as boolean | null,
    actualOrderPriceKrw: decimal(20000), actualShippingFeeKrw: decimal(0)
  }));
  const db = {
    cafe24UploadBatch: { findMany: async () => api ? [] : [{ id: "batch", rowCount: 3, _count: { rows: 3 } }] },
    cafe24OrderLine: { findMany: async ({ where, select, include }: any) => {
      if (include?.batch) {
        assert.deepEqual(where.OR, [
          { uploadBatchId: { in: api ? [] : ["batch"] }, source: "CSV" },
          { uploadBatchId: null, source: "API" }
        ]);
        assert.equal(where.isCurrent, true);
        assert.equal(where.validationStatus.not, "ERROR");
        assert.equal(where.productId, undefined);
        assert.deepEqual(where.AND, [{ OR: [{ productId: null }, { product: { is: { isActive: false } } }] }]);
        return lines.filter(row => !row.product?.isActive);
      }
      return lines.map(row => project(row, select));
    } },
    sourcePolicy: { findMany: async ({ where }: any) => api && where.dataKind === "CAFE24_ORDER"
      ? [{ connectionId, fromDate: date, toDate: null, primarySource: source, couponInputSource: "API_ACTUAL_PRODUCT_PLUS_SHIPPING" }] : [] },
    sourceCoverage: { findMany: async () => [{ connectionId, source, metricDate: date, rowCount: 3,
      lastSuccessAt: date, lastSuccessRunId: "run", reconciliationStatus: "CAFE24_API_ONLY_VERIFIED", warningCodes: [] }] },
    $queryRaw: async () => [{ connectionId, orderDate: date, rowCount: 3, linkedCount: 3,
      validLinkedCount: 3, validVersionCount: 3, validMappingCount: 3 }],
    metaAdsetDailyMetric: { findMany: async ({ select }: any) => [project({ source: "CSV", connectionId: null,
      metricDate: date, productId: product.id, product, spendUsd: decimal(2.5) }, select)] },
    exchangeRate: { findMany: async ({ select }: any) => [project({ rateDate: date, rate: decimal(1300) }, select)] },
    productCostRule: { findMany: async () => [{ id: "cost", productId: product.id, effectiveFrom: date, effectiveTo: null,
      createdAt: date, salePriceKrw: decimal(16000), productCostKrw: decimal(5000), shippingKrw: decimal(1000) }] },
    cafe24CouponRule: { findMany: async () => [{ id: "coupon", productId: null, scope: "GLOBAL", priority: 1,
      validFrom: date, validTo: null, createdAt: date, isActive: true, discountKrw: decimal(1000) }] }
  };
  return { service: new SalesMetricsService(db as any), lines, db };
}

test("unmatched CSV on a verified API day uses even fully matched API rows as evidence, never as details", async () => {
  const prior = process.env.DAILY_SYNC_FEATURE_ENABLED;
  process.env.DAILY_SYNC_FEATURE_ENABLED = "true";
  try {
    const { db, lines } = fixture("API");
    const connectionId = lines[0].connectionId!;
    const csv = { ...lines[2], source: "CSV", id: "old-csv", uploadBatchId: "batch" };
    let hasApiRows = true;
    let apiValid = true;
    const service = new SalesMetricsService({
      ...db,
      cafe24UploadBatch: { findMany: async () => [{ id: "batch", rowCount: 1, _count: { rows: 1 } }] },
      cafe24OrderLine: {
        findMany: async () => [csv],
        groupBy: async ({ where }: any) => {
          assert.equal(where.source, "API");
          assert.equal(where.uploadBatchId, null);
          assert.equal(where.isCurrent, true);
          assert.equal(where.validationStatus.not, "ERROR");
          assert.deepEqual(where.OR, [{ connectionId, orderDate: date }]);
          return hasApiRows ? [{ source: "API", connectionId, orderDate: date }] : [];
        }
      },
      $queryRaw: async () => apiValid ? db.$queryRaw() : []
    } as any);
    assert.deepEqual(await service.unmatchedCafe24Lines(range), []);
    apiValid = false;
    await assert.rejects(service.unmatchedCafe24Lines(range), { status: 409 });
    apiValid = true;
    hasApiRows = false;
    await assert.rejects(service.unmatchedCafe24Lines(range), { status: 409 });
    process.env.DAILY_SYNC_FEATURE_ENABLED = "false";
    assert.deepEqual(await service.unmatchedCafe24Lines(range), [csv]);
  } finally {
    if (prior === undefined) delete process.env.DAILY_SYNC_FEATURE_ENABLED;
    else process.env.DAILY_SYNC_FEATURE_ENABLED = prior;
  }
});

for (const source of ["CSV", "API"] as const) {
  test(source + " inactive and unassigned lines are visible in both unmatched count and details", async () => {
    const prior = process.env.DAILY_SYNC_FEATURE_ENABLED;
    process.env.DAILY_SYNC_FEATURE_ENABLED = "true";
    try {
      const { service, lines } = fixture(source);
      const live = await service.productPerformance(range);
      const stored = await service.productPerformance(range, true);
      assert.deepEqual(stored, { ...live, rows: live.rows.map(row => ({ ...row,
        product: { id: row.productId, displayName: row.product?.displayName, isActive: true } })) });
      assert.equal(stored.rows.length, 1);
      assert.equal(stored.rows[0].quantity, 2);
      assert.equal(stored.rows[0].marginKrw, 7750);
      assert.equal(stored.summary.couponDeductionKrw, 1000);
      const details = await service.unmatchedCafe24Lines(range);
      assert.deepEqual(details.map(row => row.productId), ["inactive", null]);
      assert.equal(details.length, stored.summary.salesUnmatchedCount);
      if (source === "API") {
        lines[0].providerCouponSignal = null;
        const unknown = await service.productPerformance(range, true);
        assert.equal(unknown.rows[0].marginKrw, null);
        assert.equal(unknown.summary.couponDeductionKrw, null);
        assert.deepEqual(unknown.summary, (await service.productPerformance(range)).summary);
      }
    } finally {
      if (prior === undefined) delete process.env.DAILY_SYNC_FEATURE_ENABLED;
      else process.env.DAILY_SYNC_FEATURE_ENABLED = prior;
    }
  });
}
