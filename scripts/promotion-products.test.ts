import "reflect-metadata";
import assert from "node:assert/strict";
import test from "node:test";
import { validateSync } from "class-validator";
import { Prisma, type ProductCostRule } from "@prisma/client";
import { REQUIRED_PERMISSIONS } from "../apps/api/src/auth/route-decorators";
import { ProductsController } from "../apps/api/src/products/products.controller";
import { CreatePromotionDto } from "../apps/api/src/products/dto/product-transport.dto";
import { assertPromotionFields, promotionTimeline } from "../apps/api/src/products/promotion-costs";
import { AdsetProductMatcher } from "../apps/api/src/domain/matching";
import { Cafe24ProductMatcher, type Cafe24RuleInput } from "../apps/api/src/domain/cafe24-matcher";

const day = (date: number) => new Date(Date.UTC(2026, 11, date));
const amount = (n: number) => new Prisma.Decimal(n);
function cost(start: number, end: number | null, price: number, item = 0, shipping = 0): ProductCostRule {
  return { id: String(start), productId: "p", effectiveFrom: day(start), effectiveTo: end ? day(end) : null,
    salePriceKrw: amount(price), vatKrw: amount(price / 10), productCostKrw: amount(item), shippingKrw: amount(shipping),
    extraCostKrw: amount(100), fxRateKrwPerUsd: amount(1390), createdAt: day(1), updatedAt: day(1), note: null, isInherited: false };
}

test("only product and mapping managers can create promotions with distinct products, one number and a positive KRW price", () => {
  assert.deepEqual(Reflect.getMetadata(REQUIRED_PERMISSIONS, ProductsController.prototype.createPromotion), ["products.manage", "mappings.manage"]);
  const id = "660e9f4d-f1bf-4569-b98d-397f23d3846c";
  const body = { productIds: [id], code: "SPECIAL", name: "세트", salePriceKrw: 29900, effectiveFrom: "2026-12-01", cafe24ProductNo: "007" };
  const errors = (changes: object) => validateSync(Object.assign(new CreatePromotionDto(), body, changes), {
    whitelist: true, forbidNonWhitelisted: true
  });
  assert.equal(errors({}).length, 0);
  for (const bad of [{ productIds: [] }, { productIds: [id, id.toUpperCase()] }, { productIds: ["bad"] },
    { salePriceKrw: 0 }, { salePriceKrw: 1.5 }, { shippingKrw: 3 }, { cafe24ProductNo: "7,8" }, { cafe24ProductNo: "" }]) {
    assert.ok(errors(bad).length > 0);
  }
});

test("a set follows every component's cost dates while keeping its own price and VAT", () => {
  const bases = [[cost(1, 4, 20000, 4000, 1500), cost(5, null, 22000, 4300, 3500)], [cost(1, null, 18000, 5000, 3000)]];
  const prices = [cost(2, 2, 29000), { ...cost(3, 5, 29000), isInherited: true }, cost(6, null, 26555)];
  const rows = promotionTimeline(bases, prices);
  assert.deepEqual(rows.map(r => [r.effectiveFrom.getUTCDate(), r.effectiveTo?.getUTCDate(), +r.salePriceKrw,
    +r.vatKrw, +r.productCostKrw, +r.shippingKrw, +r.extraCostKrw, r.isInherited]), [
    [2, 4, 29000, 2900, 9000, 3000, 200, false],
    [5, 5, 29000, 2900, 9300, 3500, 200, true],
    [6, undefined, 26555, 2655.5, 9300, 3500, 200, false]
  ]);
  assert.throws(() => promotionTimeline([[]], prices), /원가/);
  assert.throws(() => assertPromotionFields({ productCostKrw: 1 }), /기준 제품/);
  assert.throws(() => assertPromotionFields({ shippingKrw: 1 }), /기준 제품/);
  assert.throws(() => assertPromotionFields({ salePriceKrw: 0 }), /판매가/);
});

test("Meta recognizes a plus-joined set in any order without claiming single ads or overriding manual decisions", () => {
  const promo = { id: "r", productId: "set", isPromotionSet: true, priority: -2,
    matchType: "CONTAINS" as const, pattern: "플로우라이트+에어스텝퍼", validFrom: "2026-12-05" };
  const single = { ...promo, id: "r2", priority: 5, isPromotionSet: false, productId: "single", pattern: "플로우라이트" };
  const matcher = new AdsetProductMatcher();
  const match = (name: string) => matcher.match(name, "2026-12-05", [], [single, promo]).productId;
  assert.equal(match("특가_플로우라이트+에어스텝퍼_영상"), "set");
  assert.equal(match("에어스텝퍼 + 플로우라이트"), "set");
  assert.equal(match("플로우라이트"), "single");
  assert.equal(match("플로우라이트 에어스텝퍼"), "single");
  assert.equal(match("에어스텝퍼"), null);
  assert.equal(matcher.match(promo.pattern, "2026-12-04", [], [promo]).productId, null);
  assert.equal(matcher.match(promo.pattern, "2026-12-05", [{ productId: "manual", effectiveFrom: "2026-12-01" }], [promo]).productId, "manual");
  assert.equal(matcher.match("B + C + A", "2026-12-05", [], [{ ...promo, pattern: "A+B+C" }]).productId, "set");
  assert.equal(matcher.match("B+A", "2026-12-05", [], [{ ...single, pattern: "A+B" }]).productId, null);
});

test("Cafe24 promotion numbers take precedence on the exact string only, respecting activity and start dates", () => {
  const promo: Cafe24RuleInput = { id: "promo", productId: "set", productNumbers: ["0042"], matchTarget: "PROMOTION_NUMBER",
    productNameAliases: [], optionIncludeKeywords: [], optionExcludeKeywords: [], priority: 100, validFrom: day(5) };
  const base = { ...promo, id: "base", productId: "single", matchTarget: "SEPARATE", priority: 1,
    productNumbers: [], productNameAliases: ["특가"], validFrom: day(1) };
  const match = (productNo: string, date = 5, rules = [base, promo], name = "세트 특가") =>
    new Cafe24ProductMatcher().match({ productNo, productName: name, orderDate: day(date), optionName: "", optionValue: "" }, rules);
  assert.equal(match("0042").productId, "set");
  assert.equal(match("0042.0", 5, [promo], "다른 이름").productId, "set");
  for (const number of ["", "42", "00421", "0042,0043"]) assert.equal(match(number).productId, "single");
  assert.equal(match("0042", 4).productId, "single");
  assert.equal(match("0042", 5, [{ ...promo, isActive: false }]).productId, null);
  assert.equal(match("0042", 5, [base, { ...base, id: "other" }]).reason, "AMBIGUOUS_MATCH");
});
