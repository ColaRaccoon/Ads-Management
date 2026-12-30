"use client";

import { useState } from "react";
import { Download } from "lucide-react";
import { DataTable } from "@/components/data-table";
import type { XlsxCell } from "@/lib/xlsx";
import type { DateRange } from "@/lib/date-range";
import { type CouponAggregateStatus, couponAggregateLabel, salesExcelDataLastRow } from "@/lib/cafe24-coupon";
import type { SalesProductPerformance, SalesProductRow, SalesProductTotals } from "./daily-results";
import styles from "./sales.module.css";

const successSummaryStyle = {
  borderColor: "#a9d5c2",
  background: "#eef8f3",
  color: "#13744a"
} as const;

type ReportProps = SalesProductPerformance & { totals: SalesProductTotals };

export function SalesExport({ rows, totals, summary, range, disabled, notes }: ReportProps & {
  range: DateRange; disabled?: boolean; notes?: string[]
}) {
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const download = async () => {
    setFailed(false);
    setBusy(true);
    try {
      await downloadSalesExcel(rows, totals, summary, range, notes);
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
    }
  };
  return <>
    <button className="button" type="button" onClick={download} disabled={busy || disabled || rows.length === 0}>
      <Download size={15} />{busy ? "엑셀 준비 중" : "엑셀 출력"}
    </button>
    {failed && <span role="alert">엑셀을 만들지 못했습니다. 다시 시도하세요.</span>}
  </>;
}

export function SalesSummary({ summary }: Pick<SalesProductPerformance, "summary">) {
  const hasCouponWarning = summary.couponEstimatedOrderCount > 0 || summary.couponUnmatchedOrderCount > 0;
  return (
    <div className="warning-strip">
      <span>판매 행 {summary.salesLineCount}</span>
      <span>카페24 미매칭 {summary.salesUnmatchedCount}</span>
      <span>Meta 미매칭 {summary.adUnmatchedMetricCount}</span>
      <span>Meta 미매칭 광고비 {money(summary.adUnmatchedSpendKrw)}</span>
      <span>쿠폰 감지 주문 {number(summary.couponDetectedOrderCount)}</span>
      <span>쿠폰 적용 주문 {number(summary.couponAppliedOrderCount)}</span>
      <span>내부 규칙 금액 일치 {number(summary.couponExactOrderCount)}</span>
      <span style={hasCouponWarning ? undefined : successSummaryStyle}>추정 일치 {number(summary.couponEstimatedOrderCount)}</span>
      <span style={hasCouponWarning ? undefined : successSummaryStyle}>미적용 {number(summary.couponUnmatchedOrderCount)}</span>
      <span>쿠폰 표시 미확정 {number(summary.couponUnknownOrderCount)}</span>
      <span>총 쿠폰 차감 {money(summary.couponDeductionKrw)}</span>
      <span>무시 잔여 차이 {money(summary.couponIgnoredResidualKrw)}</span>
      {summary.couponMissingTotalOrderCount > 0 ? (
        <span>총 주문금액 누락 {number(summary.couponMissingTotalOrderCount)}건</span>
      ) : null}
    </div>
  );
}

export function SalesProductTable({ rows: productRows, totals: productTotals, summary }: ReportProps) {
  return (
    <DataTable<SalesProductRow>
      rows={productRows}
      getRowKey={row => row.productId}
      empty="상품에 매칭된 판매·광고 실적이 없습니다."
      footer={
        productRows.length > 0 ? (
          <tr>
            <td>합계</td>
            <td>{number(productTotals.quantity)}</td>
            <td>{money(productTotals.revenueKrw)}</td>
            <td>{money(productTotals.couponDeductionKrw)}</td>
            <td>{money(productTotals.adSpendKrw)}</td>
            <td>{money(productTotals.totalCostKrw)}</td>
            <td>{money(productTotals.marginBeforeCouponKrw)}</td>
            <td>{money(productTotals.marginKrw)}</td>
            <td>{ratio(productTotals.roas)}</td>
            <td>{money(productTotals.cpaKrw)}</td>
            <td>
              <details className={styles.coupon}>
                <summary>전체 내역</summary>
                {couponCountSummary(summary)}
              </details>
            </td>
          </tr>
        ) : undefined
      }
      columns={[
        { key: "product", header: "제품", render: (row) => row.product?.displayName ?? row.product?.name ?? row.productId },
        { key: "qty", header: "수량", render: (row) => number(row.quantity) },
        { key: "revenue", header: "매출", render: (row) => money(row.revenueKrw) },
        { key: "coupon", header: "쿠폰 차감", render: (row) => money(row.couponDeductionKrw) },
        { key: "ad", header: "광고비", render: (row) => money(row.adSpendKrw) },
        { key: "cost", header: "총비용", render: (row) => money(row.totalCostKrw) },
        { key: "marginBeforeCoupon", header: "쿠폰 적용 전 마진", render: (row) => money(row.marginBeforeCouponKrw) },
        { key: "margin", header: "최종 순마진", render: (row) => money(row.marginKrw) },
        { key: "roas", header: "광고수익률", render: (row) => ratio(row.roas) },
        { key: "cpa", header: "전환당 비용", render: (row) => money(row.cpaKrw) },
        {
          key: "couponStatus",
          header: "쿠폰 상태",
          render: (row) => (
            row.couponStatus === "NO_COUPON" ? <CouponAggregateBadge status={row.couponStatus} /> :
              <details className={styles.coupon}>
                <summary><CouponAggregateBadge status={row.couponStatus} /></summary>
                {couponCountSummary(row)}
              </details>
          )
        }
      ]}
    />
  );
}

async function downloadSalesExcel(
  rows: SalesProductRow[],
  totals: SalesProductTotals,
  summary: SalesProductPerformance["summary"] | undefined,
  range: DateRange,
  notes: string[] = []
) {
  const { buildXlsxWorkbook, downloadXlsx } = await import("@/lib/xlsx");
  const datePart = range.from === range.to ? range.from : `${range.from}~${range.to}`;
  const headerRowIndex = 10;
  const dataRows = rows.map(
    (row): XlsxCell[] => [
      { value: productLabel(row), style: "Text" },
      { value: toFiniteNumber(row.quantity), style: "Number" },
      { value: toFiniteNumber(row.revenueKrw), style: "Krw" },
      { value: toFiniteNumber(row.couponDeductionKrw), style: "Krw" },
      { value: toFiniteNumber(row.adSpendKrw), style: "Krw" },
      { value: toFiniteNumber(row.totalCostKrw), style: "Krw" },
      { value: toFiniteNumber(row.marginBeforeCouponKrw), style: "Krw" },
      { value: toFiniteNumber(row.marginKrw), style: "Krw" },
      { value: toFiniteNumber(row.roas), style: "Percent" },
      { value: toFiniteNumber(row.cpaKrw), style: "Krw" },
      { value: toFiniteNumber(row.couponExactOrderCount), style: "Number" },
      { value: toFiniteNumber(row.couponEstimatedOrderCount), style: "Number" },
      { value: toFiniteNumber(row.couponUnmatchedOrderCount), style: "Number" },
      { value: toFiniteNumber(row.couponUnknownOrderCount), style: "Number" }
    ]
  );
  const totalRow: XlsxCell[] = [
    { value: "합계", style: "TotalText" },
    { value: totals.quantity, style: "TotalNumber" },
    { value: totals.revenueKrw, style: "TotalKrw" },
    { value: totals.couponDeductionKrw, style: "TotalKrw" },
    { value: totals.adSpendKrw, style: "TotalKrw" },
    { value: totals.totalCostKrw, style: "TotalKrw" },
    { value: totals.marginBeforeCouponKrw, style: "TotalKrw" },
    { value: totals.marginKrw, style: "TotalKrw" },
    { value: totals.roas, style: "TotalPercent" },
    { value: totals.cpaKrw, style: "TotalKrw" },
    { value: summary?.couponExactOrderCount ?? 0, style: "TotalNumber" },
    { value: summary?.couponEstimatedOrderCount ?? 0, style: "TotalNumber" },
    { value: summary?.couponUnmatchedOrderCount ?? 0, style: "TotalNumber" },
    { value: summary?.couponUnknownOrderCount ?? 0, style: "TotalNumber" }
  ];
  const excelRows: XlsxCell[][] = [
    [
      { value: "조회 기간", style: "Header" },
      { value: datePart, style: "Text" },
      { value: "생성 시각", style: "Header" },
      { value: new Date().toLocaleString("ko-KR"), style: "Text" }
    ],
    [
      { value: "판매 행", style: "Header" },
      { value: summary?.salesLineCount ?? 0, style: "Number" },
      { value: "카페24 미매칭", style: "Header" },
      { value: summary?.salesUnmatchedCount ?? 0, style: "Number" }
    ],
    [
      { value: "Meta 미매칭", style: "Header" },
      { value: summary?.adUnmatchedMetricCount ?? 0, style: "Number" },
      { value: "Meta 미매칭 광고비", style: "Header" },
      { value: summary?.adUnmatchedSpendKrw, style: "Krw" }
    ],
    [
      { value: "쿠폰 감지 주문", style: "Header" },
      { value: summary?.couponDetectedOrderCount ?? 0, style: "Number" },
      { value: "쿠폰 적용 주문", style: "Header" },
      { value: summary?.couponAppliedOrderCount ?? 0, style: "Number" }
    ],
    [
      { value: "내부 규칙 금액 일치", style: "Header" },
      { value: summary?.couponExactOrderCount ?? 0, style: "Number" },
      { value: "추정 일치", style: "Header" },
      { value: summary?.couponEstimatedOrderCount ?? 0, style: "Number" }
    ],
    [
      { value: "미적용", style: "Header" },
      { value: summary?.couponUnmatchedOrderCount ?? 0, style: "Number" },
      { value: "표시 미확정", style: "Header" },
      { value: summary?.couponUnknownOrderCount ?? 0, style: "Number" }
    ],
    [
      { value: "무시 잔여 차이", style: "Header" },
      { value: summary?.couponIgnoredResidualKrw ?? 0, style: "Krw" },
      { value: "총 주문금액 누락", style: "Header" },
      { value: summary?.couponMissingTotalOrderCount ?? 0, style: "Number" }
    ],
    [
      { value: "총 쿠폰 차감", style: "Header" },
      { value: summary?.couponDeductionKrw ?? null, style: "Krw" }
    ],
    notes.length ? [{ value: "수집 주의", style: "Header" }, { value: notes.join(" "), style: "Text" }] : [],
    [
      { value: "제품", style: "Header" },
      { value: "수량", style: "Header" },
      { value: "매출", style: "Header" },
      { value: "쿠폰 차감", style: "Header" },
      { value: "광고비", style: "Header" },
      { value: "총비용", style: "Header" },
      { value: "쿠폰 적용 전 마진", style: "Header" },
      { value: "최종 순마진", style: "Header" },
      { value: "광고수익률", style: "Header" },
      { value: "전환당 비용", style: "Header" },
      { value: "규칙 일치 주문 수", style: "Header" },
      { value: "추정 주문 수", style: "Header" },
      { value: "미적용 주문 수", style: "Header" },
      { value: "표시 미확정 주문 수", style: "Header" }
    ],
    ...dataRows,
    totalRow
  ];
  const workbook = buildXlsxWorkbook({
    sheetName: "판매",
    columns: [
      { width: 28 },
      { width: 11 },
      { width: 15 },
      { width: 15 },
      { width: 15 },
      { width: 15 },
      { width: 19 },
      { width: 15 },
      { width: 13 },
      { width: 15 },
      { width: 13 },
      { width: 13 },
      { width: 15 },
      { width: 18 }
    ],
    rows: excelRows,
    freezeRow: headerRowIndex,
    autoFilter: { fromRow: headerRowIndex, toRow: salesExcelDataLastRow(excelRows.length) }
  });

  downloadXlsx(`${datePart}_판매성과.xlsx`, workbook);
}

function couponCountSummary(row: {
  couponExactOrderCount: number;
  couponEstimatedOrderCount: number;
  couponUnmatchedOrderCount: number;
  couponUnknownOrderCount: number;
}) {
  return `규칙 일치 ${number(row.couponExactOrderCount)} / 추정 ${number(row.couponEstimatedOrderCount)} / 미적용 ${number(row.couponUnmatchedOrderCount)} / 표시 미확정 ${number(row.couponUnknownOrderCount)}`;
}

function CouponAggregateBadge({ status }: { status: CouponAggregateStatus }) {
  const className =
    status === "EXACT" ? "badge scale" :
      status === "ESTIMATED" || status === "MIXED" ? "badge watch" :
        status === "UNMATCHED" || status === "UNKNOWN" ? "badge stop_candidate" :
          "badge keep";
  return <span className={className}>{couponAggregateLabel(status)}</span>;
}

export function toFiniteNumber(value: unknown) {
  if (value === null || value === undefined || value === "") {
    return null;
  }
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function productLabel(row: SalesProductRow) {
  return row.product?.displayName ?? row.product?.name ?? row.productId;
}

export function money(value: unknown) {
  const parsed = toFiniteNumber(value);
  return parsed === null ? "-" : `${Math.round(parsed).toLocaleString("ko-KR")}원`;
}

export function number(value: unknown) {
  const parsed = toFiniteNumber(value);
  return parsed === null ? "-" : parsed.toLocaleString("ko-KR");
}

export function ratio(value: unknown) {
  const parsed = toFiniteNumber(value);
  return parsed === null ? "-" : `${parsed.toFixed(2)}배`;
}
