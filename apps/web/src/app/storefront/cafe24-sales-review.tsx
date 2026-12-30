"use client";

import Link from "next/link";
import { useEffect, useMemo, useState } from "react";
import { RefreshCw, Save } from "lucide-react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { readMessage, salesRead } from "../sales/sales-read";
import { apiPost, rangeQuery } from "@/lib/api";
import type { DateRange } from "@/lib/date-range";
import { koreaTodayDateInput } from "@/lib/korea-date";
import { storefrontError } from "@/lib/storefront-display";
import { DataTable } from "@/components/data-table";
import { useCan } from "@/features/auth/use-auth";
import {
  type Cafe24CouponAuditResponse,
  type Cafe24CouponAuditRow,
  type CouponAuditCategory,
  couponAuditCategory,
  couponAuditLabel,
  couponProductLabel,
  couponScopeLabel
} from "@/lib/cafe24-coupon";
import {
  type SalesProductPerformance, type SalesProductRow, type SalesProductTotals,
  refreshDailyResults, salesPeriod, salesRangeError
} from "../sales/daily-results";
import { ResultStatus, useSavedResults } from "../sales/result-status";
import { money, number, SalesExport, SalesProductTable, SalesSummary, toFiniteNumber } from "../sales/product-report";

type CouponAuditFilter = "ATTENTION" | CouponAuditCategory | "ALL";

type Cafe24UnmatchedLine = {
  id: string;
  orderDate?: string | null;
  orderNo: string;
  productNo: string;
  productName: string;
  optionName: string;
  optionValue?: string | null;
  quantity: number;
};

type Rematch = { scannedCount: number; matchedCount: number; stillUnmatchedCount: number; ambiguousCount: number };

export default function Cafe24SalesReview({ range }: { range: DateRange }) {
  const error = salesRangeError(range) ?? (range.to > koreaTodayDateInput()
    ? "판매 점검과 저장은 오늘까지 가능합니다. 상단에서 기간을 다시 선택하세요."
    : null);
  return error ? <div role="alert">{error}</div> : <ReviewPeriod key={rangeQuery(range)} range={range} />;
}

function ReviewPeriod({ range }: { range: DateRange }) {
  const canManageMappings = useCan("mappings.manage");
  const canSave = useCan("imports.manage");
  const saved = useSavedResults(range);
  const queryClient = useQueryClient();
  const [couponAuditFilter, setCouponAuditFilter] = useState<CouponAuditFilter>("ATTENTION");
  const query = rangeQuery(range);
  const performance = useQuery({
    refetchOnWindowFocus: false,
    queryKey: ["sales-product-performance", range],
    ...salesRead<SalesProductPerformance>(`/sales/product-performance?${query}`)
  });
  const couponMatches = useQuery({
    refetchOnWindowFocus: false,
    queryKey: ["sales-cafe24-coupon-matches", range],
    ...salesRead<Cafe24CouponAuditResponse>(`/sales/cafe24/coupon-matches?${query}`)
  });
  const unmatched = useQuery({
    refetchOnWindowFocus: false,
    queryKey: ["sales-cafe24-unmatched", range],
    // Start this independent detail read after either primary read settles.
    enabled: performance.isFetched || couponMatches.isFetched,
    ...salesRead<Cafe24UnmatchedLine[]>(`/sales/cafe24/unmatched?${query}&take=500`)
  });
  const refresh = useMutation({
    mutationFn: () => refreshDailyResults(range),
    onSettled: () => queryClient.invalidateQueries({ queryKey: ["sales-daily-results"] })
  });
  const rematch = useMutation({
    mutationFn: () => apiPost<Rematch>(`/sales/cafe24/rematch?${query}`, {}),
    onSuccess: () => {
      if (canSave) refresh.mutate();
      return queryClient.invalidateQueries({
        predicate: item => ["storefront-summary", "sales-product-performance", "daily-report-sales-product-performance",
          "sales-cafe24-unmatched", "sales-cafe24-coupon-matches", "unmatched"].includes(String(item.queryKey[0]))
      });
    }
  });
  const busy = refresh.isPending || rematch.isPending;

  const reads = [
    { label: "제품별 성과", result: performance },
    { label: "카페24 미매칭 주문", result: unmatched },
    { label: "쿠폰 계산 점검", result: couponMatches }
  ];
  const fetching = reads.some(({ result }) => result.isFetching);
  const [delayed, setDelayed] = useState(false);
  useEffect(() => {
    setDelayed(false);
    if (!fetching) return;
    const timer = window.setTimeout(() => setDelayed(true), 5000);
    return () => window.clearTimeout(timer);
  }, [fetching, query]);

  const summary = performance.data?.summary;
  const productRows = useMemo(() => (performance.data?.rows ?? []).filter(hasSalesOrAdActivity), [performance.data?.rows]);
  const productTotals = useMemo(() => summarizeSalesRows(productRows), [productRows]);
  const couponMatchRows = useMemo(
    () => filterCouponAuditRows(couponMatches.data?.rows ?? [], couponAuditFilter),
    [couponAuditFilter, couponMatches.data?.rows]
  );

  return (
    <section aria-label="카페24 판매 원본 점검">
      <div className="collection-section-heading">
        <h2>카페24 판매 원본 · {salesPeriod(range)}</h2>
        <div className="toolbar">
          <Link className="button" href={`/sales?${query}`}>저장 결과 보기</Link>
          <button className="button" type="button" disabled={fetching || busy}
            onClick={() => reads.forEach(({ result }) => void result.refetch())}>
            <RefreshCw size={15} /> 원본 다시 조회
          </button>
          {summary && <SalesExport rows={productRows} summary={summary} totals={productTotals}
            range={range} disabled={performance.isFetching || performance.isError || busy} />}
          {canManageMappings && <>
            <Link className="button" href={`/mappings?${query}`}>상품 매핑·쿠폰 설정</Link>
            <button className="button" type="button" onClick={() => rematch.mutate()} disabled={busy}>
              <RefreshCw size={15} />{rematch.isPending ? "매칭 중…" : "다시 매칭"}
            </button>
          </>}
          {canSave && <button className="button primary" type="button" onClick={() => refresh.mutate()}
            disabled={busy || saved.data?.days.some(day => day.status === "PENDING")}>
            <Save size={15} />{refresh.isPending ? "요청 중…" : "선택 기간 다시 계산·저장"}
          </button>}
        </div>
      </div>
      <p className="collection-note">
        현재 원본에서 계산한 값입니다. 상품 규칙을 바꿨다면 다시 매칭하세요.
        {canSave && canManageMappings ? " 매칭이 끝나면 일별 저장을 자동 요청합니다." : null}
        {!canSave ? " 일별 결과를 저장하려면 가져오기 관리 권한이 필요합니다." : null}
      </p>
      {rematch.isError && <p role="alert" className="collection-inline-message">
        {storefrontError(rematch.error, "매칭 완료를 확인하지 못했습니다. 원본을 다시 조회하세요.")}</p>}
      {rematch.data && <p role="status">다시 매칭 완료 · {number(rematch.data.scannedCount)}행 중 일치 {number(rematch.data.matchedCount)}행,
        미일치 {number(rematch.data.stillUnmatchedCount)}행, 규칙 중복 {number(rematch.data.ambiguousCount)}행</p>}
      {refresh.isError && <p role="alert" className="collection-inline-message">
        {storefrontError(refresh.error, "저장 요청을 확인하지 못했습니다. 저장 상태를 확인한 후 다시 시도하세요.")}</p>}
      {refresh.isSuccess && <p role="status">{refresh.data.queued
        ? `${refresh.data.queued}일분의 저장을 요청했습니다. 아래에서 진행 상태를 확인하세요.`
        : "새로 요청된 작업이 없습니다. 아래에서 수집 및 저장 상태를 확인하세요."}</p>}
      <div aria-label="일별 저장 현황" role="region">
        <ResultStatus query={saved} />
      </div>
      <div aria-live="polite">
        {reads.map(({ label, result }) => {
          const message = readMessage(result, delayed);
          if (!message) return null;
          const failed = result.isError && result.fetchStatus === "idle";
          return (
            <div className="toolbar" key={label} role={failed ? "alert" : "status"}>
              <strong>{label}</strong>
              <span>{message}</span>
              {failed ? (
                <button type="button" className="button" onClick={() => void result.refetch()}>
                  <RefreshCw size={14} /> 다시 조회
                </button>
              ) : null}
            </div>
          );
        })}
      </div>

      {summary && <>
        <SalesSummary summary={summary} />
        <div className="panel" style={{ marginTop: 12 }}>
          <h2>제품별 성과 · 현재 원본</h2>
          <SalesProductTable rows={productRows} totals={productTotals} summary={summary} />
        </div>
      </>}
      <div className="panel" style={{ marginTop: 12 }}>
        <h2>카페24 미매칭 주문</h2>
        {unmatched.data?.length === 500 && <p className="muted">
          {summary && summary.salesUnmatchedCount > 500 ? `전체 ${number(summary.salesUnmatchedCount)}행 중 ` : ""}
          최근 500행까지 표시합니다. 더 보려면 조회 기간을 줄여 주세요.
        </p>}
        <DataTable<Cafe24UnmatchedLine>
          rows={unmatched.data ?? []}
          getRowKey={row => row.id}
          empty={readMessage(unmatched, delayed) ?? "데이터가 없습니다."}
          columns={[
            { key: "date", header: "일자", render: (row) => String(row.orderDate ?? "").slice(0, 10) || "-" },
            { key: "order", header: "주문번호", render: (row) => row.orderNo },
            { key: "productNo", header: "상품번호", render: (row) => row.productNo },
            { key: "name", header: "상품명", render: (row) => row.productName },
            { key: "option", header: "옵션명 (원본)", render: (row) => row.optionValue ?? "원본 옵션값 미확보" },
            { key: "qty", header: "수량", render: (row) => number(row.quantity) }
          ]}
        />
      </div>

      <div className="panel" style={{ marginTop: 12 }}>
        <div className="toolbar" style={{ justifyContent: "space-between", marginBottom: 12 }}>
          <div>
            <h2 style={{ marginBottom: 4 }}>쿠폰 계산 점검</h2>
            <p className="muted">내부 규칙으로 쿠폰 차감을 유추합니다. 금액 일치는 실제 쿠폰 정답을 뜻하지 않습니다.</p>
          </div>
          <select
            aria-label="쿠폰 계산 점검 상태"
            className="select"
            onChange={(event) => setCouponAuditFilter(event.target.value as CouponAuditFilter)}
            value={couponAuditFilter}
          >
            <option value="ATTENTION">점검 필요 (추정 + 미적용 + 미확정)</option>
            <option value="ESTIMATED">추정</option>
            <option value="UNMATCHED">미적용</option>
            <option value="UNKNOWN">표시 미확정</option>
            <option value="EXACT">내부 규칙 금액 일치</option>
            <option value="ALL">전체</option>
          </select>
        </div>
        <DataTable<Cafe24CouponAuditRow>
          rows={couponMatchRows}
          empty={readMessage(couponMatches, delayed) ?? "조건에 맞는 쿠폰 주문이 없습니다."}
          getRowKey={(row, index) => `${row.orderDate}-${row.orderNo}-${index}`}
          columns={[
            { key: "date", header: "주문일", render: (row) => String(row.orderDate ?? "").slice(0, 10) || "-" },
            { key: "order", header: "주문번호", render: (row) => row.orderNo },
            { key: "products", header: "포함 상품", render: (row) => couponProductLabel(row) },
            { key: "payment", header: "결제수단", render: (row) => row.paymentMethod || "-" },
            { key: "orderTotal", header: "총 주문금액", render: (row) => money(row.totalOrderKrw) },
            { key: "paidTotal", header: "총 결제금액", render: (row) => money(row.totalPaidKrw) },
            { key: "gap", header: "관측 차이", render: (row) => money(row.observedGapKrw) },
            {
              key: "rule",
              header: "선택 쿠폰",
              render: (row) => row.selectedRuleName
                ? `${row.selectedRuleName} · ${couponScopeLabel(row.selectedScope)}`
                : "-"
            },
            { key: "deduction", header: "쿠폰 차감", render: (row) => money(row.couponDeductionKrw) },
            { key: "residual", header: "무시 잔여", render: (row) => money(row.ignoredResidualKrw) },
            { key: "status", header: "상태", render: (row) => <CouponAuditBadge row={row} /> },
            { key: "warnings", header: "경고 코드", render: (row) => row.warningCodes.join(", ") || "-" }
          ]}
        />
      </div>
    </section>
  );
}

function summarizeSalesRows(rows: SalesProductRow[]): SalesProductTotals {
  const quantity = nullableSumRows(rows, (row) => row.quantity);
  const revenueKrw = nullableSumRows(rows, (row) => row.revenueKrw);
  const adSpendKrw = nullableSumRows(rows, (row) => row.adSpendKrw);
  const totalCostKrw = nullableSumRows(rows, (row) => row.totalCostKrw);
  const marginBeforeCouponKrw = nullableSumRows(rows, (row) => row.marginBeforeCouponKrw);
  const marginKrw = nullableSumRows(rows, (row) => row.marginKrw);

  return {
    quantity,
    revenueKrw,
    couponDeductionKrw: nullableSumRows(rows, (row) => row.couponDeductionKrw),
    adSpendKrw,
    totalCostKrw,
    marginBeforeCouponKrw,
    marginKrw,
    roas: divideOrNull(revenueKrw, adSpendKrw),
    cpaKrw: divideOrNull(adSpendKrw, quantity)
  };
}

function hasSalesOrAdActivity(row: SalesProductRow) {
  return (
    hasNonZeroNumber(row.quantity) ||
    hasNonZeroNumber(row.revenueKrw) ||
    hasNonZeroNumber(row.totalPaidKrw) ||
    hasNonZeroNumber(row.adSpendUsd) ||
    hasNonZeroNumber(row.adSpendKrw) ||
    hasNonZeroNumber(row.couponDeductionKrw) ||
    hasNonZeroNumber(row.couponUnmatchedOrderCount) ||
    hasNonZeroNumber(row.couponUnknownOrderCount)
  );
}

function nullableSumRows(rows: SalesProductRow[], selector: (row: SalesProductRow) => number | null | undefined) {
  let total = 0;
  for (const row of rows) {
    const value = toFiniteNumber(selector(row));
    if (value === null) {
      return null;
    }
    total += value;
  }
  return total;
}

function filterCouponAuditRows(rows: Cafe24CouponAuditRow[], filter: CouponAuditFilter) {
  if (filter === "ALL") {
    return rows;
  }
  if (filter === "ATTENTION") {
    return rows.filter((row) => couponAuditCategory(row) !== "EXACT");
  }
  return rows.filter((row) => couponAuditCategory(row) === filter);
}

function CouponAuditBadge({ row }: { row: Cafe24CouponAuditRow }) {
  const category = couponAuditCategory(row);
  const className =
    category === "EXACT" ? "badge scale" :
      category === "ESTIMATED" ? "badge watch" :
        "badge stop_candidate";
  return <span className={className}>{couponAuditLabel(row)}</span>;
}

function divideOrNull(numerator: number | null, denominator: number | null) {
  const parsedNumerator = toFiniteNumber(numerator);
  const parsedDenominator = toFiniteNumber(denominator);
  if (parsedNumerator === null || parsedDenominator === null || parsedDenominator === 0) {
    return null;
  }
  return parsedNumerator / parsedDenominator;
}

function hasNonZeroNumber(value: unknown) {
  const parsed = toFiniteNumber(value);
  return parsed !== null && Math.abs(parsed) > 0;
}
