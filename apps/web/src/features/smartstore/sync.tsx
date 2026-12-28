import { useEffect, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { apiRequest, apiErrorMessage, ApiError } from "@/lib/api";
import { koreaTodayDateInput, koreaYesterdayDateInput } from "@/lib/korea-date";
import { api } from "./access";
import { kst, type Scope, smartstoreKey, validDate } from "./model";

type Batch = {
  batchId: string; status: string; requestedRange: { dateFrom: string; dateTo: string };
  counts: { target: number; queued: number; running: number; failed: number; succeeded: number; skipped: number };
  items: Array<{ storeId: string; storeName: string; status: string; error?: { safeMessage: string } | null;
    progress?: { fetchedCount?: number; committedCount?: number; totalCount?: number } | null;
    result?: { summaryStatus?: string } | null }>;
};
type Pending = { idempotencyKey: string } & (
  { action: "start"; storeId: string | null; allStores: boolean; date: string } |
  { action: "retry-failed" | "retry-summary" | "resume"; batchId: string }
);
const titles: Record<string, string> = {
  QUEUED: "대기 중", RUNNING: "진행 중", SUCCEEDED: "완료", PARTIAL_FAILED: "일부 실패", FAILED: "실패",
  NO_TARGETS: "대상 없음", SKIPPED: "제외"
};
const active = (batch?: Batch) => batch?.status === "QUEUED" || batch?.status === "RUNNING";
const summaryWarning = (item: Batch["items"][number]) => item.result?.summaryStatus === "WARNING";
const root = "/sync-batches";

export function syncRequest(pending: Pending) {
  const id = /^[a-zA-Z0-9_-]{1,100}$/;
  if (typeof pending.idempotencyKey !== "string" || pending.idempotencyKey.length < 8 || !id.test(pending.idempotencyKey)) throw new Error("Invalid request key");
  if (pending.action === "start" && validDate(pending.date) &&
      (pending.allStores === true ? pending.storeId === null : pending.allStores === false && typeof pending.storeId === "string" && id.test(pending.storeId))) {
    const { storeId, allStores, date, idempotencyKey } = pending;
    return { path: api + root, body: { storeId, allStores, date, idempotencyKey } };
  }
  if (pending.action !== "start" && ["retry-failed", "retry-summary", "resume"].includes(pending.action) && typeof pending.batchId === "string" && id.test(pending.batchId)) {
    return { path: api + root + "/" + pending.batchId + "/" + pending.action, body: { idempotencyKey: pending.idempotencyKey } };
  }
  throw new Error("Invalid sync action");
}

export function Sync({ scope, canRun }: { scope: Scope; canRun: boolean }) {
  const [date, setDate] = useState(scope.dateTo);
  const [selected, select] = useState("");
  const [pending, setPending] = useState<Pending | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [stalled, setStalled] = useState(false);
  const lock = useRef(false);
  const client = useQueryClient();
  const storageKey = "smartstore.sync.pending." + scope.userId;
  const listKey = smartstoreKey(scope.userId, root);
  const list = useQuery({
    queryKey: listKey,
    queryFn: ({ signal }) => apiRequest<{ items: Batch[] }>(api + root, { signal, cache: "no-store" }),
    refetchInterval: query => query.state.data?.items.some(active) ? 4000 : false, retry: false
  });
  const batches = list.data?.items ?? [];
  const batch = batches.find(b => b.batchId === selected) ?? batches.find(active) ?? batches[0];
  const running = active(batch);
  const wasRunning = useRef(false);
  const allowAll = scope.flags.syncAll === true;
  const canStart = canRun && !pending && !busy && list.isSuccess && !batches.some(active);

  useEffect(() => {
    try {
      const saved = sessionStorage.getItem(storageKey);
      if (saved) {
        const value = JSON.parse(saved) as Pending;
        syncRequest(value);
        setPending(value);
      }
    } catch { /* The server also keeps recent batches for recovery. */ }
  }, [storageKey]);
  const inProgress = batches.some(active);
  useEffect(() => {
    if (wasRunning.current && !inProgress && list.isSuccess) {
      void client.invalidateQueries({ queryKey: smartstoreKey(scope.userId) });
    }
    wasRunning.current = inProgress;
  }, [client, scope.userId, inProgress, list.isSuccess]);
  useEffect(() => {
    setStalled(false);
    if (!running) return;
    const timer = window.setTimeout(() => setStalled(true), 30000);
    return () => window.clearTimeout(timer);
  }, [batch?.batchId, running, batch?.counts.succeeded, batch?.counts.failed]);

  async function submit(request: Pending) {
    if (lock.current || !canRun || (request.action === "start" && request.allStores && !allowAll)) return;
    lock.current = true;
    setError(""); setBusy(true); setPending(request);
    const clear = () => {
      setPending(null);
      try { sessionStorage.removeItem(storageKey); } catch { /* Storage may be disabled. */ }
    };
    try {
      const { path, body } = syncRequest(request);
      try { sessionStorage.setItem(storageKey, JSON.stringify(request)); } catch { /* In-memory retry remains available. */ }
      const result = await apiRequest<Batch>(path, { method: "POST", body });
      if (!result?.batchId) throw new Error("Missing batch");
      clear();
      select(result.batchId);
      client.setQueryData<{ items: Batch[] }>(listKey, old => ({
        items: [result, ...(old?.items ?? []).filter(b => b.batchId !== result.batchId)]
      }));
      await client.invalidateQueries({ queryKey: smartstoreKey(scope.userId) });
    } catch (err) {
      if (err instanceof ApiError && err.status >= 400 && err.status < 500 && err.status !== 408) clear();
      setError(apiErrorMessage(err, "접수 결과를 받지 못했습니다. 같은 요청으로 확인해 주세요."));
      void list.refetch();
    } finally {
      lock.current = false;
      setBusy(false);
    }
  }

  function start(allStores: boolean) {
    if (!canStart || (allStores && !allowAll) || !validDate(date) || date > koreaTodayDateInput()) return;
    if (allStores && !window.confirm(date + " 결제 건을 모든 활성 스토어에서 동기화할까요?")) return;
    void submit({ action: "start", idempotencyKey: crypto.randomUUID(), date, allStores,
      storeId: allStores ? null : scope.store.id });
  }

  return <article className="panel">
    <div className="ss-heading"><h2>주문 동기화</h2>
      <button className="button" disabled={list.isFetching} onClick={() => void list.refetch()}>진행 상태 갱신</button>
    </div>
    {canRun && <>
      <div className="ss-toolbar">
        <label>동기화할 하루 (한국시간)
          <input type="date" className="input" value={date} max={koreaTodayDateInput()} onChange={e => setDate(e.target.value)} />
        </label>
        <button className="button" onClick={() => setDate(koreaYesterdayDateInput())}>어제 선택</button>
        <button className="button primary" disabled={!canStart || !scope.store.isActive || !validDate(date) || date > koreaTodayDateInput()}
          onClick={() => start(false)}>{scope.store.name} 동기화</button>
        {allowAll && <button className="button" disabled={!canStart || !validDate(date) || date > koreaTodayDateInput()}
          onClick={() => start(true)}>전체 스토어 동기화</button>}
      </div>
      <p className="muted">선택한 날짜에 결제된 주문만 갱신합니다. 목록 조회 기간은 그대로 유지됩니다.</p>
    </>}
    {busy && <p role="status">동기화 요청 접수 중…</p>}
    {error && <p className="ss-warning" role="alert">{error}</p>}
    {!busy && pending && canRun && <p className="ss-notice ss-warning">
      접수 확인이 필요한 작업이 있습니다. {pending.action === "start" && <>{pending.date} · {pending.allStores ? "모든 활성 스토어" :
        pending.storeId === scope.store.id ? scope.store.name : "다른 스토어"}</>}
      {pending.action === "start" && pending.allStores && !allowAll ?
        <button className="button" onClick={() => {
          if (!window.confirm("최근 작업에서 처리 여부를 확인했나요? 접수 확인 알림만 지웁니다.")) return;
          try { sessionStorage.removeItem(storageKey); } catch { /* Storage may be disabled. */ }
          setPending(null);
        }}>전체 동기화 사용 중지됨 · 확인 알림 닫기</button> :
      <button className="button" onClick={() => { if (pending.action !== "start" || pending.storeId === scope.store.id || window.confirm("이전 요청을 그대로 전송합니다. 계속할까요?")) void submit(pending); }}>같은 요청으로 접수 확인</button>}
    </p>}
    {list.isError && <p role="alert" className="ss-warning">작업 상태를 확인할 수 없습니다. 마지막 확인 {kst(list.dataUpdatedAt ? new Date(list.dataUpdatedAt).toISOString() : null)}</p>}
    {batch && <>
      <div className="ss-toolbar">
        <label>최근 작업 (전체 스토어)
          <select className="select" value={batch.batchId} onChange={e => select(e.target.value)}>
            {batches.map(b => <option key={b.batchId} value={b.batchId}>{b.requestedRange.dateFrom} · {titles[b.status]} · {b.items.length}곳</option>)}
          </select>
        </label>
        <strong role="status">{titles[batch.status]} · {batch.counts.succeeded + batch.counts.failed}/{batch.counts.target}곳 처리</strong>
      </div>
      {batch.items.map(item => <div key={item.storeId} className="ss-line">
        <span>{item.storeName} · {titles[item.status]}</span>
        {item.progress?.committedCount != null && <b>저장 {item.progress.committedCount}건</b>}
        {item.error && <span className="ss-warning">{item.error.safeMessage}</span>}
        {summaryWarning(item) && <span className="ss-warning">주문 저장 완료 · 순익 갱신 필요</span>}
      </div>)}
      {canRun && !busy && !pending && list.isSuccess && <div className="ss-toolbar">
        {running && stalled && <button className="button" onClick={() => void submit({ action: "resume",
          batchId: batch.batchId, idempotencyKey: crypto.randomUUID() })}>중단된 작업 재개</button>}
        {!running && canStart && batch.counts.failed > 0 && <button className="button" onClick={() => void submit({
          action: "retry-failed", batchId: batch.batchId, idempotencyKey: crypto.randomUUID()
        })}>실패한 스토어만 재시도</button>}
        {!running && canStart && batch.items.some(summaryWarning) && <button className="button" onClick={() => void submit({
          action: "retry-summary", batchId: batch.batchId, idempotencyKey: crypto.randomUUID()
        })}>순익 집계만 다시 갱신</button>}
      </div>}
    </>}
  </article>;
}
