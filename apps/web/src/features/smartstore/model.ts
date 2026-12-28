import { useQuery } from "@tanstack/react-query";
import { apiRequest } from "@/lib/api";
import { koreaYesterdayDateInput } from "@/lib/korea-date";
import { api, type Capabilities } from "./access";

export type Store = { id: string; name: string; isActive: boolean };
export type Unit = { id: string; displayName: string; isActive: boolean; isGroup: boolean; isStoreLevel: boolean; parentSalesUnitId: string | null };
export type Scope = { userId: string; store: Store; dateFrom: string; dateTo: string; flags: Capabilities };
export type Page<T> = { items: T[]; total: number; page: number; pageSize: number };
export type Order = {
  id: string; paymentDate: string; rawProductName: string; rawOptionInfo: string | null;
  quantity: number; productPaymentAmount: number; saleStatus: string; canonicalSalesUnitId: string | null;
};
export type MappingKind = "orders" | "ads" | "rules";
export type Mapping = {
  id: string; name: string; option: string | null; usageCount: number; totalCost: number | null;
  canonicalSalesUnitId: string | null; mappingStatus: string; mappingReason: string | null;
  isEnabled: boolean; version: string;
};
export type Upload = {
  uploadId: string; reportDate: string; uploadStatus: string; isActive: boolean; originalFileName: string; createdAt: string;
};

export function validDate(date: string) {
  return /^20\d{2}-\d{2}-\d{2}$/.test(date) && Number.isFinite(Date.parse(date)) && new Date(date).toISOString().slice(0, 10) === date;
}

export function filters(params: Pick<URLSearchParams, "get">, stores: Store[]) {
  const id = params.get("storeId");
  const store = id === null ? stores.find(item => item.isActive) ?? stores[0] : stores.find(item => item.id === id);
  const dateTo = params.get("dateTo") ?? koreaYesterdayDateInput();
  const dateFrom = params.get("dateFrom") ?? dateTo;
  return { store, dateFrom, dateTo };
}

export function scopeParams(scope: Scope) {
  return new URLSearchParams({ storeId: scope.store.id, dateFrom: scope.dateFrom, dateTo: scope.dateTo });
}

export function smartstoreKey(userId: string, path?: string) {
  const base = ["smartstore", userId, "data"];
  return path ? [...base, path] : base;
}

export function useRead<T>(userId: string, path: string, enabled = true) {
  return useQuery({
    queryKey: smartstoreKey(userId, path),
    queryFn: ({ signal }) => apiRequest<T>(api + path, { cache: "no-store", signal }),
    enabled, retry: false, refetchOnWindowFocus: false
  });
}

export function useUnits(scope: Scope) {
  return useRead<{ items: Unit[] }>(scope.userId, "/sales-units?" + new URLSearchParams({ storeId: scope.store.id }));
}

export function labelForUnit(units: Unit[] | undefined, id: string | null) {
  return id ? units?.find(unit => unit.id === id)?.displayName ?? "등록 정보 없음" : "미매핑";
}

export function kst(iso?: string | null) {
  return !iso || !Number.isFinite(Date.parse(iso)) ? "확인 전" :
    new Date(iso).toLocaleString("ko-KR", { timeZone: "Asia/Seoul", dateStyle: "short", timeStyle: "short", hour12: false });
}

export function validRange(from: string, to: string) {
  return validDate(from) && validDate(to) && from <= to && Date.parse(to) - Date.parse(from) <= 92 * 86_400_000;
}
