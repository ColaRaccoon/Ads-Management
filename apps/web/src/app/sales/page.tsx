"use client";

import Link from "next/link";
import { useCallback, useEffect, useMemo } from "react";
import { ChevronLeft, ChevronRight, ClipboardCheck } from "lucide-react";
import { useQueryClient } from "@tanstack/react-query";
import { useCan } from "@/features/auth/use-auth";
import type { DateRange } from "@/lib/date-range";
import { koreaTodayDateInput } from "@/lib/korea-date";
import { useRange } from "@/lib/use-range";
import { dailyResultsQuery, moveSalesRange, salesPeriod, salesRangeError, salesReviewHref, salesSourceNotices } from "./daily-results";
import { ResultStatus, useSavedResults } from "./result-status";
import { money, number, ratio, SalesExport, SalesProductTable } from "./product-report";
import { salesArrowDirection, shiftedSalesSearch, sortSalesProducts } from "./saved-sales-view";
import styles from "./sales.module.css";

export default function SalesPage() {
  const range = useRange();
  const canRead = useCan("data.read");
  const error = salesRangeError(range);
  return <section className={`page ${styles.page}`}>
    {!canRead || error
      ? <div className="panel" role="alert">{canRead ? error : "데이터 조회 권한이 없습니다."}</div>
      : <SavedSales range={range} />}
  </section>;
}

function SavedSales({ range }: { range: DateRange }) {
  const query = useSavedResults(range);
  const client = useQueryClient();
  const report = query.data;
  const ready = report?.days.every(day => day.status === "READY");
  const single = range.from === range.to;
  const previous = useMemo(() => moveSalesRange(range, -1), [range]);
  const next = useMemo(() => moveSalesRange(range, 1), [range]);
  const canGoNext = next.to <= koreaTodayDateInput();

  // Warm adjacent saved days only. A multi-day report never fans out into daily requests.
  useEffect(() => {
    if (!single || !query.isSuccess) return;
    void client.prefetchQuery({ ...dailyResultsQuery(previous), retry: false });
    if (canGoNext) void client.prefetchQuery({ ...dailyResultsQuery(next), retry: false });
  }, [single, query.isSuccess, previous, next, canGoNext, client]);

  const move = useCallback((direction: -1 | 1) => {
    const search = shiftedSalesSearch(window.location.search, range, direction, koreaTodayDateInput());
    if (!search) return;
    window.history.pushState(null, "", search);
    window.dispatchEvent(new Event("rangechange"));
  }, [range]);

  useEffect(() => {
    const navigate = (event: KeyboardEvent) => {
      const direction = salesArrowDirection(event, document);
      if (!direction) return;
      event.preventDefault();
      move(direction);
    };
    window.addEventListener("keydown", navigate);
    return () => window.removeEventListener("keydown", navigate);
  }, [move]);

  const totals = report?.totals;
  const summary = report?.summary;
  const rows = useMemo(() => sortSalesProducts(report?.rows ?? []), [report?.rows]);
  const visible = report && totals && summary ? { totals, summary, rows } : null;
  return <>
    <div className="page-title">
      <h1>Cafe24 판매 / 상품 마진</h1>
      <div className="toolbar">
        <Link className="button" href={salesReviewHref(range)}>
          <ClipboardCheck size={15} /> 데이터 수동 수집에서 점검
        </Link>
        {visible && <SalesExport {...visible} range={range} disabled={query.isError || !ready}
          notes={salesSourceNotices(report?.days ?? [])} />}
      </div>
    </div>

    <div className={`panel ${styles.period}`}>
      <nav className={styles.navigation} aria-label="판매 조회 기간">
        <button className="icon-button" type="button" onClick={() => move(-1)}
          aria-keyshortcuts="ArrowLeft" aria-label={single ? "이전 날짜" : "이전 기간"} title={salesPeriod(previous)}>
          <ChevronLeft size={16} />
        </button>
        <strong aria-live="polite">{salesPeriod(range)}</strong>
        <button className="icon-button" type="button" onClick={() => move(1)} disabled={!canGoNext}
          aria-keyshortcuts="ArrowRight" aria-label={single ? "다음 날짜" : "다음 기간"} title={salesPeriod(next)}>
          <ChevronRight size={16} />
        </button>
        <span className={styles.shortcut}><kbd>←</kbd> <kbd>→</kbd> {single ? "날짜" : "기간"} 이동</span>
      </nav>
      <ResultStatus query={query} />
    </div>

    {visible && <section aria-label="제품별 성과" className={`panel ${styles.results}`}>
      {(visible.summary.salesUnmatchedCount > 0 || visible.summary.adUnmatchedMetricCount > 0) &&
        <p className={styles.excluded}>
          상품이 매칭되지 않은 자료는 제품별 합계에서 제외됩니다.
          {visible.summary.salesUnmatchedCount > 0 && ` 카페24 판매 ${number(visible.summary.salesUnmatchedCount)}행`}
          {visible.summary.adUnmatchedMetricCount > 0 &&
            ` Meta 광고 ${number(visible.summary.adUnmatchedMetricCount)}건 (광고비 ${money(visible.summary.adUnmatchedSpendKrw)})`}
        </p>}
      <dl className={styles.metrics}>
        <div><dt>판매 수량</dt><dd>{number(visible.totals.quantity)}</dd></div>
        <div><dt>매출</dt><dd>{money(visible.totals.revenueKrw)}</dd></div>
        <div><dt>광고비</dt><dd>{money(visible.totals.adSpendKrw)}</dd></div>
        <div><dt>광고수익률</dt><dd>{ratio(visible.totals.roas)}</dd></div>
        <div><dt>최종 순마진</dt><dd className={(visible.totals.marginKrw ?? 0) < 0 ? styles.problem : styles.profit}>
          {money(visible.totals.marginKrw)}
        </dd></div>
      </dl>
      <SalesProductTable {...visible} showCouponStatus={false} />
      <p className={styles.note}>‘-’는 미확정 값입니다. 매출은 환불 반영 후 순매출과 다를 수 있습니다. 쿠폰은 내부 규칙으로 추정하며 광고비는 Meta 기준입니다.</p>
    </section>}
  </>;
}
