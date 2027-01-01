import assert from "node:assert/strict";
import { test } from "node:test";
import ExcelJS from "exceljs";
import { buildProfitWorkbook, profitFileName } from "./profit-xlsx";
import { totalProfit, type Report, type Row, type Summary } from "./profit-report";

const date = "2026-04-02";
const unit = (name: string, quantity: number, ads: number, net: number | null): Row => ({
  date, canonicalSalesUnitId: name, displayName: name, totalQuantity: quantity,
  totalProductRevenue: 200 * quantity, vatAmount: 20 * quantity, totalFeeCost: 10 * quantity,
  totalUnitCost: 70 * quantity, totalOtherCost: 0, totalAdCost: ads, estimatedNetProfit: net,
  profitStatus: net === null ? "INCOMPLETE_COST" : "COMPLETE",
});
const summary: Summary = {
  date, totalProductRevenue: 1800, totalAdCost: 150, estimatedNetProfit: 400, profitStatus: "COMPLETE",
  totalVatAdjustedRevenue: 1620, roughProfit: 900, estimatedDeliveryBaseCost: 3500,
  customerPaidDeliveryFee: 3550, totalVatAmount: 180, deliveryMargin: 50, fakePurchaseAmount: 75,
  excludedIntentionalUnmappedAdCost: 0,
};
const report: Report = {
  items: [
    { ...unit("묶음", 5, 100, 400), isGroup: true, childRows: [unit("가", 2, 40, 160), unit("나", 3, 60, 240)] },
    unit("단품", 4, 20, -20), { ...unit("스토어", 99, 30, -30), isStoreLevel: true },
  ],
  summaries: [summary], missingDates: [], latestAt: null,
  unmapped: { orderCount: 0, orderAmount: 0, adCount: 0, adAmount: 0 },
};

async function read(data: Report) {
  const book = new ExcelJS.Workbook();
  await book.xlsx.load(new Uint8Array(buildProfitWorkbook(data)).buffer);
  assert.deepEqual(book.worksheets.map(sheet => sheet.name), ["DailyProfitRows"]);
  const sheet = book.worksheets[0];
  return (ref: string) => sheet.getCell(ref).value ?? "";
}

test("PC row layout, group details, store ads and quantity-weighted totals", async () => {
  const cell = await read(report);
  assert.deepEqual(["A1", "B1", "C1", "D1", "A2", "A3"].map(cell), ["전체 광고비", 150, "전체 판매수", 9, "", "일자"]);
  assert.deepEqual(["B4", "C4", "C5", "C6", "G5", "L5", "G8", "L8"].map(cell),
    ["[그룹단위]묶음", "", 2, 3, "", "", 30, ""]);
  assert.deepEqual(["D7", "I7", "J7", "L7"].map(cell), [200, 100, 0.5, -20]);
  assert.deepEqual(["N4", "O4", "P4", "P5", "N7"].map(cell), [75, 50, totalProfit([summary], []), "", ""]);
  assert.deepEqual(Array.from("ABCDEFGHIJKL", col => cell(col + "9")),
    ["합계", "단가: 수량 가중평균", 9, "", 1800, 180, 150, 90, 100, "", 630, 380]);
});

test("store-only days are included, incomplete costs and missing days stay explicit", async () => {
  const cell = await read({ ...report, missingDates: ["2026-04-01"], items: [unit("=1+2", 1, 0, null)],
    summaries: [{ ...summary, profitStatus: "INCOMPLETE_COST", estimatedNetProfit: null },
      { ...summary, date: "2026-04-03", fakePurchaseAmount: 430 }] });
  assert.match(String(cell("A2")), /2026-04-01/);
  assert.deepEqual(["B4", "I4", "J4", "L4", "P4"].map(cell), ["'=1+2", "", "", "", ""]);
  assert.deepEqual(["B5", "N5", "P5", "A6", "I6", "L6"].map(cell), ["스토어 합계", 430, -30, "부분 합계", "", ""]);
  assert.throws(() => buildProfitWorkbook({ ...report, summaries: [] }));
});

test("downloads use the PC end-date convention and a safe store name", () => {
  assert.equal(profitFileName("파티마스토어", date, false), "260402_파티마스토어_성과.xlsx");
  assert.equal(profitFileName("테스트/스토어", date, true), "260402_테스트_스토어_부분성과.xlsx");
});
