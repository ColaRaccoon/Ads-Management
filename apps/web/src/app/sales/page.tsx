"use client";

import Link from "next/link";
import { useEffect, useMemo } from "react";
import { ChevronLeft, ChevronRight, ClipboardCheck } from "lucide-react";
import { useQueryClient } from "@tanstack/react-query";
import { useCan } from "@/features/auth/use-auth";
import type { DateRange } from "@/lib/date-range";
import { koreaTodayDateInput } from "@/lib/korea-date";
import { useRange } from "@/lib/use-range";
import { dailyResultsQuery, moveSalesRange, salesPeriod, salesRangeError, salesReviewHref, salesSourceNotices } from "./daily-results";
import { ResultStatus, useSavedResults } from "./result-status";
import { money, number, ratio, SalesExport, SalesProductTable } from "./product-report";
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

  function goTo(period: DateRange) {
    const params = new URLSearchParams(window.location.search);
    params.set("from", period.from);
    params.set("to", period.to);
    window.history.pushState(null, "", `?${params.toString()}`);
    window.dispatchEvent(new Event("rangechange"));
  }

  const totals = report?.totals;
  const summary = report?.summary;
  const visible = report && totals && summary ? { totals, summary, rows: report.rows } : null;
  return <>
    <div className="page-title">
      <div>
        <h1>Cafe24 판매 / 상품 마진</h1>
        <p>날짜별로 저장된 판매 실적과 Meta 광고비 기준 마진을 표시합니다.</p>
      </div>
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
        <button className="icon-button" type="button" onClick={() => goTo(previous)}
          aria-label={single ? "이전 날짜" : "이전 기간"} title={salesPeriod(previous)}>
          <ChevronLeft size={17} />
        </button>
        <strong aria-live="polite">{salesPeriod(range)}</strong>
        <button className="icon-button" type="button" onClick={() => goTo(next)} disabled={!canGoNext}
          aria-label={single ? "다음 날짜" : "다음 기간"} title={salesPeriod(next)}>
          <ChevronRight size={17} />
        </button>
      </nav>
      <ResultStatus query={query} />
    </div>

    {visible && <div className={`panel ${styles.results}`}>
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
      <h2>제품별 성과</h2>
      <SalesProductTable {...visible} />
      <p className={styles.note}>미확정 값은 ‘-’로 표시합니다. 매출은 환불 반영 후 순매출과 다를 수 있습니다. 쿠폰 차감은 내부 규칙으로 추정하고 Google 광고비는 상품별 마진에서 제외합니다.</p>
    </div>}
  </>;
}
