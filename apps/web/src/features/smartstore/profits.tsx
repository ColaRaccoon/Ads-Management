import { useEffect, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useCan } from "@/features/auth/use-auth";
import { apiErrorMessage, apiRequest } from "@/lib/api";
import { api } from "./access";
import { DataTable } from "@/components/data-table";
import { formatKrw, formatNumber } from "@/lib/format";
import { kst, type Order, type Scope, scopeParams, smartstoreKey, useRead, validDate } from "./model";
import { Read, Search } from "./shared";
import { DailyPurchase } from "./daily-purchase";

type Profit = {
  date: string; totalProductRevenue: number; totalAdCost: number; estimatedNetProfit: number | null;
  profitStatus: "COMPLETE" | "INCOMPLETE_COST";
};
type Summary = Profit & {
  totalVatAdjustedRevenue: number; roughProfit: number; estimatedDeliveryBaseCost: number; customerPaidDeliveryFee: number;
  totalVatAmount: number; deliveryMargin: number; fakePurchaseAmount: number; excludedIntentionalUnmappedAdCost: number;
};
type Row = Profit & {
  canonicalSalesUnitId: string; displayName: string; totalQuantity: number; totalUnitCost: number;
  totalFeeCost: number; totalOtherCost: number; vatAmount: number; childRows?: Row[];
  isStoreLevel?: boolean; isGroup?: boolean;
};
type Report = {
  summaries: Summary[]; items: Row[]; missingDates: string[]; latestAt: string | null;
  unmapped: { orderCount: number; orderAmount: number; adCount: number; adAmount: number };
};
type Detail = {
  orders: Order[]; ads: { id: string; campaignName: string; totalCost: number }[];
  fees: { paymentCommission: number; knowledgeShoppingSellingInterlockCommission: number;
    saleCommission: number; channelCommission: number; fallbackAmount: number };
};

export function totalProfit(summaries: Summary[], missingDates: string[]) {
  if (missingDates.length || !summaries.length || summaries.some(day => day.profitStatus !== "COMPLETE" ||
    day.estimatedNetProfit == null || !Number.isFinite(day.fakePurchaseAmount))) return null;
  // Native store summaries already include ads, fees, VAT and delivery. Deduct fake purchases once.
  return summaries.reduce((sum, day) => sum + (day.estimatedNetProfit! - day.fakePurchaseAmount), 0);
}

function pct(net: number | null, revenue: number) {
  return net == null || revenue <= 0 ? "—" : formatNumber(net / revenue * 100, 1) + "%";
}

const key = (row: Row) => row.date + ":" + row.canonicalSalesUnitId;
type Metric = [string, number | string | null];
function Metrics({ entries }: { entries: Metric[] }) {
  return <dl className="ss-metrics">{entries.map(([title, value]) => <div key={title}>
    <dt>{title}</dt><dd className={typeof value === "number" && value < 0 ? "ss-negative" : ""}>
      {typeof value === "string" ? value : value == null ? "확인 필요" : formatKrw(value)}
    </dd>
  </div>)}</dl>;
}

export function Profits({ scope }: { scope: Scope }) {
  const query = useRead<Report>(scope.userId, "/profits?" + scopeParams(scope));
  const canRun = useCan("operations.run");
  const canEdit = useCan("products.manage");
  return <>
    {scope.flags.fakePurchase && <DailyPurchase scope={scope} writable={canEdit && scope.store.isActive} />}
    {scope.flags.recalculate === true && canRun && scope.store.isActive &&
      <Recalculate scope={scope} missingDates={query.data?.missingDates ?? []} />}
    <Read query={query}>{report => <ReportView report={report} scope={scope} />}</Read>
  </>;
}

function Recalculate({ scope, missingDates }: { scope: Scope; missingDates: string[] }) {
  const client = useQueryClient();
  const [date, setDate] = useState(scope.dateTo);
  const [notice, setNotice] = useState<{ message: string; error: boolean }>();
  const [busy, setBusy] = useState(false);
  const lock = useRef(false);
  const valid = validDate(date) && date >= scope.dateFrom && date <= scope.dateTo;

  async function submit() {
    if (!valid || lock.current || !window.confirm(scope.store.name + "의 " + date + " 순익만 다시 계산할까요?")) return;
    lock.current = true;
    setBusy(true);
    setNotice(undefined);
    try {
      const result = await apiRequest<{ success: boolean }>(api + "/profits/recalculate", {
        method: "POST", body: { storeId: scope.store.id, date }
      });
      if (result?.success !== true) throw new Error("Unconfirmed calculation");
      setNotice({ message: date + " 순익을 다시 계산했습니다.", error: false });
    } catch (err) {
      setNotice({ message: apiErrorMessage(err, "계산 결과를 확인하지 못했습니다. 최근 계산 시각과 누락 날짜를 확인해 주세요."), error: true });
    } finally {
      try { await client.invalidateQueries({ queryKey: smartstoreKey(scope.userId) }); }
      finally { lock.current = false; setBusy(false); }
    }
  }

  return <article className="panel">
    <div className="ss-toolbar">
      <label>재계산할 하루<input className="input" type="date" disabled={busy} value={date}
        min={scope.dateFrom} max={scope.dateTo} onChange={e => { setDate(e.target.value); setNotice(undefined); }} /></label>
      {missingDates.length > 0 && <label>누락 날짜 선택
        <select className="select" disabled={busy} value={missingDates.includes(date) ? date : ""}
          onChange={e => { setDate(e.target.value); setNotice(undefined); }}>
          <option disabled value="">날짜 선택</option>
          {missingDates.map(day => <option key={day}>{day}</option>)}
        </select>
      </label>}
      <button className="button" disabled={!valid || busy} onClick={() => void submit()}>순익 다시 계산</button>
    </div>
    <p className="muted">조회 기간 중 하루를 선택하세요. 주문과 광고를 다시 가져오지 않고 저장된 자료로 순익만 갱신합니다.</p>
    {busy && <p role="status">순익을 다시 계산하고 있습니다…</p>}
    {notice && <p className={notice.error ? "ss-warning" : ""} role={notice.error ? "alert" : "status"}>{notice.message}</p>}
  </article>;
}

export function ReportView({ report, scope }: { report: Report; scope: Scope }) {
  const { summaries, missingDates, items, unmapped } = report;
  const [selected, select] = useState("");
  const [search, setSearch] = useState("");
  const rows = items.filter(row => row.displayName.toLowerCase().includes(search.toLowerCase()) ||
    row.childRows?.some(child => child.displayName.toLowerCase().includes(search.toLowerCase())));
  const active = rows.find(row => key(row) === selected);
  const net = totalProfit(summaries, missingDates);
  const finalDay = summaries.find(day => day.date === scope.dateTo);
  const sum = (field: "totalProductRevenue" | "totalAdCost" | "totalVatAmount" | "deliveryMargin" |
      "fakePurchaseAmount" | "excludedIntentionalUnmappedAdCost") =>
    summaries.reduce((value, day) => value + day[field], 0);
  const revenue = sum("totalProductRevenue");
  return <>
    {missingDates.length > 0 && <div className="ss-notice ss-warning" role="alert">
      {missingDates.length}일의 집계를 확인할 수 없습니다. 해당 날짜를 제외하고 전체 기간 순익은 보류합니다.
      <details><summary>누락 날짜 보기</summary>{missingDates.join(", ")}</details>
    </div>}
    {summaries.some(day => day.profitStatus !== "COMPLETE") &&
      <p className="ss-notice ss-warning" role="alert">원가나 수수료가 누락된 상품이 있어 전체 순익을 표시할 수 없습니다.</p>}
    {summaries.length > 0 && <article className="panel ss-total">
      <div className="ss-heading"><h2>{missingDates.length ? "집계된 날짜의 부분 합계" : "기간 합계"}</h2>
        <span>최근 계산 {kst(report.latestAt)} (한국)</span>
      </div>
      <Metrics entries={[["추정 순익", net], ["순이익률", pct(net, revenue)], ["상품 매출", revenue],
        ["광고비", sum("totalAdCost")], ["부가세", sum("totalVatAmount")],
        ["배송 마진", sum("deliveryMargin")], ["가구매 차감액", sum("fakePurchaseAmount")]]} />
      {finalDay && <details>
        <summary>{scope.dateFrom === scope.dateTo ? "당일" : "종료일"} 상세 · {scope.dateTo}</summary>
        <Metrics entries={[["추정 순익", totalProfit([finalDay], [])], ["상품 매출", finalDay.totalProductRevenue],
          ["부가세 차감 매출", finalDay.totalVatAdjustedRevenue], ["광고비", finalDay.totalAdCost],
          ["대략 손익", finalDay.roughProfit], ["고객 부담 배송비", finalDay.customerPaidDeliveryFee],
          ["추정 배송 원가", finalDay.estimatedDeliveryBaseCost], ["배송 마진", finalDay.deliveryMargin],
          ["가구매 차감액", finalDay.fakePurchaseAmount]]} />
      </details>}
      <p className="muted">추정 순익에는 배송 마진과 가구매 차감액이 반영됩니다. 순이익률은 상품 매출 기준입니다.</p>
    </article>}
    {(unmapped.orderCount || unmapped.adCount || sum("excludedIntentionalUnmappedAdCost")) ?
      <div className="ss-notice ss-warning" role="status">
        미매핑·충돌로 제외한 주문 {unmapped.orderCount}건 ({formatKrw(unmapped.orderAmount)}) ·
        광고 {unmapped.adCount}건 ({formatKrw(unmapped.adAmount)}) · 의도적 제외 {formatKrw(sum("excludedIntentionalUnmappedAdCost"))}
      </div> : null}
    <div className={active ? "ss-split" : ""}>
      <article className="panel">
        <div className="ss-heading"><h2>일별 판매단위 손익</h2>
          <Search query={search} label="판매단위 검색" onSearch={value => { select(""); setSearch(value); }} />
        </div>
        <DataTable rows={rows} getRowKey={key} rowClassName={row => row === active ? "active" : ""}
          onRowClick={row => select(row === active ? "" : key(row))}
          empty="해당 조건에 표시할 판매단위가 없습니다." columns={[
            { key: "name", header: "판매단위 / 결제일", render: row => <div className="ss-name">{row.displayName}<small>{row.date}</small></div> },
            { key: "profit", header: "추정 순익", render: row => row.isStoreLevel ? "—" :
              <strong className={(row.estimatedNetProfit ?? 0) < 0 ? "ss-negative" : ""}>{row.estimatedNetProfit == null ? "비용 미완료" : formatKrw(row.estimatedNetProfit)}</strong> },
            { key: "pct", header: "순이익률", render: row => pct(row.estimatedNetProfit, row.totalProductRevenue) },
            { key: "qty", header: "수량", render: row => formatNumber(row.totalQuantity) },
            { key: "price", header: "평균 판매가", render: row => !row.isGroup && !row.isStoreLevel && row.totalQuantity > 0 ?
              formatKrw(row.totalProductRevenue / row.totalQuantity) : "—" },
            { key: "revenue", header: "상품 매출", render: row => formatKrw(row.totalProductRevenue) },
            { key: "ads", header: "광고비", render: row => formatKrw(row.totalAdCost) },
            { key: "cost", header: "원가", render: row => formatKrw(row.totalUnitCost) },
            { key: "fee", header: "수수료", render: row => formatKrw(row.totalFeeCost) },
            { key: "vat", header: "부가세", render: row => formatKrw(row.vatAmount) },
            { key: "other", header: "기타 비용", render: row => formatKrw(row.totalOtherCost) }
          ]} />
        <p className="muted">행을 선택하면 상세 내역을 볼 수 있습니다. 판매단위 검색은 기간 합계에 영향을 주지 않습니다.</p>
      </article>
      {active && <ProfitDetail key={key(active)} scope={scope} row={active} close={() => select("")} />}
    </div>
  </>;
}

function ProfitDetail({ scope, row, close }: { scope: Scope; row: Row; close: () => void }) {
  const detail = useRef<HTMLElement>(null);
  useEffect(() => {
    detail.current?.scrollIntoView({ block: "nearest" });
  }, []);
  const [unitId, setUnitId] = useState(row.canonicalSalesUnitId);
  const units = [row, ...row.childRows ?? []];
  const current = units.find(unit => unit.canonicalSalesUnitId === unitId) ?? row;
  const query = useRead<Detail>(scope.userId, "/profits/" + encodeURIComponent(current.canonicalSalesUnitId) +
    "?" + new URLSearchParams({ storeId: scope.store.id, date: row.date }));
  return <aside ref={detail} className="panel ss-detail" aria-label="판매단위 상세">
    <header className="ss-heading"><h2>{row.displayName} · {row.date}</h2>
      <button type="button" className="button" onClick={close}>닫기</button>
    </header>
    {units.length > 1 && <label>그룹·개별 상품<select className="select" value={current.canonicalSalesUnitId}
      onChange={event => setUnitId(event.target.value)}>{units.map(unit =>
        <option key={unit.canonicalSalesUnitId} value={unit.canonicalSalesUnitId}>{unit.displayName}</option>)}</select></label>}
    <Metrics entries={[["매출", current.totalProductRevenue], ["원가", current.totalUnitCost], ["수수료", current.totalFeeCost],
      ["광고비", current.totalAdCost], ["부가세", current.vatAmount], ["기타 비용", current.totalOtherCost]]} />
    <Read query={query}>{({ orders, ads, fees }) => <>
      {current.isGroup && <p className="muted">그룹에는 합산 금액이 표시됩니다. 개별 주문·수수료는 위에서 상품을 선택하세요.</p>}
      {!current.isGroup && <>
        <h3>수수료 내역</h3>
        <Metrics entries={[["결제", fees.paymentCommission], ["쇼핑 연동", fees.knowledgeShoppingSellingInterlockCommission],
          ["판매", fees.saleCommission], ["채널", fees.channelCommission], ["설정 요율 적용", fees.fallbackAmount]]} />
        <h3>판매 주문 {orders.length}건</h3>
        {orders.map(order => <p className="ss-line" key={order.id}><span>{order.rawProductName} {order.rawOptionInfo} × {order.quantity}</span>
          <b>{formatKrw(order.productPaymentAmount)}</b></p>)}
      </>}
      <h3>직접 연결 광고 {ads.length}건</h3>
      {ads.map(ad => <p key={ad.id} className="ss-line"><span>{ad.campaignName}</span><b>{formatKrw(ad.totalCost)}</b></p>)}
    </>}</Read>
  </aside>;
}
