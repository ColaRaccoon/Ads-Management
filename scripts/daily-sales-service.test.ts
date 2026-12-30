import assert from "node:assert/strict";
import test from "node:test";
import { REQUIRED_PERMISSIONS } from "../apps/api/src/auth/route-decorators";
import type { PrismaService } from "../apps/api/src/common/prisma.service";
import { checkSalesInputs } from "../apps/api/src/sales/daily-sales-inputs";
import { publishNextSalesDay, queueSalesDays, readSalesDays } from "../apps/api/src/sales/daily-sales.service";
import { SalesMetricsController } from "../apps/api/src/sales/sales-metrics.controller";
import { SalesMetricsService } from "../apps/api/src/sales/sales-metrics.service";

const date = "2026-06-02";
const range = { from: date, to: date };
const savedAt = new Date("2026-06-03T04:00:00Z");
const job = { date, queuedAt: new Date(), savedAt, attempts: 0, issues: [] };
const summary = {
  salesLineCount: 0, salesUnmatchedCount: 0, adUnmatchedMetricCount: 0, adUnmatchedSpendUsd: 0, adUnmatchedSpendKrw: 0,
  couponDetectedOrderCount: 0, couponAppliedOrderCount: 0, couponExactOrderCount: 0, couponEstimatedOrderCount: 0,
  couponUnmatchedOrderCount: 0, couponUnknownOrderCount: 0, couponIgnoredResidualKrw: 0,
  couponMissingTotalOrderCount: 0, couponDeductionKrw: 0
};
const payload = { rows: [], summary, totals: { quantity: 0, revenueKrw: 0, adSpendKrw: 0, totalCostKrw: 0,
  marginBeforeCouponKrw: 0, marginKrw: 0, couponDeductionKrw: 0, roas: null, cpaKrw: null } };
const record = { businessDate: new Date(date), state: "READY", savedAt, payload, issues: [] };
function data(records: unknown[]) {
  const db = { cafe24DailyResult: { findMany: async () => records } };
  return db as unknown as PrismaService;
}

test("saved reads do not invoke the calculator, even on a miss or a corrupt result", async t => {
  const calculator = t.mock.method(SalesMetricsService.prototype, "productPerformance", () => assert.fail());
  const one = await readSalesDays(data([record]),range);
  assert.strictEqual(one.totals,payload.totals);
  const span = await readSalesDays(data([record]),{...range, to: "2026-06-03"});
  assert.deepEqual(span.days.map(day => day.status),["READY","MISSING"]);
  assert.equal(span.totals,null);
  const broken = await readSalesDays(data([{...record,payload:{...payload,orderNo:"private"}}]),range);
  assert.equal(broken.days[0].status,"FAILED");
  assert.equal(broken.summary,null);
  assert.equal(calculator.mock.callCount(),0);
});

test("incomplete updates keep the last published day and show its age",async () => {
  for (const state of ["FAILED","MISSING","PENDING"]) {
    const r = await readSalesDays(data([{...record,state,issues:["LAST_SUCCESS","PROVIDER_TEXT"]}]),range);
    assert.equal(r.days[0].status,state==="MISSING" ? "STALE" : state);
    assert.equal(r.days[0].savedAt,savedAt.toISOString());
    assert.deepEqual(r.days[0].issues,["LAST_SUCCESS"]);
    assert.strictEqual(r.summary,summary);
  }
});

test("only import managers can refresh, malformed dates, >92 days and future jobs are rejected before SQL", async () => {
  const proto = SalesMetricsController.prototype;
  assert.deepEqual(Reflect.getMetadata(REQUIRED_PERMISSIONS,proto.dailyResults),["data.read"]);
  assert.deepEqual(Reflect.getMetadata(REQUIRED_PERMISSIONS,proto.refreshDailyResults),["imports.manage"]);
  for (const from of ["2026-02-30","20260601","2026-06-03","2026-01-01"]) {
    await assert.rejects(readSalesDays(data([]),{...range,from}),{name:"BadRequestException"});
  }
  await assert.rejects(queueSalesDays(data([]),{from:"2999-01-01",to:"2999-01-01"},"actor"),{name:"BadRequestException"});
});

test("a zero day needs confirmed coverage, and a prior successful publication remains usable", () => {
  const cafe = { dataKind:"CAFE24_ORDER" as const, rowCount:0, valid:true, lastSuccessOnly:false };
  const meta = { ...cafe, dataKind:"META_ADSET" as const };
  const empty = {salesLineCount:0, adMetricCount:0};
  assert.deepEqual(checkSalesInputs([cafe,meta],empty),{missing:false,issues:[]});
  assert.deepEqual(checkSalesInputs([{...cafe,lastSuccessOnly:true},meta],empty),{missing:false,issues:["LAST_SUCCESS"]});
  assert.equal(checkSalesInputs([],empty).missing,true);
  assert.equal(checkSalesInputs([{...cafe,valid:false},meta],empty).missing,true);
  assert.equal(checkSalesInputs([{...cafe,rowCount:1},meta],empty).missing,true);
  assert.deepEqual(checkSalesInputs([meta],empty),{missing:false,issues:["NO_CAFE24"]});
});

test("loss of a previously present source cannot replace a saved report with zero",async t => {
  const tx = {
    $queryRaw: async () => [job],
    cafe24DailyResult: { update: t.mock.fn() }
  };
  const db = { $transaction: (fn: Function) => fn(tx) } as unknown as PrismaService;
  t.mock.method(SalesMetricsService.prototype,"productPerformance",async () => ({
    rows:[], summary:{...summary,adMetricCount:2}
  }));
  assert.equal(await publishNextSalesDay(db),date);
  assert.deepEqual(tx.cafe24DailyResult.update.mock.calls[0].arguments[0].data,
    {state:"MISSING",manual:false,retryAt:null});
});

test("on error only the claimed job can be retried, leaving the payload and save time intact",async t => {
  const updateMany = t.mock.fn();
  const tx = { $queryRaw: async () => [job] };
  const db = { $transaction: (fn: Function) => fn(tx), cafe24DailyResult:{updateMany} } as unknown as PrismaService;
  t.mock.method(SalesMetricsService.prototype,"productPerformance",async () => {throw new Error("read failed")});
  assert.equal(await publishNextSalesDay(db),date);
  const {where,data} = updateMany.mock.calls[0].arguments[0];
  assert.equal(where.queuedAt,job.queuedAt);
  assert.equal(where.attempts,0);
  assert.deepEqual(where.state.in,["PENDING","FAILED"]);
  assert.equal(data.state,"FAILED");
  assert.ok(data.retryAt.getTime()>Date.now());
  assert.ok(!("payload" in data || "savedAt" in data));
});
