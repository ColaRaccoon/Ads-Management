import { buildXlsxWorkbook, downloadXlsx, type XlsxCell, type XlsxRow } from "../../lib/xlsx";
import { totalProfit, type Report, type Row } from "./profit-report";

const headers = [
  "일자", "판매단위명", "수량", "판매가", "상품 매출", "VAT", "광고비", "수수료",
  "상품당 고정비용", "상품당 고정비 마진률", "원가", "제품별 순이익", "",
  "스토어 가구매값", "스토어 배송마진", "스토어 전체 순이익",
];
const widths = [16, 42, 14, 15, 17, 15, 16, 15, 21, 26, 16, 18, 4, 20, 20, 23];

// The PC workbook rounds the unit prices to two decimals before computing the margin.
const round = (value: number) => Math.round((value + Number.EPSILON) * 100) / 100;
const fixed = (row: Row) => row.totalFeeCost + row.vatAmount + row.totalUnitCost + row.totalOtherCost;
type Value = string | number | null;

function cells(values: Value[], total = false): XlsxCell[] {
  return values.map((value, index) => ({
    value: value ?? "",
    style: typeof value !== "number" ? "Text" : index === 9 ? "Percent1" : "Number",
    ...(total && { bold: true, fill: "REPORT_TOTAL" as const }),
  }));
}

function unitRow(row: Row, child: boolean, daily: Value[]): XlsxRow {
  const store = row.isStoreLevel;
  const single = !store && !row.isGroup && row.totalQuantity > 0;
  const price = single ? round(row.totalProductRevenue / row.totalQuantity) : null;
  const cost = single && row.estimatedNetProfit != null ? round(fixed(row) / row.totalQuantity) : null;
  const result = cells([
    row.date, (row.isGroup ? "[그룹단위]" : "") + row.displayName, store || row.isGroup ? null : row.totalQuantity,
    price, store ? null : row.totalProductRevenue, store ? null : row.vatAmount,
    child ? null : row.totalAdCost, store ? null : row.totalFeeCost, cost,
    price && price > 0 && cost !== null ? (price - cost) / price : null,
    store ? null : row.totalUnitCost, child || store ? null : row.estimatedNetProfit, "", ...daily,
  ]);
  result[1].wrapText = true;
  if (child) result[1].indent = 1;
  if (row.isGroup) result[1].bold = true;
  return { cells: result };
}

export function profitFileName(storeName: string, dateTo: string, partial: boolean) {
  const name = storeName.trim().replace(/[\\/:*?"<>|\u0000-\u001f]/g, "_").replace(/\s+/g, " ") || "스마트스토어";
  return dateTo.replaceAll("-", "").slice(2) + "_" + name + (partial ? "_부분성과.xlsx" : "_성과.xlsx");
}

export function buildProfitWorkbook(report: Report) {
  const { items, summaries, missingDates } = report;
  if (!summaries.length) throw new Error("No saved days");
  const byDay = new Map<string, Row[]>();
  // Only top-level rows own totals. Children are already included in the parent.
  for (const row of items) {
    const group = byDay.get(row.date) ?? [];
    group.push(row);
    byDay.set(row.date, group);
  }
  const products = items.filter(row => !row.isStoreLevel);
  const sum = (value: (row: Row) => number) => products.reduce((n, row) => n + value(row), 0);
  const quantity = sum(row => row.totalQuantity);
  const ads = items.reduce((n, row) => n + row.totalAdCost, 0);
  const complete = products.every(row => row.estimatedNetProfit != null);
  const partial = missingDates.length > 0;
  const rows: XlsxRow[] = [
    { cells: cells(["전체 광고비", ads, "전체 판매수", quantity], true), height: 23 },
    partial ? { cells: [{ value: "부분 집계 · 누락일 " + missingDates.join(", "), wrapText: true,
      fill: "GROUP_SAND" }], height: 20 * Math.ceil((missingDates.length + 1) / 12) } : { cells: [] },
    { cells: headers.map(value => ({ value, style: "Header", fill: "REPORT_HEADER", fontTone: "INVERSE" })), height: 24 },
  ];
  for (const day of summaries) {
    const daily = [day.fakePurchaseAmount, day.deliveryMargin, totalProfit([day], [])];
    const units = byDay.get(day.date);
    if (!units?.length) rows.push({ cells: cells([day.date, "스토어 합계", ...Array(11).fill(""), ...daily]) });
    units?.forEach((row, index) => {
      rows.push(unitRow(row, false, index === 0 ? daily : ["", "", ""]));
      for (const child of row.childRows ?? []) rows.push(unitRow(child, true, ["", "", ""]));
    });
  }
  rows.push({ cells: cells([
    partial ? "부분 합계" : "합계", "단가: 수량 가중평균", quantity, "", sum(row => row.totalProductRevenue),
    sum(row => row.vatAmount), ads, sum(row => row.totalFeeCost), complete && quantity > 0 ? round(sum(fixed) / quantity) : "",
    "", sum(row => row.totalUnitCost), complete ? sum(row => row.estimatedNetProfit!) : "",
  ], true), height: 23 });
  return buildXlsxWorkbook({
    sheetName: "DailyProfitRows", columns: widths.map(width => ({ width })), rows,
    freezeRow: 3, freezeColumn: 2,
    merges: partial ? [{ fromRow: 2, toRow: 2, fromColumn: 1, toColumn: headers.length }] : [],
    print: { orientation: "landscape", repeatRows: { from: 1, to: 3 } },
  });
}

export function downloadProfitReport(storeName: string, dateTo: string, report: Report) {
  downloadXlsx(profitFileName(storeName, dateTo, !!report.missingDates.length), buildProfitWorkbook(report));
}
