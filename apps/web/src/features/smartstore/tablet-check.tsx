"use client";

import { useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useAuth } from "@/features/auth/use-auth";
import { apiRequest } from "@/lib/api";
import { koreaYesterdayDateInput } from "@/lib/korea-date";
import { TabletResults, type Preview } from "./tablet-results";
import { api } from "./access";

const path = api + "/tablet/check";
type Result = { options?: string[]; saveEnabled?: boolean; check: null | { id: string; expires: number; verified: number | null; preview?: Preview } };
const clock = (time: number) => new Date(time).toLocaleTimeString("ko-KR", { timeZone: "Asia/Seoul" });

export function TabletCheck({ userId }: { userId: string }) {
  const { user, can } = useAuth();
  const allowed = user?.id === userId && user.role === "SUPER_ADMIN" && can("operations.run") && can("settings.manage");
  const field = useRef<HTMLInputElement>(null);
  const [issue, setIssue] = useState("");
  const [busy, setBusy] = useState(false);
  const [date, setDate] = useState(() => koreaYesterdayDateInput());
  const [selection, setSelection] = useState("both");
  const client = useQueryClient();
  const key = ["smartstore", userId, "tablet-check"];
  const state = useQuery({
    queryKey: key, enabled: allowed, retry: false, gcTime: 0,
    queryFn: ({ signal }) => apiRequest<Result>(path, { signal, cache: "no-store" }),
    refetchInterval: query => {
      const check = query.state.data?.check;
      if (!check || query.state.status === "error" || busy) return false;
      return check.verified && (!check.preview || (check.preview.complete && check.preview.saveState !== "saving"))
        ? Math.max(1000, check.expires - Date.now() + 500) : 5000;
    },
  });
  if (!allowed) return null;
  const check = state.data?.check;
  const options = state.data?.options;
  const writable = state.data?.saveEnabled;
  const result = check?.preview;
  const count = result?.stores.reduce((n, s) => n + (s.report?.tablet.items ?? 0), 0) ?? 0;
  async function confirmSave() {
    if (!check || !result?.canSave || !writable || busy || !window.confirm(
      result.date + " · " + result.stores.map(s => s.name + " " + s.received + "건").join(", ") +
      "\n상품주문 " + count + "건을 운영 DB에 저장하고 해당 날짜의 손익을 다시 계산할까요?")) return;
    setBusy(true);
    setIssue("");
    try {
      await client.cancelQueries({ queryKey: key });
      const next = await apiRequest<Result>(api + "/tablet/confirm", {
        method: "POST", body: { id: check.id, date: result.date, count }, cache: "no-store",
      });
      await client.cancelQueries({ queryKey: key });
      client.setQueryData(key, next);
      await client.invalidateQueries({ queryKey: ["smartstore",userId], predicate: q => q.queryKey[2] !== "tablet-check" });
    } catch {
      const status = await state.refetch();
      if (status.data?.check?.preview?.saveState !== "saved")
        setIssue("저장 상태를 확인하세요. 저장 중이면 기다리고, 다른 작업이 진행됐다면 주문 내역을 먼저 확인하세요.");
    } finally { setBusy(false); }
  }
  async function post(end: boolean) {
    if (busy) return;
    const code = field.current?.value.replace(/[\s-]/g, "");
    if (!end && (!code || !/^[0-9a-f]{16}$/i.test(code))) {
      setIssue("앱에서 만든 16자리 연결 코드를 입력하세요.");
      field.current?.focus();
      return;
    }
    setIssue("");
    setBusy(true);
    if (field.current) field.current.value = "";
    try {
      await client.cancelQueries({ queryKey: key });
      const update = await apiRequest<Result>(end ? path + "/end" : options ? api + "/tablet/preview" : path, {
        method: "POST", body: end ? { id: check?.id } : options ? { code, date, selection } : { code }, cache: "no-store",
      });
      await client.cancelQueries({ queryKey: key });
      client.setQueryData(key, update);
    } catch {
      setIssue("처리 결과를 확인하세요. 진행 중인 확인을 끝낸 뒤 앱에서 새 코드로 다시 시도할 수 있습니다.");
      await state.refetch();
    } finally {
      setBusy(false);
    }
  }
  return <article className="panel ss-editor" aria-labelledby="tablet-check-title">
    <div className="ss-heading">
      <h2 id="tablet-check-title">{options ? "갤럭시 탭 주문 조회·대조" : "갤럭시 탭 연결 확인"}</h2>
      <span>{writable ? "대조 후 직접 저장" : options ? "조회 전용" : "기기 인증 전용"}</span>
    </div>
    {options ? <p>등록한 탭에서 네이버 판매자 인증 후 하루치 주문을 조회합니다. PC 저장분과 비교한 집계는 기기 인증 후 15분 동안 볼 수 있습니다.</p> :
      <p>등록한 태블릿의 서명만 확인합니다. 네이버 인증, 주문 조회와 저장은 실행하지 않습니다.</p>}
    {state.isError ? <div role="alert">연결 상태를 불러오지 못했습니다. <button type="button" className="button"
      onClick={() => void state.refetch()}>다시 확인</button></div> :
      state.isPending ? <p role="status">연결 상태를 확인하고 있습니다.</p> :
      check ? <>
        {check.preview ? <>
          <p>한국시간 {clock(check.expires)}까지 {check.verified ? "결과를 확인하세요." : "앱의 ‘웹에서 수집을 승인했습니다’를 체크하고 ‘수집 및 전송’을 누르세요."}</p>
          <TabletResults preview={check.preview} verified={!!check.verified} />
          {writable && result?.canSave && <div className="ss-toolbar">
            <button type="button" className="button primary" disabled={busy} onClick={() => void confirmSave()}>
              {busy ? "저장 확인 중" : result.date + " 상품주문 " + count.toLocaleString("ko-KR") + "건 최종 저장"}
            </button>
          </div>}
        </> : check.verified ? <div className="ss-notice" role="status"><b>기기 인증 성공</b> · 한국시간 {clock(check.verified)}
          <p>이 기기와 서버의 연결을 확인했습니다. 앱에서 주문 요청 안내가 보여도 이 테스트는 완료됐습니다.</p>
        </div> : <div className="ss-notice" role="status">
          <b>기기 응답 대기 중</b> · 한국시간 {clock(check.expires)}까지
          <p>앱의 ‘웹에서 수집을 승인했습니다’를 체크하고 ‘수집 및 전송’을 누르세요.</p>
          <p>시험용 앱에 ‘웹에서 수집 요청을 확인하지 못했습니다’가 표시되면 ‘웹에서 결과 확인’을 누르세요. 여기에서 인증 결과를 확인할 수 있습니다.</p>
        </div>}
        <div className="ss-toolbar">
          {(!check.verified || check.preview) && <button type="button" className="button" disabled={busy || state.isFetching}
            onClick={() => void state.refetch()}>결과 확인</button>}
          <button type="button" className="button" disabled={busy || result?.saveState === "saving"} onClick={() => void post(true)}>
            {check.preview ? check.preview.complete ? result?.canSave ? "저장 없이 종료" : "대조 종료" : "승인 취소" : check.verified ? "확인 종료" : "확인 취소"}</button>
        </div>
      </> : <form className="ss-toolbar" autoComplete="off" onSubmit={e => { e.preventDefault(); void post(false); }}>
        {options && <>
          <label>결제일 (한국시간)
            <input className="input" type="date" required value={date} max={koreaYesterdayDateInput()}
              onChange={e => setDate(e.target.value)} disabled={busy} />
          </label>
          <label>조회 스토어
            <select className="input" value={selection} onChange={e => setSelection(e.target.value)} disabled={busy}>
              <option value="both">두 스토어 모두</option>
              {options.map((name, i) => <option value={String(i)} key={i}>{name}</option>)}
            </select>
          </label>
        </>}
        <label>앱 연결 코드 16자리
          <input ref={field} className="input" placeholder="앱에서 복사한 코드" maxLength={24} required
            autoComplete="off" spellCheck={false} disabled={busy} />
        </label>
        <button className="button primary" type="submit" disabled={busy}>{options ? "조회·대조 승인" : "연결 확인 시작"}</button>
      </form>}
    {issue && <p className="ss-warning" role="alert">{issue}</p>}
  </article>;
}
