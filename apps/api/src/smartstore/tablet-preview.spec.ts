import "reflect-metadata";
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import type { SmartstoreReader } from "./connection";
import { proofHash } from "./tablet-device";
import { pcLine, compare } from "./tablet-compare";
import { TabletPreview, previewDate } from "./tablet-preview";
import { previewEnabled, tabletTargets } from "./tablet-vault";

const date = "2020-05-01";
const base = { storeId: "sample", channelNo: "101", name: "fixture" };
const other = { storeId: "other", channelNo: "102", name: "fixture two" };
const pc = { externalProductOrderId: "123", orderId: "local", quantity: 1, productPaymentAmount: 100,
  saleStatus: "SALE", orderStatus: "PAYED", paymentCommission: 5, deliveryFeeAmount: 10 };
function row(id = "123") {
  return { order: { orderId: "555", paymentDate: date + "T00:00:00+09:00", orderDate: "2020-04-30T14:55:30Z" },
    productOrder: { productOrderId: id, quantity: 1, totalPaymentAmount: 100, productOrderStatus: "PAYED",
      paymentCommission: 5, deliveryFeeAmount: 10 } };
}
function approve() {
  const proof = randomBytes(32).toString("hex");
  const job = new TabletPreview(date, [{ ...base, rows: [pcLine(pc)] }, { ...other, rows: [] }]);
  const task = job.claim("job", proofHash(proof));
  assert.deepEqual(task.stores, [base, other]);
  const body = { proof, jobId: task.jobId, storeId: base.storeId };
  return { job, body, page: { ...body, items: [row()], page: 1, hasNext: false } };
}

test("Uses the read connection with bounded, parameterized store and payment date only", async () => {
  const calls: string[] = [];
  const reader = { read: (fn: (c: unknown) => unknown) => fn({
    query: (sql: string, values: unknown[]) => {
      calls.push(sql);
      assert.match(sql, /^SELECT /);
      assert.doesNotMatch(sql, /credentials|customer|address|phone|RETURNING|UPDATE|INSERT|DELETE/i);
      assert.equal(values[0], base.storeId);
      if (sql.includes("public.stores")) {
        assert.equal(values[1], base.channelNo);
        return { rowCount: 1, rows: [{ name: base.name }] };
      }
      assert.equal(values[1], date);
      return { rows: [pc] };
    },
  }) } as unknown as SmartstoreReader;
  for (const bad of ["invalid", "2020-02-31", "2099-04-03", null]) assert.throws(() => previewDate(bad));
  const snap = await TabletPreview.prepare(reader, date, [base]);
  assert.equal(calls.length, 2);
  assert.equal(snap.summary().stores[0].baseline.amount, 100);
});

test("A grant is per store and proof. A terminal page cannot be replayed, even if empty.", () => {
  const { job, body, page } = approve();
  const second = { ...body, storeId: other.storeId };
  const signer = () => "signed";
  assert.throws(() => job.grant(second, signer));
  assert.throws(() => job.grant({ ...body, proof: randomBytes(32).toString("hex") }, signer));
  assert.throws(() => job.page(page));
  job.grant(body, signer);
  assert.throws(() => job.grant(body, signer));
  assert.throws(() => job.grant(second, signer));
  assert.throws(() => job.page({ ...page, page: 2 }));
  assert.throws(() => job.page({ ...page, items: [row(), row()] }));
  assert.throws(() => job.page({ ...page, items: [{ ...row(), buyer: "removed" }] }));
  assert.throws(() => job.page({ ...page, items: [{ ...row(), order: { ...row().order, paymentDate: "2020-05-01T15:00:00Z" } }] }));
  assert.throws(() => job.page({ ...page, items: Array.from({ length: 31 }, (_, i) => row(String(i))) }));
  assert.deepEqual(job.page(page), { accepted: true });
  assert.throws(() => job.page(page));
  assert.equal(job.summary().complete, false);
  job.grant(second, signer);
  assert.throws(() => job.page({ ...page, ...second }));
  job.page({ ...page, ...second, items: [] });
  assert.throws(() => job.page({ ...page, ...second, items: [] }));
  const summary = job.summary();
  assert(summary.complete);
  const report = summary.stores[0].report!;
  assert.deepEqual(report.pc, report.tablet);
  assert(Object.values(report.diff).every(n => n === 0));
  assert.doesNotMatch(JSON.stringify(summary), /proof|storeId|orderId|channelNo|productOrder|signed/i);
  assert.equal(summary.stores[1].report?.tablet.items, 0);
});

test("Track claim state separately from sales, money and order structure", () => {
  const { job, body, page } = approve();
  job.grant(body, () => "form");
  job.page({ ...page, items: [{ order: row().order, productOrder: { ...row().productOrder, claimStatus: "CANCEL_REQUEST" } }], hasNext: true });
  assert.throws(() => job.page(page));
  job.page({ ...page, page: 2, items: [row("124")] });
  const diff = job.summary().stores[0].report!.diff;
  assert.equal(diff.tabletOnly, 1);
  assert.equal(diff.excluded, 1);
  assert.equal(diff.amount, 0);
  assert.equal(diff.state, 1);
  const d = compare([pcLine(pc)], [pcLine({ ...pc, paymentCommission: 0, quantity: 5, productPaymentAmount: 105 })]).diff;
  assert.equal(d.amount, 1);
  assert.equal(d.commission, 1);
  assert.equal(d.quantity, 1);
  job.dispose();
  assert.throws(() => job.grant({ ...body, storeId: other.storeId }, () => "form"));
});

test("No preview on a writer or with invalid server credentials", () => {
  const saved = process.env;
  try {
    process.env = { SMARTSTORE_TABLET_CHECK_ENABLED: "true", SMARTSTORE_READ: "true",
      SMARTSTORE_TABLET_DEVICE_SHA256: randomBytes(32).toString("hex"), SMARTSTORE_TABLET_ORIGIN: "https://fixture.invalid",
      SMARTSTORE_TABLET_PREVIEW_ENABLED: "true", SMARTSTORE_DATABASE_USER: "smartstore_writer" };
    assert.equal(previewEnabled(), false);
    process.env.SMARTSTORE_DATABASE_USER = "smartstore_reader";
    assert.equal(previewEnabled(), true);
    assert.throws(() => tabletTargets());
    process.env.SMARTSTORE_WRITE_ENABLED = "true";
    assert.equal(previewEnabled(), false);
  } finally { process.env = saved; }
});
