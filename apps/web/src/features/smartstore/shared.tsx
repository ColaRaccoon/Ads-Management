import type { ReactNode } from "react";
import type { UseQueryResult } from "@tanstack/react-query";
import { apiErrorMessage } from "@/lib/api";
import type { Page } from "./model";

export function Read<T>({ query, children }: { query: UseQueryResult<T>; children: (data: T) => ReactNode }) {
  if (query.isError) return <div className="ss-notice ss-warning" role="alert">
    {apiErrorMessage(query.error, "조회에 실패했습니다. 네트워크 상태를 확인해 주세요.")}
    <button className="button" onClick={() => void query.refetch()}>다시 조회</button>
  </div>;
  if (!query.isSuccess) return <p className="ss-notice" aria-live="polite" aria-busy="true">불러오는 중…</p>;
  return <>{query.isFetching && <small className="muted" role="status">갱신 중…</small>}{children(query.data)}</>;
}

export function Pages({ data, change }: { data: Page<unknown>; change: (page: number) => void }) {
  const last = Math.max(1, Math.ceil(data.total / data.pageSize));
  return <div className="ss-toolbar ss-pages"><span>총 {data.total.toLocaleString("ko-KR")}건</span>
    <button className="button" disabled={data.page <= 1} onClick={() => change(data.page - 1)}>이전</button>
    <span>{data.page} / {last}</span>
    <button className="button" disabled={data.page >= last} onClick={() => change(data.page + 1)}>다음</button>
  </div>;
}

export function Search({ query, label, onSearch }: { query: string; label: string; onSearch: (value: string) => void }) {
  return <form className="ss-toolbar" onSubmit={event => {
    event.preventDefault();
    onSearch(String(new FormData(event.currentTarget).get("q") ?? "").trim());
  }}>
    <input key={query} type="search" name="q" className="input" aria-label={label} placeholder={label} defaultValue={query} maxLength={100} />
    <button className="button">검색</button>
    {query && <button type="button" className="button" onClick={() => onSearch("")}>초기화</button>}
  </form>;
}
