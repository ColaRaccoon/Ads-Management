import "reflect-metadata";
import { test } from "node:test";
import assert from "node:assert/strict";
import { BadRequestException } from "@nestjs/common";
import ExcelJS from "exceljs";
import { hostedUploadEnabled, smartstoreFlags } from "./access";
import { createSmartstoreDomain } from "./domain";
import { AD_UPLOAD_REQUIRED_HEADERS } from "./domain/ads.service";
import { createEmptyDatabase } from "./domain/helpers";
import { parseAdUploadFileName } from "./domain/shared/ad-upload";
import { safeFailure } from "./runtime";

test("hosted ad imports require explicit opt-in without enabling the general writer", () => {
  const env = {
    SMARTSTORE_READ: "true", SMARTSTORE_DATABASE_USER: "smartstore_reader",
    SMARTSTORE_WRITE_ENABLED: "false", SMARTSTORE_UPLOAD_ENABLED: "true",
    SMARTSTORE_TABLET_DB_KEY: "fixture", SMARTSTORE_TABLET_DB_VAULT: "fixture",
    SMARTSTORE_SYNC_ENABLED: "true", SMARTSTORE_SYNC_ALL_ENABLED: "true",
    SMARTSTORE_MAPPING_ENABLED: "true", SMARTSTORE_RECALCULATE_ENABLED: "true",
  };
  assert.deepEqual(smartstoreFlags(env), {
    enabled: true, upload: true, sync: false, syncAll: false, mapping: false, recalculate: false,
  });
  for (const key of ["READ", "DATABASE_USER", "WRITE_ENABLED", "UPLOAD_ENABLED", "TABLET_DB_KEY", "TABLET_DB_VAULT"]) {
    assert.equal(smartstoreFlags({ ...env, ["SMARTSTORE_" + key]: undefined }).upload, false, key);
  }
  assert.equal(smartstoreFlags({ ...env, SMARTSTORE_WRITE_ENABLED: "true" }).upload, false);
  const legacy = { ...env, SMARTSTORE_DATABASE_USER: "smartstore_writer", SMARTSTORE_WRITE_ENABLED: "true" };
  assert.equal(hostedUploadEnabled(legacy), false);
  assert.equal(smartstoreFlags(legacy).upload, true);
});

test("only real calendar dates and the two named stores are accepted", () => {
  for (const store of ["인피니티", "파티마"]) {
    for (const suffix of ["", "메인", "서브"]) {
      assert.deepEqual(parseAdUploadFileName(("240229_" + store + suffix + ".XLSX").normalize("NFD")),
        { storeName: store + "스토어", reportDate: "2024-02-29" });
    }
  }
  for (const name of ["260229_파티마.xlsx", "261031_다른몰.xlsx", "261031_인피니티.xlsx.exe", "../261031_파티마.xlsx"]) {
    assert.equal(parseAdUploadFileName(name), null);
  }
});

async function report(name: string, id: string, weekday = "토요일") {
  const book = new ExcelJS.Workbook();
  book.addWorksheet("광고").addRows([AD_UPLOAD_REQUIRED_HEADERS, [id, "상품", 300, 10, 2, 1, 400], ["", weekday]]);
  const buffer = Buffer.from(await book.xlsx.writeBuffer());
  return { buffer, size: buffer.length, originalname: Buffer.from(name).toString("latin1") } as Express.Multer.File;
}

test("mixed XLSX files are validated before any write and summarized once per store", async t => {
  const domain = createSmartstoreDomain({
    actorId: "admin", connectionString: "postgresql://test@localhost/test",
    assertWrite: async () => { throw new Error("Unexpected DB connection"); },
  });
  t.after(() => domain.close());
  const db = createEmptyDatabase();
  db.stores = ["인피니티스토어", "파티마스토어"].map((name, i) =>
    ({ id: String(i), name, isActive: true } as typeof db.stores[number]));
  t.mock.method(domain.database, "getSnapshot", () => db);
  const tx = t.mock.method(domain.database, "withAdTransaction", (run: () => Promise<unknown>) => run());
  const commit = t.mock.method(domain.database, "commitAdUploadBatchCommitted",
    ({ build }: { build: (draft: typeof db) => { result: unknown } }) => build(structuredClone(db)).result);
  const refresh = t.mock.method(domain.summaries, "recalculateStoreDateList", async () => ({}));
  const first = await report("261031_인피니티.xlsx", "same");
  const main = await report("261031_파티마메인.xlsx", "same");
  const sub = await report("261031_파티마서브.xlsx", "sub");
  const otherDate = await report("261030_인피니티.xlsx", "same", "금요일");
  await assert.rejects(domain.ads.uploadBatch([first, await report("261031_파티마.xlsx", "other", "금요일")]),
    (error: unknown) => {
      assert.match(safeFailure(error, "upload").message, /261031_파티마.xlsx.*요일/);
      return true;
    });
  assert.equal(tx.mock.callCount(), 0);
  assert.equal(commit.mock.callCount(), 0);
  const { data } = await domain.ads.uploadBatch([first, main, sub, otherDate]);
  assert.deepEqual(data.items.map(r => [r.storeId, r.reportDate]), [
    ["0", "2026-10-31"], ["1", "2026-10-31"], ["1", "2026-10-31"], ["0", "2026-10-30"],
  ]);
  assert.equal(commit.mock.callCount(), 1);
  assert.equal(refresh.mock.callCount(), 2);
  await assert.rejects(domain.ads.uploadBatch([main, await report("261031_파티마서브.xlsx", "same")]), BadRequestException);
  assert.equal(refresh.mock.callCount(), 2);
  refresh.mock.mockImplementationOnce(async () => { throw new Error("summary failed"); });
  await assert.rejects(domain.ads.uploadBatch([first]), /summary failed/);
});

test("validation feedback never echoes an untrusted name, campaign identifier or workbook value", () => {
  const error = new BadRequestException({
    fileName: "not-a-report.xlsx", message: "private campaign",
    errors: [{ reason: "AD_UPLOAD_DUPLICATE_WITH_ACTIVE_UPLOAD" }],
  });
  const result = safeFailure(error, "upload");
  assert.match(result.message, /중복/);
  assert.doesNotMatch(result.message, /private|not-a-report/);
  assert.equal(result.getStatus(), 400);
});
