import assert from "node:assert/strict";
import test from "node:test";
import { combineSalesDays, isDailySalesPresentation, snapshotSalesDay } from "../apps/api/src/sales/daily-sales-presentation";

type Report = Parameters<typeof snapshotSalesDay>[0];
type Row = Report["rows"][number];
const product = (id: string, overrides: Partial<Row> = {}): Row => ({
  productId: id, product: { id, displayName: id }, quantity: 0, revenueKrw: 0, totalPaidKrw: 0,
  adSpendUsd: 0, adSpendKrw: 0, grossCostKrw: 0, totalCostKrw: 0, marginBeforeCouponKrw: 0,
  marginKrw: 0, couponDeductionKrw: 0, roas: null, cpaKrw: null, marginRate: null,
  couponUnknownOrderCount: 0, couponOrderCount: 0, couponExactOrderCount: 0, couponEstimatedOrderCount: 0,
  couponUnmatchedOrderCount: 0, couponIgnoredResidualKrw: 0, couponStatus: "NO_COUPON",
  matchedSalesLineCount: 0, priceMismatchCount: 0, ruleStatus: "OK", ...overrides
});
const report = (rows: Row[], summary: Partial<Report["summary"]> = {}): Report => ({
  period: { from: "2026-12-29", to: "2026-12-29" }, rows,
  summary: {
    salesLineCount: rows.length, salesUnmatchedCount: 0, adMetricCount: 0, adUnmatchedMetricCount: 0,
    adUnmatchedSpendUsd: 0, adUnmatchedSpendKrw: 0, missingExchangeRateDates: [],
    couponDetectedOrderCount: 0, couponAppliedOrderCount: 0, couponExactOrderCount: 0, couponEstimatedOrderCount: 0,
    couponUnmatchedOrderCount: 0, couponUnknownOrderCount: 0, couponIgnoredResidualKrw: 0,
    couponMissingTotalOrderCount: 0, couponDeductionKrw: 0, ...summary
  }
});

test("publication filters inactive products, projects only screen fields, and keeps the existing displayed totals", () => {
  const source = report([
    product("idle"),
    product("sale", { product: { id: "sale", displayName: "판매", code: "PRIVATE", name: "PRIVATE" },
      quantity: 2, revenueKrw: 200, totalPaidKrw: 191, grossCostKrw: 50, totalCostKrw: 79, marginKrw: 121,
      adSpendKrw: 20, couponDeductionKrw: 9, marginBeforeCouponKrw: 130, roas: 10, cpaKrw: 10 }),
    product("payment", { product: { id: "payment", name: "대체 이름" }, totalPaidKrw: 10 }),
    product("ad", { product: null, adSpendUsd: 1, adSpendKrw: 5, totalCostKrw: 5,
      marginBeforeCouponKrw: -5, marginKrw: -5, roas: 0 }),
    product("unmatched", { couponUnmatchedOrderCount: 1, couponStatus: "UNMATCHED" })
  ]);
  Object.assign(source.rows[1], { orderNo: "PRIVATE", paymentMethod: "PRIVATE" });
  Object.assign(source.summary, { raw: "PRIVATE" });
  const day = snapshotSalesDay(source);
  assert.deepEqual(day.rows.map(r => r.product.displayName), ["판매", "대체 이름", "ad", "unmatched"]);
  assert.deepEqual(day.totals, { quantity: 2, revenueKrw: 200, adSpendKrw: 25, totalCostKrw: 84,
    couponDeductionKrw: 9, marginBeforeCouponKrw: 125, marginKrw: 116, roas: 8, cpaKrw: 12.5 });
  assert.doesNotMatch(JSON.stringify(day), /PRIVATE|totalPaidKrw|period|ruleStatus|missingExchangeRateDates/);
  assert.equal(isDailySalesPresentation(JSON.parse(JSON.stringify(day))), true);
  assert.strictEqual(combineSalesDays([day]), day);
});

test("a confirmed empty day is distinct from a missing period", () => {
  const empty = snapshotSalesDay(report([]));
  assert.deepEqual(empty.rows, []);
  assert.deepEqual(empty.totals, { quantity: 0, revenueKrw: 0, adSpendKrw: 0, totalCostKrw: 0,
    couponDeductionKrw: 0, marginBeforeCouponKrw: 0, marginKrw: 0, roas: null, cpaKrw: null });
  assert.deepEqual(combineSalesDays([empty, empty]), empty);
  assert.throws(() => combineSalesDays([]), /DAILY_SALES_DAYS_REQUIRED/);
});

test("ranges preserve final amounts and decimal precision, use weighted ratios, and count shared coupons once", () => {
  const first = snapshotSalesDay(report([
    product("p", { quantity: 1, revenueKrw: 100, adSpendKrw: 10, adSpendUsd: 0.1, roas: 10, cpaKrw: 10,
      couponDeductionKrw: 1, couponOrderCount: 1, couponExactOrderCount: 1, couponStatus: "EXACT", marginKrw: 80.1 }),
    product("q", { quantity: 1, couponDeductionKrw: 2, couponExactOrderCount: 1, couponOrderCount: 1, couponStatus: "EXACT" })
  ], { couponDetectedOrderCount: 1, couponAppliedOrderCount: 1, couponExactOrderCount: 1, couponDeductionKrw: 3,
    adUnmatchedSpendUsd: 0.1 }));
  const second = snapshotSalesDay(report([
    product("p", { product: { id: "p", displayName: "z" }, quantity: 3, revenueKrw: 120, adSpendKrw: 30,
      adSpendUsd: 0.2, roas: 4, cpaKrw: 10, couponDeductionKrw: 1, couponOrderCount: 1,
      couponEstimatedOrderCount: 1, couponStatus: "ESTIMATED", marginKrw: -50.2 }),
    product("b", { product: { id: "b", displayName: "q" }, quantity: 1 })
  ], { couponDetectedOrderCount: 1, couponAppliedOrderCount: 1, couponEstimatedOrderCount: 1, couponDeductionKrw: 1,
    adUnmatchedSpendUsd: 0.2 }));
  const before = structuredClone([first, second]);
  const merged = combineSalesDays([first, second]);
  assert.deepEqual(merged.rows.map(row => row.productId), ["b", "q", "p"]);
  assert.equal(merged.rows[2].product.displayName, "z");
  assert.equal(merged.rows[2].couponStatus, "MIXED");
  assert.equal(merged.rows[2].couponOrderCount, 2);
  assert.equal(merged.rows[2].adSpendUsd, 0.3);
  assert.equal(merged.rows[2].marginKrw, 29.9);
  assert.equal(merged.rows[2].roas, 5.5);
  assert.equal(merged.rows[2].cpaKrw, 10);
  assert.equal(merged.totals.roas, 5.5);
  assert.equal(merged.totals.cpaKrw, 40 / 6);
  assert.equal(merged.totals.marginKrw, 29.9);
  assert.equal(merged.summary.adUnmatchedSpendUsd, 0.3);
  assert.equal(merged.summary.couponExactOrderCount, 1);
  assert.equal(merged.summary.couponAppliedOrderCount, 2);
  assert.equal(merged.summary.couponDeductionKrw, 4);
  assert.deepEqual([first, second], before);
});

test("unavailable FX and coupon values propagate only to affected metrics, preserving known amounts", () => {
  const first = snapshotSalesDay(report([
    product("fx", { adSpendUsd: 1, adSpendKrw: null, totalCostKrw: null, marginKrw: null, marginBeforeCouponKrw: null }),
    product("coupon", { couponUnknownOrderCount: 1, couponDeductionKrw: null, couponStatus: "UNKNOWN",
      totalCostKrw: null, marginKrw: null })
  ], { couponUnknownOrderCount: 1, couponDeductionKrw: null, adUnmatchedSpendKrw: null }));
  const second = snapshotSalesDay(report([product("fx", { quantity: 3, revenueKrw: 300, adSpendKrw: 25 })]));
  const merged = combineSalesDays([first, second]);
  const fx = merged.rows.find(row => row.productId === "fx")!;
  assert.equal(fx.revenueKrw, 300);
  assert.equal(fx.cpaKrw, null);
  assert.equal(fx.roas, null);
  assert.equal(fx.couponDeductionKrw, 0);
  assert.equal(merged.summary.adUnmatchedSpendKrw, null);
  assert.equal(merged.summary.couponDeductionKrw, null);
  assert.equal(merged.rows.find(row => row.productId === "coupon")?.couponStatus, "UNKNOWN");
  assert.deepEqual(merged.totals, { quantity: 3, revenueKrw: 300, adSpendKrw: null, totalCostKrw: null,
    couponDeductionKrw: null, marginBeforeCouponKrw: null, marginKrw: null, roas: null, cpaKrw: null });
});

test("the JSON boundary rejects malformed, duplicate, non-finite and unapproved fields", () => {
  const valid = snapshotSalesDay(report([product("p", { quantity: 0.25 })]));
  const row = valid.rows[0];
  for (const corrupt of [null, [], {}, { ...valid, rows: [row, row] }, { ...valid, rows: [null] },
    { ...valid, raw: {} }, { ...valid, totals: { ...valid.totals, cpaKrw: "0" } },
    { ...valid, summary: { ...valid.summary, salesLineCount: 0.1 } },
    { ...valid, summary: { ...valid.summary, couponExactOrderCount: -1 } },
    ...[{ productId: "" }, { product: null }, { product: { displayName: "x", payment: {} } }, { couponStatus: "INVALID" },
      { quantity: null }, { revenueKrw: Infinity }, { adSpendKrw: NaN }, { orderNo: "private" }]
      .map(change => ({ ...valid, rows: [{ ...row, ...change }] }))
  ]) assert.equal(isDailySalesPresentation(corrupt), false);
  assert.throws(() => snapshotSalesDay(report([product("p", { quantity: 1, marginKrw: Infinity })])), /INVALID_DAILY_SALES_PRESENTATION/);
});
