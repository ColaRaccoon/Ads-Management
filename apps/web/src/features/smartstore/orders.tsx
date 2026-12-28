import { useState } from "react";
import { useCan } from "@/features/auth/use-auth";
import { Sync } from "./sync";
import { DataTable } from "@/components/data-table";
import { formatKrw, formatNumber } from "@/lib/format";
import { labelForUnit, type Order, type Page, type Scope, scopeParams, useRead, useUnits } from "./model";
import { Pages, Read, Search } from "./shared";

const statuses: Record<string, string> = {
  SALE: "판매", CANCELED: "취소", CANCEL_REQUESTED: "취소 요청", RETURNED: "반품", EXCHANGED: "교환", UNKNOWN: "확인 필요"
};

export function Orders({ scope }: { scope: Scope }) {
  const canRun = useCan("operations.run");
  const [page, changePage] = useState(1);
  const [q, setQ] = useState("");
  const params = scopeParams(scope);
  params.set("page", String(page));
  if (q) params.set("q", q);
  const orders = useRead<Page<Order>>(scope.userId, "/orders?" + params);
  const units = useUnits(scope);
  return <>
    <Sync scope={scope} canRun={scope.flags.sync && canRun} />
    <article className="panel">
      <div className="ss-heading"><h2>결제일별 주문 내역</h2>
        <Search query={q} label="상품명 또는 옵션" onSearch={value => { changePage(1); setQ(value); }} />
      </div>
      {units.isError && <p className="ss-warning" role="alert">판매단위 이름을 불러오지 못했습니다.</p>}
      <Read query={orders}>{data => <>
        <DataTable rows={data.items} getRowKey={item => item.id} empty="해당 기간과 조건에 맞는 주문이 없습니다." columns={[
          { key: "date", header: "결제일", render: item => item.paymentDate },
          { key: "product", header: "상품 / 옵션", render: item => <div className="ss-name">{item.rawProductName}<small>{item.rawOptionInfo}</small></div> },
          { key: "state", header: "상태", render: item => statuses[item.saleStatus] ?? "확인 필요" },
          { key: "quantity", header: "수량", render: item => formatNumber(item.quantity) },
          { key: "sales", header: "상품 결제액", render: item => formatKrw(item.productPaymentAmount) },
          { key: "unit", header: "판매단위", render: item => <div className="ss-name">{labelForUnit(units.data?.items, item.canonicalSalesUnitId)}</div> }
        ]} />
        <Pages data={data} change={changePage} />
      </>}</Read>
    </article>
  </>;
}
