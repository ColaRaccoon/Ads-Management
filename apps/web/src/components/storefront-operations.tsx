"use client";

import { useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { apiGet, apiPatch, apiPost } from "@/lib/api";
import { STOREFRONT_QUERY_OPTIONS, storefrontError, storefrontLabel, storefrontTime, storefrontToday } from "@/lib/storefront-display";
import { StorefrontConnection, StorefrontCoverage, StorefrontRun } from "@/types/storefront";
import { DataTable } from "./data-table";
import { StorefrontAuthentication } from "./storefront-authentication";

type Cafe24ActivationReview = {
  connectionId: string; day: string; snapshotDigest: string;
  expectedPolicyVersion: number | null; expectedSuccessRunId: string | null;
  rowCount: number | null; canRequestActivation: boolean;
};

export function StorefrontOperations({ connections, canManageImports, canManageSettings, onRefresh, coverage = [] }: {
  connections: StorefrontConnection[]; canManageImports: boolean; canManageSettings: boolean;
  onRefresh: () => Promise<unknown>; coverage?: StorefrontCoverage[];
}) {
  return <div className="panel collection-operations">
    <div className="collection-section-heading"><h2>연결·수집 관리</h2><span className="muted">날짜 선택 → 이 하루 동기화 → 실행 이력 확인</span></div>
    <p className="collection-note">예약 누락은 매일 오전 4시·6시·8시(한국시간)에 자동 복구를 시도합니다. 계정 현지시간 기준 완료된 하루를 선택하세요.</p>
    <ScheduleWarnings />
    {connections.length === 0 ? <p>연결이 아직 설정되지 않았습니다. 연결 담당자에게 확인하세요.</p> : null}
    {!canManageImports ? <p>수동 동기화·실행 이력은 가져오기 관리 권한이 필요합니다.</p> : null}
    {!canManageSettings ? <p>연결 확인·중지/재개는 설정 관리 권한이 필요합니다.</p> : null}
    <div className="collection-column-head" aria-hidden="true"><span>채널 / 계정</span><span>최근 수집 상태 · 한국시간</span><span>수동 수집 날짜 / 실행</span><span>관리</span></div>
    {connections.map((connection) => <ConnectionOperations key={connection.id} connection={connection}
      missingDates={[...new Set(coverage.filter(row => row.connectionId === connection.id && !row.complete).map(row => row.date))].sort().reverse()}
      canManageImports={canManageImports} canManageSettings={canManageSettings} onRefresh={onRefresh} />)}
    <details className="collection-help"><summary>수집·복구 안내</summary><p>예약 수집은 화면을 닫아도 진행됩니다. 일일 예약은 최근 31회, 주간 예약은 최근 5회까지 누락을 확인합니다. 이미 수집된 날짜의 변경분은 필요한 날을 선택해 다시 수집하세요. 수집 중지는 이후 수집을 막으며 진행 중인 호출을 강제 종료하지 않습니다.</p></details>
  </div>;
}

export function ConnectionOperations({ connection, canManageImports, canManageSettings, onRefresh, missingDates = [] }: {
  connection: StorefrontConnection; canManageImports: boolean; canManageSettings: boolean;
  onRefresh: () => Promise<unknown>; missingDates?: string[];
}) {
  const [day, setDay] = useState("");
  const [showHistory, setShowHistory] = useState(false);
  const [historyPage, setHistoryPage] = useState(1);
  const [message, setMessage] = useState<string | null>(null);
  const [connectionChecking, setConnectionChecking] = useState(false);
  const [connectionCheckError, setConnectionCheckError] = useState<string | null>(null);
  const history = useQuery({
    ...STOREFRONT_QUERY_OPTIONS,
    queryKey: ["storefront-runs", connection.id, historyPage], enabled: canManageImports && showHistory,
    queryFn: () => apiGet<{ items: StorefrontRun[]; nextPage: number | null }>(`/storefront/connections/${connection.id}/runs?page=${historyPage}`)
  });
  const manual = useMutation({
    mutationFn: async () => {
      setMessage(null);
      const run = await apiPost<{ id: string }>("/sync-runs", {
        connectionId: connection.id, fromDate: day, toDate: day, mode: "MANUAL",
        requestKey: `storefront-${crypto.randomUUID()}`, reason: "MANUAL_DAY_RECOVERY"
      });
      return apiPost<{ status: string }>(`/sync-runs/${run.id}/execute-${connection.provider.toLowerCase()}`);
    },
    onSuccess: async (result) => {
      setMessage(`수동 수집: ${storefrontLabel(result.status)}. 최신 상태를 확인하세요.`);
      await onRefresh().catch(() => setMessage("실행 응답을 받았으나 최신 상태 조회에 실패했습니다. 저장된 자료 새로고침으로 확인하세요."));
      if (showHistory) await history.refetch();
    },
    onError: async () => { await onRefresh().catch(() => undefined); }
  });
  const toggle = useMutation({
    mutationFn: () => apiPatch(`/storefront/connections/${connection.id}/enabled`, {
      enabled: !connection.enabled, expectedUpdatedAt: connection.updatedAt
    }),
    onSuccess: async () => { setMessage(connection.enabled ? "이후 수집을 중지했습니다." : "예약 수집과 누락일 복구를 재개했습니다."); await onRefresh().catch(() => undefined); }
  });
  const reconnect = useMutation({
    mutationFn: () => apiPost<{ authorizeUrl: string }>(`/cafe24/connections/${connection.id}/authorize`),
    onSuccess: (result) => {
      const url = result.authorizeUrl;
      if (url) window.location.assign(url);
      else setMessage("재연결 주소를 확인하지 못했습니다. 연결 담당자에게 확인하세요.");
    }
  });
  const activationReview = useMutation({
    mutationFn: () => apiGet<Cafe24ActivationReview>(`/source-connections/${connection.id}/cafe24-activation-snapshot?day=${day}&mode=API_ONLY&couponInputSource=API_ACTUAL_PRODUCT_PLUS_SHIPPING`)
  });
  const activation = useMutation({
    mutationFn: () => {
      const review = activationReview.data;
      if (!review?.canRequestActivation || review.day !== day || review.connectionId !== connection.id)
        throw new Error("수집 자료를 다시 검토하세요.");
      return apiPost(`/source-connections/${connection.id}/activate-cafe24-day`, {
        day, mode: "API_ONLY", couponInputSource: "API_ACTUAL_PRODUCT_PLUS_SHIPPING",
        expectedPolicyVersion: review.expectedPolicyVersion, expectedSuccessRunId: review.expectedSuccessRunId,
        expectedSnapshotDigest: review.snapshotDigest, reason: "MANUAL_DAY_RECOVERY"
      });
    },
    onSuccess: async () => {
      activationReview.reset();
      setMessage(`${day}의 검증된 API 자료를 집계에 적용했습니다.`);
      await onRefresh().catch(() => setMessage("자료 적용은 완료됐습니다. 저장된 자료 새로고침으로 최신 집계를 확인하세요."));
    }
  });
  const pending = manual.isPending || toggle.isPending || reconnect.isPending || activationReview.isPending || activation.isPending;
  const today = storefrontToday(connection.timeZone);
  const yesterday = today ? new Date(Date.parse(`${today}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10) : "";
  const selectDay = (value: string) => {
    setDay(value); activationReview.reset(); activation.reset(); manual.reset(); setMessage(null);
  };
  const validDay = today !== null && /^\d{4}-\d{2}-\d{2}$/.test(day) && day < today;
  const needsAttention = connection.reconnectRequired || connection.stale || ["FAILED", "ACTION_REQUIRED", "EXPIRED", "PARTIAL"].includes(connection.latestAttempt?.status ?? "");
  return <article className="collection-connection" aria-label={`${storefrontLabel(connection.provider)} 연결`}>
    <div className="collection-connection-row">
      <div className="collection-identity">
        <h3><span className="collection-provider" data-provider={connection.provider}>{storefrontLabel(connection.provider)}</span> {connection.displayName}</h3>
        <span className="muted">{connection.timeZone} · {connection.currencyCode}</span>
        <span className="muted">{connection.dailyCollectionOffsets?.length ? `매일 ${connection.dailyCollectionOffsets.map(offset => offset === 1 ? "전일" : `${offset}일 전`).join(" + ")} 각 1일` : connection.cadenceDays === 1 ? "매일 전일 1일" : "주간 직전 완료 7일"}</span>
      </div>
      <div className="collection-latest">
        <div><span className={`collection-badge ${needsAttention ? "attention" : ""}`}>{storefrontLabel(connection.latestAttempt?.status)}</span> <span className="muted">{connection.enabled ? "수집 사용" : "수집 중지"}</span></div>
        <span>최근 시도 {storefrontTime(connection.latestAttempt?.at)}</span>
        <span>최근 성공 {storefrontTime(connection.lastSuccessAt)}</span>
        {connection.reconnectRequired || connection.stale ? <span className="collection-attention">{[connection.reconnectRequired && "재연결 필요", connection.stale && "오래된 데이터"].filter(Boolean).join(" · ")}</span> : null}
      </div>
      <div className="collection-manual">
        {canManageImports ? <>
          <div className="collection-date-actions">
            <label className="collection-sr-only" htmlFor={`collection-day-${connection.id}`}>수동 수집 날짜</label>
            <input id={`collection-day-${connection.id}`} type="date" className="input" value={day} max={yesterday || undefined} disabled={pending} onChange={event => selectDay(event.target.value)} aria-label={`${storefrontLabel(connection.provider)} 수동 수집 날짜`} />
            <button type="button" className="button primary" disabled={!validDay || pending || !connection.enabled || connection.reconnectRequired} onClick={() => { activationReview.reset(); activation.reset(); manual.mutate(); }}>이 하루 동기화</button>
          </div>
          <div className="collection-date-actions">
            <button type="button" className="button" disabled={pending || !yesterday} onClick={() => selectDay(yesterday)}>전일 선택</button>
            <select className="select" aria-label={`${storefrontLabel(connection.provider)} 미완료 날짜 선택`} value="" disabled={pending || missingDates.length === 0} onChange={event => selectDay(event.target.value)}>
              <option value="">미완료 날짜 ({missingDates.length})</option>
              {missingDates.map(date => <option key={date} value={date} disabled={!today || date >= today}>{date}</option>)}
            </select>
          </div>
          {day && !validDay ? <span role="status">계정 현지시간 기준 완료된 하루를 선택하세요.</span> : null}
          {today === null ? <span role="status">계정 시간대를 확인하기 전에는 수동 수집을 실행할 수 없습니다.</span> : null}
          {!connection.enabled || connection.reconnectRequired ? <span className="collection-attention">{connection.reconnectRequired ? "재연결 후 수집 가능" : "수집 재개 후 실행 가능"}</span> : null}
        </> : <span className="muted">가져오기 관리 권한 필요</span>}
      </div>
      <div className="collection-row-actions">
        {canManageImports ? <button type="button" className="button" disabled={pending} aria-expanded={showHistory} onClick={() => setShowHistory(value => !value)}>{showHistory ? "이력 닫기" : "실행 이력"}</button> : null}
        <details className="collection-connection-settings"><summary>연결 상세</summary>
          <div className="collection-settings-body">
          <p>{storefrontLabel(connection.accessState)} · 유효기간 {storefrontTime(connection.credentialExpiresAt)}</p>
          <p>선택 기간 완료 {connection.completedDates.length}일: {connection.completedDates.length ? connection.completedDates.join(", ") : "완료 기록 없음"}</p>
          {canManageSettings ? <div className="toolbar">
      <button type="button" className="button" disabled={connectionChecking || pending} onClick={async () => {
        setConnectionChecking(true); setConnectionCheckError(null);
        try { await onRefresh(); setMessage("저장된 연결 상태를 확인했습니다. 공급자 재인증 검사는 수행하지 않았습니다."); }
        catch { setConnectionCheckError("연결 상태를 확인하지 못했습니다."); }
        finally { setConnectionChecking(false); }
      }}>연결 상태 확인</button>
      <button type="button" className="button" disabled={pending} onClick={() => toggle.mutate()}>{connection.enabled ? "수집 중지" : "수집 재개"}</button>
      {connection.provider === "CAFE24" && connection.reconnectRequired ? <button type="button" className="button" disabled={pending} onClick={() => reconnect.mutate()}>Cafe24 재연결</button> : null}
      {connection.provider !== "CAFE24" && connection.reconnectRequired ? <span>아래 인증 관리에서 갱신하거나 다시 연결하세요.</span> : null}
          </div> : <p>연결 변경은 설정 관리 권한이 필요합니다.</p>}
          </div>
        </details>
      </div>
    </div>
    <StorefrontAuthentication connection={connection} canManage={canManageSettings} onRefresh={onRefresh} />
    {connection.latestAttempt?.safeErrorCode ? <p className="collection-inline-message" role="status">{connection.latestAttempt.failureReason ?? storefrontLabel(connection.latestAttempt.safeErrorCode)}</p> : null}
    {connection.provider === "CAFE24" && canManageSettings && canManageImports ? <details className="collection-activation"><summary>Cafe24 수집 자료 적용</summary><p>선택 날짜: {day || "수동 수집 날짜를 먼저 선택하세요."}</p>
      <button type="button" className="button" disabled={!validDay || pending} onClick={() => {
        activation.reset(); activationReview.mutate();
      }}>수집 자료 적용 검토</button>
      {activationReview.data ? <div role="status">
        <p>{activationReview.data.day} · 저장된 API 품목 {activationReview.data.rowCount ?? "—"}행</p>
        {activationReview.data.canRequestActivation ? <>
          <p>이 날짜의 CSV 대신 검증된 API 주문을 집계에 사용합니다. 쿠폰은 API 상품·배송비 입력 기준을 적용하며, 서버가 전체 자료를 다시 검증합니다.</p>
          <button type="button" className="button primary" disabled={pending} onClick={() => activation.mutate()}>이 날짜의 API 자료 적용</button>
        </> : <p>적용을 요청할 수 있는 미반영 수집 자료가 없습니다. 수집 완료 후 다시 검토하세요.</p>}
      </div> : null}
    </details> : null}
    {manual.isPending ? <p role="status">선택한 하루를 처리하고 있습니다. 화면을 다시 열어도 같은 수집을 자동 시작하지 않습니다.</p> : null}
    {message ? <p role="status">{message}</p> : null}
    {connectionCheckError ? <p role="alert">{connectionCheckError}</p> : null}
    {[manual.error, toggle.error, reconnect.error, activationReview.error, activation.error].filter(Boolean).map((error, index) => <p role="alert" key={index}>{storefrontError(error)}</p>)}
    {showHistory && canManageImports ? <div className="collection-history">
      <h4>최근 실행 이력</h4>
      <button type="button" className="button" disabled={history.isFetching} onClick={() => void history.refetch()}>이력 새로고침</button>
      {history.isLoading ? <p role="status">이력을 읽고 있습니다.</p> : null}
      {history.isError ? <p role="alert">이력을 확인하지 못했습니다.</p> : null}
      <DataTable rows={history.data?.items ?? []} getRowKey={(row) => row.id} columns={[
        { key: "period", header: "수집 범위", render: (row) => `${row.fromDate.slice(0, 10)} ~ ${row.toDate.slice(0, 10)}` },
        { key: "status", header: "결과", render: (row) => <>{storefrontLabel(row.status)}
          {row.reviewDays?.map(day=><div key={day}><a href={`/settings/meta-recovery?review=${row.id}&day=${day}`}>{day} 수집 원본</a></div>)}</> },
        { key: "mode", header: "실행 구분", render: (row) => row.recovery ? "자동 복구" : row.trigger === "SCHEDULED" ? "예약" : "수동" },
        { key: "time", header: "시도 / 종료", render: (row) => <>{storefrontTime(row.startedAt ?? row.createdAt)}<br />{storefrontTime(row.finishedAt)}</> },
        { key: "error", header: "확인 사항", render: (row) => row.safeErrorCode ? row.failureReason ?? storefrontLabel(row.safeErrorCode) : "—" }
      ]} />
      <div className="toolbar" style={{ marginTop: 8 }}>
        <button type="button" className="button" disabled={historyPage <= 1 || history.isFetching} onClick={() => setHistoryPage((page) => page - 1)}>이전 페이지</button>
        <span>{historyPage}페이지</span>
        <button type="button" className="button" disabled={!history.data?.nextPage || history.isFetching} onClick={() => setHistoryPage(history.data!.nextPage!)}>다음 페이지</button>
      </div>
    </div> : null}
  </article>;
}

function ScheduleWarnings() {
  const warnings = useQuery({
    ...STOREFRONT_QUERY_OPTIONS, queryKey: ["storefront-schedule-warnings"], enabled: false,
    queryFn: () => apiGet<{
      items: { scheduleKey: string; scheduledFor: string; status: string; missingDates: string[]; recoveryDates: string[]; warningCode: string }[];
      history: { scheduleKey: string; truncatedEarlierWindows: boolean }[];
      automaticBackfill: boolean;
    }>("/source-coverage/schedule-warnings")
  });
  return <div className="collection-schedule">
    <button className="button" type="button" disabled={warnings.isFetching} onClick={() => void warnings.refetch()}>예약 누락 확인</button>
    {warnings.isFetching ? <p role="status">저장된 예약 이력을 확인합니다. 수집을 시작하지 않습니다.</p> : null}
    {warnings.isError ? <p role="alert">예약 이력을 조회하지 못했습니다. 수집 사용 설정을 연결 담당자에게 확인하세요.</p> : null}
    {warnings.data ? <>
      <p role="status">{warnings.data.items.length > 0 ? `확인 필요 예약 ${warnings.data.items.length}건` : "조회 범위 내 예약 누락 없음"} · {warnings.data.automaticBackfill ? "자동 복구 켜짐" : "자동 복구 꺼짐"}</p>
      <DataTable rows={warnings.data.items} getRowKey={(row) => `${row.scheduleKey}:${row.scheduledFor}`} columns={[
        { key: "scheduleKey", header: "예약", render: (row) => row.scheduleKey },
        { key: "scheduled", header: "예약 시각 (한국시간)", render: (row) => storefrontTime(row.scheduledFor) },
        { key: "status", header: "결과", render: (row) => storefrontLabel(row.status) },

        { key: "days", header: "예약 미완료 날짜", render: (row) => row.missingDates.join(", ") },
        { key: "warning", header: "확인 사항", render: (row) => !row.recoveryDates?.length ? "기존 수집 자료 있음 · 재검사 미완료" : storefrontLabel(row.warningCode) }
      ]} />
      {warnings.data.history.some((row) => row.truncatedEarlierWindows) ? <p>오래된 예약은 조회 범위 밖입니다. 전 기간 누락이 없다는 뜻이 아닙니다.</p> : null}
    </> : null}
  </div>;
}
