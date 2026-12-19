"use client";

import { MetaReview } from "./meta-review";
import { useEffect, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { PermissionPage } from "@/components/permission-page";
import { apiGet, apiPost, apiErrorMessage } from "@/lib/api";

type Connection = { id: string; provider: string; displayName: string; externalAccountId: string; enabled: boolean; accessState: string };
type Run = { id: string; status: string; rowsFetched: number; rowsPublished: number; safeErrorCode: string | null };
type Attempt = { connectionId: string; day: string; requestKey: string; runId?: string };
const terminal = new Set(["SUCCEEDED", "FAILED", "PARTIAL", "ACTION_REQUIRED", "CANCELLED"]);

export default function MetaRecoveryPage() {
  const [view,setView]=useState<{runId:string;day:string}|null>(null);
  useEffect(()=>{
    const params=new URLSearchParams(window.location.search);
    const runId=params.get("review")??"",day=params.get("day")??"";
    if(/^[a-f0-9-]{36}$/.test(runId) && /^\d{4}-\d\d-\d\d$/.test(day)) setView({runId,day});
  },[]);
  return <PermissionPage permission="imports.manage">{view?<MetaReview {...view}/>:<Recovery />}</PermissionPage>;
}

function Recovery() {
  const connections = useQuery({ queryKey: ["meta-recovery-connections"], queryFn: () => apiGet<{ items: Connection[] }>("/source-connections?limit=200&page=1") });
  const [connectionId, setConnectionId] = useState("");
  const [day, setDay] = useState("");
  const [attempt, setAttempt] = useState<Attempt | null>(null);
  const [run, setRun] = useState<Run | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const lock = useRef(false);
  const meta = connections.data?.items.filter(row => row.provider === "META") ?? [];
  const selected = meta.find(row => row.id === connectionId);
  async function perform(action: () => Promise<void>) {
    if (lock.current) return;
    lock.current = true; setBusy(true); setError("");
    try { await action(); } catch (e) { setError(apiErrorMessage(e, "요청 결과를 확인하지 못했습니다. 실행 상태를 확인해 주세요.")); }
    finally { lock.current = false; setBusy(false); }
  }
  async function prepare() {
    const current = attempt ?? { connectionId, day, requestKey: "meta-recovery:" + crypto.randomUUID() };
    setAttempt(current);
    const queued = await apiPost<Run>("/sync-runs", { connectionId: current.connectionId, fromDate: current.day, toDate: current.day, mode: "MANUAL", requestKey: current.requestKey, reason: "ADMIN_DAY_RECOVERY" });
    setAttempt({ ...current, runId: queued.id }); setRun(queued);
  }
  const ready = !!selected?.enabled && selected.accessState === "READY" && /^\d{4}-\d{2}-\d{2}$/.test(day);
  return <section className="page">
    <div className="panel">
      <h1>Meta 하루 재수집</h1>
      <p>실패한 날짜 하루를 선택해 다시 수집합니다. 검증을 통과한 자료만 반영하며 같은 날짜의 광고비를 중복 합산하지 않습니다.</p>
      <label>광고 계정 <select className="select" value={connectionId} disabled={busy || !!attempt} onChange={e => setConnectionId(e.target.value)}>
        <option value="">계정을 선택하세요</option>
        {meta.map(row => <option key={row.id} value={row.id}>{row.displayName} ({row.externalAccountId})</option>)}
      </select></label>
      <label>수집 날짜 <input className="input" type="date" value={day} disabled={busy || !!attempt} onChange={e => setDay(e.target.value)} /></label>
      <p>선택 날짜: {attempt?.day ?? (day || "미선택")}</p>
      <div style={{ display: "flex", gap: 8, flexWrap: "wrap", marginBlock: 16 }}>
        <button className="button" disabled={busy || !ready || !!run} onClick={() => void perform(prepare)}>재수집 준비</button>
        <button className="button" disabled={busy || !run || !["QUEUED", "PARTIAL"].includes(run.status)} onClick={() => void perform(async () => {
          if (attempt?.runId) setRun(await apiPost<Run>(`/sync-runs/${attempt.runId}/execute-meta`, {}));
        })}>선택한 하루 수집 실행</button>
        <button className="button" disabled={busy || !attempt?.runId} onClick={() => void perform(async () => {
          if (attempt?.runId) setRun(await apiGet<Run>(`/sync-runs/${attempt.runId}`));
        })}>실행 상태 확인</button>
        <button className="button" disabled={busy || !run || !terminal.has(run.status)} onClick={() => { setAttempt(null); setRun(null); setError(""); }}>다른 재수집 준비</button>
      </div>
      {busy && <p role="status">요청을 처리하고 있습니다. 이 화면을 열어 두세요.</p>}
      {(error || connections.error) && <p role="alert">{error || "광고 계정을 불러오지 못했습니다."}</p>}
      {run && <div aria-live="polite">
        <p>실행 ID: {run.id}</p><p>상태: {run.status}</p>
        <p>조회 행: {run.rowsFetched} · 집계 반영 행: {run.rowsPublished}</p>
        {run.status==="PARTIAL" && run.rowsFetched>0 && <a href={`/settings/meta-recovery?review=${run.id}&day=${attempt?.day}`}>수집 원본 검토</a>}
        {run.safeErrorCode && <p>오류: {run.safeErrorCode}</p>}
        {run.status === "SUCCEEDED" && <a href={`/dashboard?from=${attempt?.day}&to=${attempt?.day}`}>수집 날짜 대시보드 확인</a>}
      </div>}
    </div>
  </section>;
}
