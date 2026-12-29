import test from "node:test";
import assert from "node:assert/strict";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { PromotionForm, promotionVat } from "../apps/web/src/app/mappings/promotion-form";
import { visibleBusinessMutations } from "../apps/web/src/lib/mutation-inventory";

const products = [
  { id: "a", name: "플로우라이트", code: "A" },
  { id: "hidden", name: "판매 중지 제품", code: "H", isActive: false },
  { id: "b", name: "에어스텝퍼", code: "B" },
  { id: "set", name: "세트", code: "AB", promotionItems: [{ productId: "a" }, { productId: "b" }] }
];
const costs = products.filter(item => item.id === "a" || item.id === "b").map((item, index) => ({
  id: item.code, productId: item.id, effectiveFrom: "2026-12-01", salePriceKrw: 19000, vatKrw: 1900,
  productCostKrw: 5600, shippingKrw: 2500 + index * 500, extraCostKrw: 100
}));
test("new promotions start empty and show individual active products as sorted name-only toggles", () => {
  const html = renderToStaticMarkup(createElement(PromotionForm, {
    products, costs, today: "2026-12-29", busy: false, onSave: () => {}, onCancel: () => {}
  }));
  assert.match(html, /role="group" aria-label="구성 제품"/);
  assert.match(html, /0 \/ 2개 선택/);
  assert.deepEqual([...html.matchAll(/<button [^>]*aria-pressed="false"[^>]*>([^<]+)<\/button>/g)].map(m => m[1]),
    ["에어스텝퍼", "플로우라이트"]);
  assert.doesNotMatch(html, /<select|aria-pressed="true"|판매 중지 제품|플로우라이트\+에어스텝퍼/);
  assert.match(html, /type="submit" disabled/);
  assert.match(html, /내부 제품 코드/);
  assert.match(html, /name="cafe24ProductNo"/);
  assert.equal(promotionVat("29900"), "2,990원");
});

test("promotion creation requires both management permissions", () => {
  const id = "product-settings.promotion-create";
  assert.ok(!visibleBusinessMutations(["products.manage"]).some(item => item.id === id));
  assert.ok(!visibleBusinessMutations(["mappings.manage"]).some(item => item.id === id));
  assert.ok(visibleBusinessMutations(["products.manage", "mappings.manage"]).some(item => item.id === id));
});
