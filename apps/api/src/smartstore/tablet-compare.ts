import type { SmartstoreReader } from "./connection";
import { saleStatusFromNaverState } from "./domain/naver-commerce.service";
import { invalid } from "./query";
import type { TabletRow } from "./tablet-orders";

const fees = ["paymentCommission", "knowledgeShoppingSellingInterlockCommission",
  "saleCommission", "channelCommission"] as const;
type RecordFields = Record<string, unknown>;
type Line = {
  id: string; group: string; qty: number; amount: number; state: string; sale: string;
  delivery: number | null; fees: (number | null)[];
};
export const maxItems = 10000;
function integer(n: unknown): number {
  if (typeof n !== "number" || !Number.isSafeInteger(n) || Math.abs(n) > 1_000_000_000) invalid();
  return n;
}
function optional(n: unknown) { return n == null ? null : integer(n); }
function line(id: unknown, group: unknown, source: RecordFields, qty: unknown, amount: unknown, state: unknown, sale: unknown): Line {
  if (typeof id !== "string" || !id || typeof group !== "string" || !group ||
      typeof state !== "string" || typeof sale !== "string") invalid();
  return { id, group, qty: integer(qty), amount: integer(amount), state, sale,
    delivery: optional(source.deliveryFeeAmount ?? source.shippingFeeAmount),
    fees: fees.map(k => optional(source[k])) };
}
export function pcLine(s: RecordFields) {
  return line(s.externalProductOrderId, s.orderId, s, s.quantity, s.productPaymentAmount, s.orderStatus, s.saleStatus);
}
export function appLine({ order, productOrder: p }: TabletRow) {
  const status = p.productOrderStatus as string;
  const claim = p.claimStatus as string | undefined;
  return line(p.productOrderId, order.orderId, p, p.quantity, p.totalPaymentAmount, claim ?? status,
    saleStatusFromNaverState(status, claim ?? null));
}
export function totals(lines: Line[]) {
  const orders = new Set<string>();
  const sum = { orders: 0, items: lines.length, qty: 0, amount: 0, sales: 0, saleQty: 0, saleAmount: 0 };
  for (const l of lines) {
    orders.add(l.group);
    sum.qty += l.qty;
    sum.amount += l.amount;
    if (l.sale === "SALE") { sum.sales++; sum.saleQty += l.qty; sum.saleAmount += l.amount; }
  }
  sum.orders = orders.size;
  return sum;
}
// Only aggregate numbers cross the web boundary. Internal PC order keys
// and Naver order numbers are different identifiers for the same grouping.
export function compare(pc: Line[], app: Line[]) {
  const ref = new Map(pc.map(l => [l.id, l]));
  const seen = new Set<string>();
  const groups = new Map<string, string>(), reverse = new Map<string, string>();
  const diff = { pcOnly: 0, tabletOnly: 0, grouping: 0, quantity: 0, amount: 0, delivery: 0,
    commission: 0, state: 0, sale: 0, excluded: 0, restored: 0 };
  if (ref.size !== pc.length) invalid("PC 저장분에 중복 상품주문이 있습니다.");
  for (const item of app) {
    if (seen.has(item.id)) invalid();
    seen.add(item.id);
    const p = ref.get(item.id);
    if (!p) { diff.tabletOnly++; continue; }
    ref.delete(item.id);
    if ((groups.has(p.group) && groups.get(p.group) !== item.group) ||
        (reverse.has(item.group) && reverse.get(item.group) !== p.group)) diff.grouping++;
    groups.set(p.group, item.group);
    reverse.set(item.group, p.group);
    if (p.qty !== item.qty) diff.quantity++;
    if (p.amount !== item.amount) diff.amount++;
    if (p.delivery !== item.delivery) diff.delivery++;
    if (p.fees.some((n, i) => n !== item.fees[i])) diff.commission++;
    if (p.state !== item.state) diff.state++;
    if (p.sale !== item.sale) {
      diff.sale++;
      if (p.sale === "SALE") diff.excluded++;
      if (item.sale === "SALE") diff.restored++;
    }
  }
  diff.pcOnly = ref.size;
  return { pc: totals(pc), tablet: totals(app), diff };
}

export async function reference(reader: SmartstoreReader, date: string, targets: {storeId: string; channelNo: string}[]) {
  return reader.read(async client => {
    const result = [];
    for (const t of targets) {
      const store = await client.query(
        "SELECT payload->>'name' AS name FROM public.stores WHERE id=$1 AND payload->>'channelNo'=$2 " +
        "AND payload->>'isActive'='true' AND payload->>'platformType'='NAVER_SMARTSTORE'", [t.storeId, t.channelNo]);
      if (store.rowCount !== 1 || !store.rows[0]?.name) invalid("등록한 판매 채널과 스토어 설정을 확인해 주세요.");
      const rows = (await client.query(
        `SELECT payload->>'externalProductOrderId' AS "externalProductOrderId",payload->>'orderId' AS "orderId",
          payload->'quantity' AS quantity,payload->'productPaymentAmount' AS "productPaymentAmount",
          payload->'deliveryFeeAmount' AS "deliveryFeeAmount",payload->'paymentCommission' AS "paymentCommission",
          payload->'knowledgeShoppingSellingInterlockCommission' AS "knowledgeShoppingSellingInterlockCommission",
          payload->'saleCommission' AS "saleCommission",payload->'channelCommission' AS "channelCommission",
          payload->>'saleStatus' AS "saleStatus",payload->>'orderStatus' AS "orderStatus"
         FROM public.order_items WHERE payload->>'storeId'=$1 AND payload->>'paymentDate'=$2 LIMIT $3`,
        [t.storeId, date, maxItems + 1])).rows.map(pcLine);
      if (rows.length > maxItems || new Set(rows.map(l => l.id)).size !== rows.length)
        invalid("PC 저장 건수 또는 상품주문 중복을 확인해 주세요.");
      result.push({ ...t, name: String(store.rows[0].name), rows });
    }
    return result;
  });
}
