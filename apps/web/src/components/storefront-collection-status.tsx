"use client";

import { useState } from "react";
import { StorefrontSummary } from "@/types/storefront";
import { storefrontLabel, storefrontTime } from "@/lib/storefront-display";
import { DataTable } from "./data-table";

export function StorefrontCollectionStatus({ data }: { data: StorefrontSummary }) {
  const [provider, setProvider] = useState("");
  const [onlyIssues, setOnlyIssues] = useState(false);
  const [date, setDate] = useState("");
  const rows = data.coverage.filter(row => (!provider || row.provider === provider)
    && (!date || row.date === date) && (!onlyIssues || !row.complete));
  const missingDays = new Set(data.coverage.filter(row => !row.complete).map(row => row.date)).size;
  return <section className="panel collection-coverage" aria-label="날짜별 수집 상태">
    <div className="collection-section-heading">
      <h2>날짜·계정별 수집 상태 <span className="collection-count">{rows.length}건</span></h2>
      <div className="toolbar">
        <select className="select" aria-label="수집 상태 채널 필터" value={provider} onChange={event => setProvider(event.target.value)}>
          <option value="">전체 채널</option>
          {[...new Set(data.coverage.map(row => row.provider))].map(value => <option key={value} value={value}>{storefrontLabel(value)}</option>)}
        </select>
        <input type="date" className="input" aria-label="수집 상태 날짜 필터" value={date} min={data.from} max={data.to} onChange={event => setDate(event.target.value)} />
        <label className="collection-filter"><input type="checkbox" checked={onlyIssues} onChange={event => setOnlyIssues(event.target.checked)} />미완료만 <span>{missingDays}일</span></label>
        {provider || date || onlyIssues ? <button className="button" type="button" onClick={() => { setProvider(""); setDate(""); setOnlyIssues(false); }}>필터 초기화</button> : null}
      </div>
    </div>
    <DataTable rows={rows} getRowKey={row => `${row.connectionId}:${row.dataKind}:${row.date}`}
      empty={data.coverage.length === 0 ? "조회 기간에 등록된 수집 자료가 없습니다. 연결과 조회 기간을 확인하세요." : "필터에 해당하는 수집 자료가 없습니다."}
      columns={[
        { key: "date", header: "기준일", render: row => row.date },
        { key: "provider", header: "채널 / 계정", render: row => <><strong>{storefrontLabel(row.provider)}</strong> · {row.account}</> },
        { key: "kind", header: "자료 / 원천", render: row => <>{({ CAFE24_ORDER: "주문", META_AD: "광고", META_ADSET: "광고세트", GOOGLE_CAMPAIGN: "캠페인" } as Record<string, string>)[row.dataKind] ?? "수집 자료"} · {storefrontLabel(row.selectedSource)}</> },
        { key: "state", header: "수집 상태", render: row => <span className={`collection-badge ${row.complete ? "complete" : "attention"}`}>{storefrontLabel(row.state)}</span> },
        { key: "attempt", header: "최근 시도 / 결과", render: row => <>{storefrontTime(row.lastAttemptAt)} · {storefrontLabel(row.lastAttemptStatus)}</> },
        { key: "success", header: "최근 성공", render: row => storefrontTime(row.lastSuccessAt) },
        { key: "warning", header: "확인 사항", render: row => row.warningCodes.length ? <details><summary>확인 {row.warningCodes.length}건</summary><ul>{[...new Set(row.warningCodes.map(storefrontLabel))].map(warning => <li key={warning}>{warning}</li>)}</ul></details> : "—" }
      ]} />
    <div className="collection-table-note"><span>기준일: 계정 현지시간 · 시도/성공 시각: 한국시간</span><span>미수집은 정상 0과 구분됩니다. 복구할 날짜는 위 계정의 미완료 날짜에서 선택하세요.</span></div>
  </section>;
}
