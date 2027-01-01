import { test } from "node:test";
import assert from "node:assert/strict";
import { autoTarget, confirmedResults, uploadBatches, uploadIssue } from "./upload-plan";

const file = (name: string) => new File(["sample"], name);

test("automatic upload sends one mixed batch with no store or date override", () => {
  const files = [
    file("261201_인피니티.xlsx"), file("261202_파티마메인.XLSX"), file("261202_파티마서브.xlsx".normalize("NFD")),
  ];
  assert.deepEqual(files.map(autoTarget), [
    { reportDate: "2026-12-01", storeName: "인피니티스토어" },
    { reportDate: "2026-12-02", storeName: "파티마스토어" },
    { reportDate: "2026-12-02", storeName: "파티마스토어" },
  ]);
  const batches = uploadBatches(files);
  assert.equal(batches.length, 1);
  assert.deepEqual([...batches[0].body.keys()], ["files", "files", "files"]);
  const results = files.map(f => ({ fileName: f.name.normalize("NFC"), success: true }));
  assert.deepEqual(confirmedResults(files, [...results].reverse()), results);
  assert.throws(() => confirmedResults(files, results.slice(1)));
});

test("invalid automatic inputs block the batch, while manual uploads can specify another filename", () => {
  const valid = file("240229_파티마.xlsx");
  assert.equal(uploadIssue([valid]), "");
  assert.match(uploadIssue([valid, file("2026-12-31_판매성과.xlsx")]), /판매성과.*취소/);
  for (const name of ["260229_파티마.xlsx", "261201_기타.xlsx", "240229_파티마.XLSX", "261201_파티마.xls"]) {
    assert.ok(uploadIssue([valid, file(name)]));
  }
  assert.ok(uploadIssue(Array(101).fill(valid)));
  assert.ok(uploadIssue([{ name: valid.name, size: 0 }]));
  assert.ok(uploadIssue([{ name: valid.name, size: 10 * 1024 * 1024 + 1 }]));
  const files = Array.from({ length: 11 }, (_, i) => file(i + ".xlsx"));
  const parts = uploadBatches(files, { storeId: "s1", reportDate: "2026-12-02" });
  assert.deepEqual(parts.map(p => p.body.getAll("files").length), [10, 1]);
  assert.equal(parts[0].body.get("storeId"), "s1");
  assert.equal(parts[1].body.get("reportDate"), "2026-12-02");
});
