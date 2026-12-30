"use client";

import { useState } from "react";
import Link from "next/link";
import { usePathname, useSearchParams } from "next/navigation";
import { useQueryClient } from "@tanstack/react-query";
import { RefreshCw } from "lucide-react";
import { PermissionPage } from "@/components/permission-page";
import { useAuth } from "@/features/auth/use-auth";
import { koreaYesterdayDateInput } from "@/lib/korea-date";
import { tabs, type Tab, type Capabilities, useSmartstoreAccess } from "./access";
import { filters, scopeParams, type Scope, type Store, useRead, validRange } from "./model";
import { Read } from "./shared";
import { Orders } from "./orders";
import { TabletCheck } from "./tablet-check";
import { Mappings } from "./mappings";
import { Uploads } from "./uploads";
import { Profits } from "./profits";

export function SmartstorePage({ tab }: { tab: Tab }) {
  const { user } = useAuth();
  const { allowed, flags, access } = useSmartstoreAccess();
  if (!allowed || !user) return <section className="page"><p className="panel" role="alert">관리자만 스마트스토어를 사용할 수 있습니다.</p></section>;
  if (!flags) return <section className="page"><div className="panel" role="status">
    {access.isPending ? "스마트스토어 접근 권한을 확인하고 있습니다." :
      access.isError ? "스마트스토어 연결을 확인하지 못했습니다." : "스마트스토어 기능이 비활성화되어 있습니다."}
    {!access.isPending && <button className="button" onClick={() => void access.refetch()}>다시 확인</button>}
  </div></section>;
  return <PermissionPage permission="data.read">
    <Workspace key={user.id} userId={user.id} flags={flags} tab={tab} />
  </PermissionPage>;
}

function Workspace({ userId, flags, tab }: { userId: string; flags: Capabilities; tab: Tab }) {
  const search = useSearchParams();
  const stores = useRead<{ items: Store[] }>(userId, "/stores");
  const client = useQueryClient();
  const { store, dateFrom, dateTo } = filters(search, stores.data?.items ?? []);
  const scope = store && { store, dateFrom, dateTo, userId, flags };
  const View = { orders: Orders, mappings: Mappings, uploads: Uploads, profits: Profits }[tab];
  const rangeTab = tab === "profits" || tab === "orders";
  const scopeKey = scope && scopeParams(scope).toString();
  return <section className="page ss">
    <div className="ss-heading">
      <div><span>네이버 스마트스토어</span><h1>{tabs.find(([id]) => id === tab)?.[1]}</h1></div>
      <button type="button" className="button" onClick={() => void client.invalidateQueries({ queryKey: ["smartstore", userId] })}>
        <RefreshCw size={16} />새로고침
      </button>
    </div>
    <nav className="ss-tabs" aria-label="스마트스토어 업무">
      {tabs.map(([id, text]) => <Link key={id} href={"/smartstore/" + id + (scopeKey ? "?" + scopeKey : "")}
        aria-current={id === tab ? "page" : undefined}>{text}</Link>)}
    </nav>
    {tab === "orders" && flags.tabletCheck && <TabletCheck userId={userId} />}
    <Read query={stores}>{({ items }) => !items.length ? <p className="ss-notice">등록된 스토어가 없습니다.</p> :
      !scope || !validRange(dateFrom, dateTo) ?
        <p className="ss-notice ss-warning" role="alert">스토어나 조회 기간을 확인해 주세요. <Link className="button" href={"/smartstore/" + tab}>기본 조건으로 열기</Link></p> :
        <>
          <Filters key={scopeKey} scope={scope} stores={items} rangeTab={rangeTab} />
          <View key={scopeKey} scope={scope} />
        </>}
    </Read>
  </section>;
}

function Filters({ scope, stores, rangeTab }: { scope: Scope; stores: Store[]; rangeTab: boolean }) {
  const pathname = usePathname();
  const [from, setFrom] = useState(scope.dateFrom);
  const [to, setTo] = useState(scope.dateTo);
  const [error, setError] = useState("");
  function update(store: Store, dateFrom: string, dateTo: string) {
    if (!validRange(dateFrom, dateTo)) {
      setError("시작일과 종료일을 확인해 주세요. 최대 93일까지 조회할 수 있습니다.");
      return;
    }
    setError("");
    setFrom(dateFrom);
    setTo(dateTo);
    const search = scopeParams({ ...scope, store, dateFrom, dateTo });
    window.history.pushState(null, "", pathname + "?" + search);
  }
  return <form className="panel ss-toolbar" onSubmit={event => { event.preventDefault(); update(scope.store, from, to); }}>
    <label>스토어<select className="select" value={scope.store.id} onChange={event => {
      const store = stores.find(item => item.id === event.target.value);
      if (store) update(store, scope.dateFrom, scope.dateTo);
    }}>
      {stores.map(item => <option key={item.id} value={item.id}>{item.name}{!item.isActive ? " (비활성)" : ""}</option>)}
    </select></label>
    {rangeTab && <>
      <label>시작일<input className="input" type="date" required value={from} onChange={event => setFrom(event.target.value)} /></label>
      <label>종료일<input className="input" type="date" required value={to} onChange={event => setTo(event.target.value)} /></label>
      <button type="button" className="button" onClick={() => {
        const yesterday = koreaYesterdayDateInput(); update(scope.store, yesterday, yesterday);
      }}>어제</button>
      <button className="button primary">기간 적용</button>
      {error && <span role="alert" className="ss-warning">{error}</span>}
      {(from !== scope.dateFrom || to !== scope.dateTo) && <span className="ss-warning">현재 조회 기간 {scope.dateFrom} ~ {scope.dateTo}</span>}
    </>}
  </form>;
}
