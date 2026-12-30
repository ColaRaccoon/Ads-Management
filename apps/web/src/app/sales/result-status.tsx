"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { RefreshCw } from "lucide-react";
import type { DateRange } from "@/lib/date-range";
import { rangeQuery } from "@/lib/api";
import { storefrontTime } from "@/lib/storefront-display";
import { dailyResultsQuery, salesSourceNotices, type SavedDay } from "./daily-results";
import styles from "./sales.module.css";

const labels = {
  READY: "저장 완료",
  PENDING: "저장 중",
  MISSING: "미저장",
  STALE: "갱신 필요",
  FAILED: "저장 실패"
} satisfies Record<SavedDay["status"], string>;

export function useSavedResults(range: DateRange) {
  const [stopPolling, setStopPolling] = useState(false);
  const query = useQuery({
    ...dailyResultsQuery(range),
    refetchInterval: state => !stopPolling && state.state.status === "success" &&
      state.state.data?.days.some(day => day.status === "PENDING") ? 6_000 : false
  });
  const pending = query.data?.days.some(day => day.status === "PENDING");
  useEffect(() => {
    setStopPolling(false);
    if (!pending) return;
    const timer = window.setTimeout(() => setStopPolling(true), 90_000);
    return () => window.clearTimeout(timer);
  }, [pending, range.from, range.to]);
  return query;
}

export function ResultStatus({ query }: { query: ReturnType<typeof useSavedResults> }) {
  const { data, isFetching, isError, isPaused } = query;
  const days = data?.days ?? [];
  const latest = days.map(day => day.savedAt).filter((time): time is string => !!time).sort().at(-1);
  const ready = days.filter(day => day.status === "READY").length;
  const notice = days.filter(day => day.status !== "READY");
  const warnings = salesSourceNotices(days);
  return <div className={styles.status}>
    <div className={styles.statusLine} aria-live="polite">
      {days.length > 0 && <>
        <strong className={notice.length || warnings.length ? styles.caution : styles.ready}>
          {days.length === 1 ? labels[days[0].status] : `${days.length}일 중 ${ready}일 저장 완료`}
        </strong>
        {latest && <span>최근 저장 {storefrontTime(latest)} (한국 시간)</span>}
      </>}
      {isPaused ? <span>네트워크 연결을 기다리고 있습니다.</span>
        : isFetching ? <span>저장 결과 확인 중…</span> : null}
      {isError && <span role="alert" className={styles.problem}>
        {data ? "조회에 실패해 이전에 불러온 결과를 표시합니다." : "저장 결과를 불러오지 못했습니다."}
      </span>}
      <button className="button" type="button" disabled={isFetching || isPaused} onClick={() => void query.refetch()}>
        <RefreshCw size={14} /> {isError ? "다시 조회" : "저장 상태 확인"}
      </button>
    </div>
    {(notice.length > 0 || warnings.length > 0) && <div className={styles.notice}>
      {warnings.map(text => <p key={text}>{text}</p>)}
      {notice.some(day => day.status === "FAILED") && <p role="alert">일별 결과 저장에 실패했습니다. 수집 상태와 원본을 확인하고 저장을 다시 요청하세요.</p>}
      {notice.some(day => day.status === "MISSING" || day.status === "STALE") &&
        <p>카페24 판매와 Meta 광고의 수집 상태를 확인하세요. 자료가 준비되면 데이터 수동 수집에서 저장을 요청할 수 있습니다.</p>}
      {notice.some(day => day.status === "PENDING") && <p>저장을 진행하고 있습니다. 화면을 닫아도 작업은 계속됩니다.</p>}
      {notice.length > 0 && data?.totals && <p>갱신 전 날짜는 마지막으로 저장된 값으로 표시합니다.</p>}
      {days.length > 1 && !data?.totals && <p>저장 결과가 빠진 날짜가 있어 기간 합계를 표시하지 않습니다. 아래 날짜를 선택하면 하루씩 확인할 수 있습니다.</p>}
    </div>}
    {days.length > 1 && <div className={styles.days} aria-label="일별 저장 상태">
      {days.map(day => <Link key={day.date} data-status={day.issues?.length && day.status === "READY" ? "CHECK" : day.status} prefetch={false}
        href={`/sales?${rangeQuery({ from: day.date, to: day.date })}`}
        title={`${day.date} · ${day.savedAt ? storefrontTime(day.savedAt) + " 저장" : "저장 기록 없음"}`}>
        {day.date.slice(5).replace("-", "/")} {day.issues?.length && day.status === "READY" ? "저장 · 주의" : labels[day.status]}
      </Link>)}
    </div>}
  </div>;
}
