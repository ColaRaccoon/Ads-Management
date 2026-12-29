import test from "node:test";
import assert from "node:assert/strict";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { PromotionForm, promotionVat } from "../apps/web/src/app/mappings/promotion-form";
import { visibleBusinessMutations } from "../apps/web/src/lib/mutation-inventory";

const products = [
  { id: "a", name: "플로우라이트", code: "A" },
  { id: "b", name: "에어스텝퍼", code: "B" },
  { id: "set", name: "세트", code: "AB", promotionItems: [{ productId: "a" }, { productId: "b" }] }
];
const costs = products.slice(0, 2).map((item, index) => ({
  id: item.code, productId: item.id, effectiveFrom: "2026-12-01", salePriceKrw: 19000, vatKrw: 1900,
  productCostKrw: 5600, shippingKrw: 2500 + index * 500, extraCostKrw: 100
}));
const render = (selectedId: string, rows = costs) => renderToStaticMarkup(createElement(PromotionForm, {
  products, selectedId, costs: rows, today: "2026-12-29", busy: false, onSave: () => {}, onCancel: () => {}
}));

test("promotion form composes the Meta keyword, shows inherited costs, and excludes other promotions", () => {
  const html = render("set");
  assert.match(html, /플로우라이트\+에어스텝퍼/);
  assert.match(html, /원가 11,200원 · 묶음 배송비 3,000원 · 기타 200원/);
  assert.match(html, /name="cafe24ProductNo"/);
  assert.doesNotMatch(html, /<option value="set"/);
  assert.equal(promotionVat("29900"), "2,990원");
  assert.match(render("set", costs.slice(0, 1)), /type="submit" disabled/);
  assert.doesNotMatch(render("a"), /Meta 세트 키워드/);
});

test("promotion creation requires both management permissions", () => {
  const id = "product-settings.promotion-create";
  assert.ok(!visibleBusinessMutations(["products.manage"]).some(item => item.id === id));
  assert.ok(!visibleBusinessMutations(["mappings.manage"]).some(item => item.id === id));
  assert.ok(visibleBusinessMutations(["products.manage", "mappings.manage"]).some(item => item.id === id));
});
