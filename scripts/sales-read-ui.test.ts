import assert from "node:assert/strict";
import test, { after } from "node:test";
import { authCoordinator } from "../apps/web/src/features/auth/auth-coordination";
import { QueryClient } from "@tanstack/react-query";
import { ApiError } from "../apps/web/src/lib/api";
import { readMessage, retrySalesRead, salesRead } from "../apps/web/src/app/sales/sales-read";
import {
  type DailyResults, checkDailyResults, dailyResultsQuery, moveSalesRange, refreshDailyResults,
  salesRangeError, salesReviewHref, salesSourceNotices
} from "../apps/web/src/app/sales/daily-results";

// Node also supplies BroadcastChannel. Close the session listener in this test process.
after(() => {
  const channel = Reflect.get(authCoordinator, "channel");
  channel?.close();
});

test("transient failures recover, with two retries at most", async () => {
  const client = new QueryClient();
  let attempts = 0;
  const result = await client.fetchQuery({
    ...salesRead<number>("/sales/test"),
    queryKey: ["sales"],
    retryDelay: 0,
    queryFn: async () => {
      if (++attempts < 3) throw new ApiError(500, "temporary");
      return 12;
    }
  });
  assert.equal(result, 12);
  assert.equal(attempts, 3);
  assert.equal(retrySalesRead(2, new ApiError(503, "busy")), false);
  assert.equal(retrySalesRead(0, new TypeError("network")), true);
  assert.equal(retrySalesRead(0, new DOMException("", "TimeoutError")), true);
  assert.equal(retrySalesRead(0, new DOMException("", "AbortError")), false);
  for (const status of [400, 401, 403, 409, 429]) {
    assert.equal(retrySalesRead(0, new ApiError(status, "stop")), false);
  }
  client.clear();
});

test("only a successful result can show the empty result message", () => {
  const loading = { isFetching: true, isPending: true, isPaused: false, isError: false, failureCount: 0, data: undefined };
  assert.match(readMessage(loading, true)!, /오래/);
  assert.match(readMessage({ ...loading, failureCount: 1 }, true)!, /재시도/);
  const failed = { ...loading, isPending: false, isFetching: false, isError: true };
  assert.match(readMessage(failed, false)!, /실패/);
  assert.match(readMessage({ ...failed, data: [] }, false)!, /이전 결과/);
  assert.equal(readMessage({ ...failed, isError: false, data: [] }, false), null);
});

test("saved sales dates preserve the selected period across calendar boundaries and manual review", () => {
  const range = { from: "2026-12-29", to: "2026-12-31" };
  assert.deepEqual(moveSalesRange(range, 1), { from: "2027-01-01", to: "2027-01-03" });
  assert.deepEqual(moveSalesRange(moveSalesRange(range, 1), -1), range);
  assert.deepEqual(moveSalesRange({ from: "2024-03-01", to: "2024-03-01" }, -1),
    { from: "2024-02-29", to: "2024-02-29" });
  assert.equal(salesReviewHref(range), "/storefront?from=2026-12-29&to=2026-12-31#cafe24-review");
  assert.equal(salesRangeError({ from: "2026-10-01", to: "2026-12-31" }), null);
  assert.match(salesRangeError({ from: "2026-09-30", to: "2026-12-31" })!, /92/);
  assert.ok(salesRangeError({ from: "2026-02-29", to: "2026-03-01" }));
});

test("saved results reject other dates, duplicate days, and partial totals for missing days", () => {
  const period = { from: "2026-12-28", to: "2026-12-29" };
  const data: DailyResults = { period, rows: [], totals: null, summary: null, days: [
    { date: period.from, status: "PENDING", savedAt: null },
    { date: period.to, status: "MISSING", savedAt: null }
  ] };
  assert.equal(checkDailyResults(period, data), data);
  assert.throws(() => checkDailyResults(moveSalesRange(period, -1), data));
  assert.throws(() => checkDailyResults(period, { ...data, days: [data.days[0]] }));
  assert.throws(() => checkDailyResults(period, { ...data, days: [data.days[0], data.days[0]] }));
  assert.throws(() => checkDailyResults(period, { ...data, totals: {
    quantity: 0, revenueKrw: 0, couponDeductionKrw: 0, adSpendKrw: 0, totalCostKrw: 0,
    marginBeforeCouponKrw: 0, marginKrw: 0, roas: null, cpaKrw: null
  } }));
});

test("old reports remain visible while pending, stale or failed and never appear as fresh", () => {
  const period = { from: "2026-12-28", to: "2026-12-28" };
  const savedAt = "2026-12-28T21:11:00Z";
  const summary = {
    salesLineCount: 0, salesUnmatchedCount: 0, adUnmatchedMetricCount: 0, adUnmatchedSpendUsd: 0,
    adUnmatchedSpendKrw: 0, couponDetectedOrderCount: 0, couponAppliedOrderCount: 0, couponExactOrderCount: 0,
    couponEstimatedOrderCount: 0, couponUnmatchedOrderCount: 0, couponUnknownOrderCount: 0,
    couponDeductionKrw: 0, couponIgnoredResidualKrw: 0, couponMissingTotalOrderCount: 0
  };
  const totals = {
    quantity: 0, revenueKrw: 0, couponDeductionKrw: 0, adSpendKrw: 0, totalCostKrw: 0,
    marginBeforeCouponKrw: 0, marginKrw: 0, roas: null, cpaKrw: null
  };
  for (const status of ["PENDING", "FAILED", "STALE"] as const) {
    const data: DailyResults = { period, rows: [], summary, totals, days: [{ date: period.from, status, savedAt }] };
    assert.equal(checkDailyResults(period, data).days[0].status, status);
    assert.throws(() => checkDailyResults(period, { ...data, days: [{ date: period.from, status, savedAt: null }] }));
  }
  assert.throws(() => checkDailyResults(period, { period, rows: [], summary: null, totals: null,
    days: [{ date: period.from, status: "READY", savedAt: null }] }));
});

test("a saved result still flags a missing source and an earlier successful collection", () => {
  const warnings = salesSourceNotices(["2026-12-27", "2026-12-28", "2026-12-29"].map(date =>
    ({ date, status: "READY", savedAt: "2026-12-29T17:03:00Z", issues: ["NO_CAFE24","NO_META","LAST_SUCCESS"] })));
  assert.equal(warnings.length, 3);
  assert.match(warnings[0], /카페24.*매출.*2026-12-27, 2026-12-28 외 1일/);
  assert.match(warnings[1], /Meta.*광고비/);
  assert.match(warnings[2], /마지막 정상 자료/);
});

test("moving to a prefetched date only reads saved results and refreshing is explicit", async t => {
  const client = new QueryClient();
  const first = { from: "2026-12-29", to: "2026-12-29" };
  const previous = moveSalesRange(first, -1);
  const requests: string[] = [];
  t.mock.method(globalThis, "fetch", async (path: string, options: RequestInit) => {
    const url = new URL(path, "https://test.invalid");
    requests.push(`${options.method} ${url.pathname.slice(url.pathname.indexOf("/sales/"))}${url.search}`);
    if (options.method === "POST") return Response.json({ queued: 1 });
    const period = Object.fromEntries(url.searchParams);
    return Response.json({ period, days: [{ date: period.from, status: "READY", savedAt: "2026-12-30T00:00:00Z" }],
      rows: [], summary: {}, totals: { marginKrw: null } });
  });
  try {
    await client.fetchQuery(dailyResultsQuery(first));
    await client.prefetchQuery(dailyResultsQuery(previous));
    const cached = await client.fetchQuery(dailyResultsQuery(previous));
    assert.equal(cached.period.from, previous.from);
    assert.equal(cached.totals?.marginKrw, null);
    assert.deepEqual(requests, [
      "GET /sales/daily-results?from=2026-12-29&to=2026-12-29",
      "GET /sales/daily-results?from=2026-12-28&to=2026-12-28"
    ]);
    assert.equal((await refreshDailyResults(previous)).queued, 1);
    assert.equal(requests.at(-1), "POST /sales/daily-results/refresh?from=2026-12-28&to=2026-12-28");
  } finally { client.clear(); }
});
