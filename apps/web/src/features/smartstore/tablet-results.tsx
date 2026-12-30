"use client";

import { useState } from "react";

type Totals = { orders: number; items: number; qty: number; amount: number; sales: number; saleQty: number; saleAmount: number };
type Difference = {
  pcOnly: number; tabletOnly: number; grouping: number; quantity: number; amount: number;
  delivery: number; commission: number; state: number; sale: number; excluded: number; restored: number;
};
type Result = { pc: Totals; tablet: Totals; diff: Difference };
type Status = { name: string; issued: boolean; received: number; baseline: Totals; report?: Result };
export type Preview = { date: string; complete: boolean; stores: Status[];
  saveState?: "pending" | "saving" | "saved" | "failed"; saved?: number; canSave?: boolean };

const n = (value: number) => value.toLocaleString("ko-KR");
const volume = (a: Totals) => `주문 ${n(a.orders)}건 · 상품주문 ${n(a.items)}건 · 수량 ${n(a.qty)}개 · 결제 ${n(a.amount)}원`;
const sold = (a: Totals) => `판매 ${n(a.sales)}건 · 판매수량 ${n(a.saleQty)}개 · 상품결제액 ${n(a.saleAmount)}원`;
function detail(d: Difference) {
  return [`PC에만 ${d.pcOnly}건 · 탭에만 ${d.tabletOnly}건 · 주문 묶음 차이 ${d.grouping}건`,
    `수량 차이 ${d.quantity}건 · 결제액 차이 ${d.amount}건 · 배송비 차이 ${d.delivery}건 · 수수료 차이 ${d.commission}건`,
    `주문 상태 변경 ${d.state}건 · 판매 구분 변경 ${d.sale}건 (판매 제외 ${d.excluded}건, 복귀 ${d.restored}건)`];
}
function matches(d: Difference) {
  return ![d.pcOnly, d.tabletOnly, d.grouping, d.quantity, d.amount, d.delivery, d.commission].some(Boolean);
}
export function comparisonText(p: Preview) {
  return [`${p.date} 한국시간 결제일 · ${p.saveState === "saved" ? "저장 완료 " + p.saved + "건" :
    p.saveState === "failed" ? "저장 결과 확인 필요" : p.saveState === "saving" ? "저장 중" : "조회 결과"} · ${p.complete ? "대조 완료" : "일부 미완료"}`,
    ...p.stores.flatMap(s => {
      const r = s.report;
      return r ? [s.name, "PC " + volume(r.pc), "탭 " + volume(r.tablet),
        "PC " + sold(r.pc), "탭 " + sold(r.tablet), ...detail(r.diff)] : [s.name + " 대조 미완료"];
    })].join("\n");
}
function Compared({ result: { pc, tablet: tab, diff: d } }: { result: Result }) {
  return <>
    <p><strong>{matches(d) ? "상품주문·수량·금액 일치" : "차이 확인 필요"}</strong>
      {d.state || d.sale ? " · 상태 변동 있음" : ""}</p>
    <p><b>PC</b>　{volume(pc)}<br />{sold(pc)}</p>
    <p><b>탭</b>　{volume(tab)}<br />{sold(tab)}</p>
    {detail(d).map(line => <p className="muted" key={line}>{line}</p>)}
  </>;
}
export function TabletResults({ preview, verified }: { preview: Preview; verified: boolean }) {
  const [copy, setCopy] = useState("");
  const done = preview.stores.some(s => s.report);
  return <>
    <div className="ss-notice" role="status"><b>{preview.date} 결제분 · {preview.complete ? "대조 완료" :
      verified ? "태블릿 조회 중" : "기기 응답 대기 중"}</b>
      {preview.saveState === "saved" ? <p><b>상품주문 {n(preview.saved ?? 0)}건 저장 완료</b> · 일별 손익 갱신 완료</p> :
       preview.saveState === "saving" ? <p>주문과 일별 손익을 저장 중입니다. 화면을 유지해 주세요.</p> :
       preview.saveState === "failed" ? <p role="alert">저장 결과를 확인하지 못했습니다. 주문 목록을 확인하고 다시 조회해 주세요.</p> :
       preview.saveState ? <p>{preview.complete && !preview.canSave ?
         "저장할 주문이 없거나 기존 주문과 맞지 않아 저장할 수 없습니다." :
         "웹에서 최종 저장을 눌러야 주문이 반영됩니다. 대조만 하려면 종료하세요."}</p> :
       <p>주문은 저장되지 않습니다. 앱의 최종 저장 안내는 건너뛰세요.</p>}
    </div>
    {preview.stores.map((store, index) => <section key={index} className="ss-editor">
      <h3>{store.name} · {store.report ? "조회 결과 수신" : store.issued ?
        (store.received ? `${n(store.received)}건 수신 중` : "인증 요청 전달 · 조회 결과 대기") : "대기 중"}</h3>
      {store.report ? <Compared result={store.report} /> : <p>PC 기준　{volume(store.baseline)}</p>}
    </section>)}
    {done && <div className="ss-toolbar">
      <button className="button" type="button" onClick={async () => {
        try { await navigator.clipboard.writeText(comparisonText(preview)); setCopy("집계 숫자와 스토어 이름을 복사했습니다."); }
        catch { setCopy("복사가 차단됐습니다. 화면의 합계만 확인해 주세요."); }
      }}>대조 결과 복사</button>
      <span role="status">{copy}</span>
    </div>}
    <p className="muted">PC 기준은 조회 승인 당시의 저장분입니다. 금액과 상태 차이는 양쪽에 있는 상품주문만 비교합니다. 결제액은 취소·반품 요청을 포함하며 배송비는 별도입니다.</p>
  </>;
}
