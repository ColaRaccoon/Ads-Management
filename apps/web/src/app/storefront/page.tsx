"use client";

import dynamic from "next/dynamic";
import { useEffect, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ClipboardCheck, RefreshCw } from "lucide-react";
import { apiGet, rangeQuery } from "@/lib/api";
import { useRange } from "@/lib/use-range";
import { useCan } from "@/features/auth/use-auth";
import { STOREFRONT_QUERY_OPTIONS, storefrontError } from "@/lib/storefront-display";
import { StorefrontSummary } from "@/types/storefront";
import { StorefrontOverview } from "@/components/storefront-overview";
import { StorefrontOperations } from "@/components/storefront-operations";
import { StorefrontCollectionStatus } from "@/components/storefront-collection-status";
import styles from "./collection.module.css";

const Cafe24SalesReview = dynamic(() => import("./cafe24-sales-review"), {
  loading: () => <p role="status">판매 점검 화면을 여는 중입니다.</p>
});

export default function StorefrontPage() {
  const range = useRange();
  const canRead = useCan("data.read");
  const canManageImports = useCan("imports.manage");
  const canManageSettings = useCan("settings.manage");
  const queryClient = useQueryClient();
  const [reviewOpen, setReviewOpen] = useState(false);
  useEffect(() => {
    const checkLink = () => {
      if (window.location.hash === "#cafe24-review") setReviewOpen(true);
    };
    checkLink();
    window.addEventListener("hashchange", checkLink);
    return () => window.removeEventListener("hashchange", checkLink);
  }, []);
  const summary = useQuery({
    ...STOREFRONT_QUERY_OPTIONS,
    queryKey: ["storefront-summary", range], enabled: canRead,
    queryFn: () => apiGet<StorefrontSummary>(`/storefront/summary?${rangeQuery(range)}`)
  });
  const refresh = async () => {
    void queryClient.invalidateQueries({
      predicate: item => ["sales-daily-results", "sales-product-performance",
        "sales-cafe24-unmatched", "sales-cafe24-coupon-matches"].includes(String(item.queryKey[0]))
    });
    const result = await summary.refetch();
    if (result.error) throw result.error;
    return result.data;
  };
  return <section className={`page ${styles.workspace}`}>
    <div className="page-title">
      <div>
        <h1>데이터 수동 수집</h1>
        <p>원본 수집은 계정별로 하루씩 실행합니다. 상단 기간으로 수집 상태를 조회하고 카페24 판매를 점검합니다.</p>
      </div>
      {canRead && <div className="toolbar">
        <button type="button" className="button" disabled={summary.isFetching} onClick={() => void summary.refetch()}>
          <RefreshCw size={15} /> 저장된 자료 새로고침
        </button>
        <button type="button" className="button primary" aria-controls="cafe24-review" aria-expanded={reviewOpen}
          onClick={() => setReviewOpen(open => !open)}>
          <ClipboardCheck size={15} /> {reviewOpen ? "카페24 판매 점검 닫기" : "카페24 판매 점검·수정"}
        </button>
      </div>}
    </div>
    {!canRead ? <div className="panel" role="alert">데이터 조회 권한이 없습니다.</div> : null}
    {canRead && <div id="cafe24-review" className={`panel ${styles.review}`} hidden={!reviewOpen}>
      {reviewOpen && <Cafe24SalesReview range={range} />}
    </div>}
    {summary.isLoading && canRead ? <div className="panel" role="status">저장된 자료를 읽고 있습니다. 새 수집을 시작하지 않습니다.</div> : null}
    {summary.isError && canRead ? <div className="warning-strip" role="alert">{storefrontError(summary.error, "저장된 자료를 읽지 못했습니다. 기존 성공 자료를 변경하지 않았습니다.")}</div> : null}
    {summary.data && canRead ? <>
      <div className="collection-summary" aria-label="수집 현황 요약">
        <span>연결 <strong>{summary.data.connections.length}</strong></span>
        <span>수집 사용 <strong>{summary.data.connections.filter(connection => connection.enabled).length}</strong></span>
        <span className="collection-attention">연결 계정 미완료 날짜 <strong>{new Set(summary.data.coverage.filter(row => !row.complete).map(row => row.date)).size}</strong></span>
        <span>조회 기간 <strong>{summary.data.from} ~ {summary.data.to}</strong></span>
        <span className="muted">최대 92일 · 상태는 새로고침 시 갱신</span>
      </div>
      <StorefrontOperations connections={summary.data.connections} canManageImports={canManageImports}
        canManageSettings={canManageSettings} onRefresh={refresh} coverage={summary.data.coverage} />
      <StorefrontCollectionStatus data={summary.data} />
      <details className="panel collection-reports">
        <summary>매출·광고비 및 상세 보고서 <span className="muted">기존 통합 지표 · 캠페인 · 환율</span></summary>
        <StorefrontOverview data={summary.data} />
      </details>
    </> : null}
  </section>;
}
