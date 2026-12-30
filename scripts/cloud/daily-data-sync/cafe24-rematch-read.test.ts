import "reflect-metadata";
import test from "node:test";
import assert from "node:assert/strict";
import { Cafe24UploadsService } from "../../../apps/api/src/sales/cafe24-uploads.service";
import { SalesMetricsService } from "../../../apps/api/src/sales/sales-metrics.service";

const day = "2026-12-29";
const range = { from: day, to: day };
const orderDate = new Date(day + "T00:00:00Z");
const connectionId = "11111111-1111-4111-8111-111111111111";

// Simulate the live source policy's per-day accounting. One malformed mapping
// invalidates the whole API day, including the next attempt to rematch it.
function fixture(source: "API" | "CSV") {
  const rules = ["A", "B"].map(id => ({
    id, productId: "product-" + id, displayName: id, productNumbers: ["42"],
    isActive: true, priority: 1, validFrom: orderDate, validTo: null
  }));
  const line = {
    id: "line", orderDate, orderNo: "order", productNo: "42", productName: "product", optionName: "",
    source, connectionId, isCurrent: true, uploadBatchId: source === "CSV" ? "batch" : null,
    validationStatus: "VALID", matchSource: "RULE", productId: "product-A", cafe24ProductRuleId: "A",
    validationErrors: [] as Array<{ errorCode: string; message?: string; rawValue?: string; severity?: string }>
  };
  const batch = { id: "batch", status: "IMPORTED", rowCount: 1, _count: { rows: 1 } };
  const csvIssues: Array<{ errorCode: string }> = [];
  const db = {
    cafe24ProductRule: { findMany: async () => rules },
    cafe24UploadBatch: { findMany: async () => source === "CSV" ? [batch] : [],
      findUnique: async () => batch, update: async () => batch },
    cafe24UploadRowError: {
      createMany: async ({ data }: any) => csvIssues.push(...data),
      deleteMany: async () => csvIssues.splice(0), count: async () => csvIssues.length
    },
    cafe24OrderLine: {
      findMany: async ({ where }: any) => where.source && where.source !== source ? [] : [line],
      update: async ({ data }: any) => Object.assign(line, data),
      count: async () => 1, aggregate: async () => ({ _min: { orderDate }, _max: { orderDate } })
    },
    sourcePolicy: { findMany: async () => [{ connectionId, fromDate: orderDate, toDate: null, primarySource: source }] },
    sourceCoverage: { findMany: async () => [{ connectionId, source, metricDate: orderDate, rowCount: 1,
      lastSuccessAt: orderDate, lastSuccessRunId: "run", reconciliationStatus: "CAFE24_API_ONLY_VERIFIED",
      warningCodes: [] }] },
    $queryRaw: async () => {
      const valid = (line.validationStatus === "VALID" && line.matchSource === "RULE" &&
        line.productId != null && line.cafe24ProductRuleId != null) ||
        (line.validationStatus === "UNMATCHED" && line.matchSource === "UNMATCHED" &&
          line.productId == null && line.cafe24ProductRuleId == null);
      return [{ connectionId, orderDate, rowCount: 1, linkedCount: 1, validLinkedCount: 1,
        validVersionCount: 1, validMappingCount: Number(valid) }];
    },
    $transaction: async (work: (tx: unknown) => Promise<unknown>) => work(db)
  };
  const uploads = new Cafe24UploadsService(db as any, {} as any);
  const metrics = new SalesMetricsService(db as any);
  return { rules, line, uploads, metrics, csvIssues };
}

test("ambiguous API rematch preserves the warning, the readable day and a later rule correction", async () => {
  const prior = process.env.DAILY_SYNC_FEATURE_ENABLED;
  process.env.DAILY_SYNC_FEATURE_ENABLED = "true";
  try {
    const { rules, line, uploads, metrics, csvIssues } = fixture("API");
    const result = await uploads.rematchCafe24Lines(range);
    assert.equal(result.ambiguousCount, 1);
    assert.equal(line.validationErrors[0].errorCode, "CAFE24_PRODUCT_AMBIGUOUS");
    assert.equal(line.validationErrors[0].rawValue, "A, B");
    assert.equal((await metrics.unmatchedCafe24Lines(range)).length, 1);
    assert.equal(line.validationStatus, "UNMATCHED");
    assert.equal(csvIssues.length, 0);

    rules.pop();
    line.validationErrors.push({ errorCode: "OTHER_WARNING", severity: "WARNING" });
    assert.equal((await uploads.rematchCafe24Lines(range)).matchedCount, 1);
    assert.equal(line.validationStatus, "VALID");
    assert.equal(line.matchSource, "RULE");
    assert.equal(line.productId, "product-A");
    assert.deepEqual(line.validationErrors.map(issue => issue.errorCode), ["OTHER_WARNING"]);
    rules.pop();
    assert.equal((await uploads.rematchCafe24Lines(range)).stillUnmatchedCount, 1);
    assert.equal(line.validationStatus, "UNMATCHED");
    assert.equal(line.validationErrors.at(-1)?.errorCode, "CAFE24_PRODUCT_UNMATCHED");
  } finally {
    if (prior === undefined) delete process.env.DAILY_SYNC_FEATURE_ENABLED;
    else process.env.DAILY_SYNC_FEATURE_ENABLED = prior;
  }
});

test("ambiguous CSV rematch retains WARNING and the upload row issue", async () => {
  const { line, uploads, csvIssues } = fixture("CSV");
  assert.equal((await uploads.rematchCafe24Lines(range)).ambiguousCount, 1);
  assert.equal(line.validationStatus, "WARNING");
  assert.equal(line.productId, null);
  assert.equal(csvIssues[0].errorCode, "CAFE24_PRODUCT_AMBIGUOUS");
});
