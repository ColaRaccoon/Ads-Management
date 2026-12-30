import { input, invalid } from "./query";

type Fields = Record<string, unknown>;
export type TabletRow = { order: Fields; productOrder: Fields };

const amounts = ["totalPaymentAmount", "totalProductAmount", "productPrice", "deliveryFeeAmount",
  "shippingFeeAmount", "paymentCommission", "knowledgeShoppingSellingInterlockCommission",
  "saleCommission", "channelCommission"];
const names = ["productName", "productOption", "optionName", "optionValue"];
const codes = ["productId", "originProductNo", "optionCode", "optionManageCode", "packageNumber"];
const states = ["productOrderStatus", "claimStatus"];
const orderKeys = ["orderId", "orderDate", "paymentDate"];
const itemKeys = ["productOrderId", "quantity", ...amounts, ...names, ...codes, ...states];

function timestamp(v: unknown) {
  if (typeof v !== "string" ||
      !/^20\d{2}-\d\d-\d\dT(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,9})?(?:Z|[+-](?:0\d|1[0-4]):[0-5]\d)$/.test(v) ||
      !Number.isFinite(Date.parse(v)) || new Date(v.slice(0, 10)).toISOString().slice(0, 10) !== v.slice(0, 10))
    invalid();
  return Date.parse(v);
}

// Never accept raw Naver records, client-calculated profit, store IDs on rows,
// or customer names, addresses, contacts or delivery instructions.
export function tabletOrder(value: unknown, date: string): TabletRow {
  const { order, productOrder } = input(value, ["order", "productOrder"]);
  const header = input(order, orderKeys);
  const item = input(productOrder, itemKeys);
  for (const id of [header.orderId, item.productOrderId])
    if (typeof id !== "string" || !/^\d{1,40}$/.test(id)) invalid();
  const paid = timestamp(header.paymentDate);
  if (timestamp(header.orderDate) > paid ||
      new Date(paid + 9 * 3600000).toISOString().slice(0, 10) !== date) invalid();

  if (typeof item.quantity !== "number" || !Number.isSafeInteger(item.quantity) ||
      item.quantity < 1 || item.quantity > 1_000_000 ||
      typeof item.totalPaymentAmount !== "number" || item.totalPaymentAmount < 0) invalid();
  for (const key of amounts) {
    const n = item[key];
    if (n !== undefined && (typeof n !== "number" || !Number.isSafeInteger(n) || Math.abs(n) > 1_000_000_000)) invalid();
  }
  for (const key of states) {
    const status = item[key];
    if (key === "claimStatus" && status === undefined) continue;
    if (typeof status !== "string" || !/^[A-Z_]{1,64}$/.test(status)) invalid();
  }
  for (const key of [...names, ...codes]) {
    const s = item[key];
    if (s !== undefined && (typeof s !== "string" || s.length > (names.includes(key) ? 500 : 150) ||
        /[\u0000-\u001f\u007f]/.test(s))) invalid();
  }
  return { order: header, productOrder: item };
}
