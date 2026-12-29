import { BadRequestException } from "@nestjs/common";
import { Prisma, ProductCostRule } from "@prisma/client";
import { dateValuesDiffer, findEffectiveRuleForDate, previousUtcDate } from "../domain/effective-rule";

const inheritedFields = ["productCostKrw", "shippingKrw", "extraCostKrw", "fxRateKrwPerUsd"] as const;

export function assertPromotionFields(body: Record<string, unknown>) {
  if (inheritedFields.some(key => body[key] !== undefined)) {
    throw new BadRequestException("프로모션의 원가와 배송비 등은 기준 제품에서 변경해 주세요.");
  }
  if (body.salePriceKrw !== undefined && (!Number.isSafeInteger(Number(body.salePriceKrw)) || Number(body.salePriceKrw) < 1)) {
    throw new BadRequestException("프로모션 판매가는 1원 이상의 정수로 입력해 주세요.");
  }
}

export function promotionAmounts(histories: ProductCostRule[][], date: Date, salePriceKrw: Prisma.Decimal) {
  const items = histories.map(history => findEffectiveRuleForDate(history, date));
  if (!items.length || !items.every((item): item is ProductCostRule => item !== null)) {
    throw new BadRequestException("모든 구성 제품에 적용일 기준 원가가 필요합니다.");
  }
  return {
    salePriceKrw, vatKrw: salePriceKrw.mul(0.1),
    productCostKrw: Prisma.Decimal.sum(...items.map(item => item.productCostKrw)),
    shippingKrw: Prisma.Decimal.max(...items.map(item => item.shippingKrw)),
    extraCostKrw: Prisma.Decimal.sum(...items.map(item => item.extraCostKrw)),
    fxRateKrwPerUsd: items[0].fxRateKrwPerUsd
  };
}

// Keep explicit price dates stable. Only the intervening cost changes belong to the base product.
export function promotionTimeline(histories: ProductCostRule[][], current: ProductCostRule[]) {
  const prices = current.filter(rule => !rule.isInherited).sort((a, b) => +a.effectiveFrom - +b.effectiveFrom);
  if (!prices.length) throw new BadRequestException("프로모션 판매가 이력이 없습니다.");
  const dates = new Set(prices.map(rule => +rule.effectiveFrom));
  for (const base of histories) for (const rule of base) {
    if (rule.effectiveFrom <= prices[0].effectiveFrom) continue;
    const previous = findEffectiveRuleForDate(base, previousUtcDate(rule.effectiveFrom));
    if (!previous || inheritedFields.some(key => !rule[key].equals(previous[key]))) dates.add(+rule.effectiveFrom);
  }
  const starts = [...dates].sort((a, b) => a - b).map(time => new Date(time));
  let index = 0;
  return starts.map((effectiveFrom, i) => {
    while (prices[index + 1]?.effectiveFrom <= effectiveFrom) index++;
    const price = prices[index];
    return {
      effectiveFrom, effectiveTo: starts[i + 1] ? previousUtcDate(starts[i + 1]) : null,
      isInherited: +price.effectiveFrom !== +effectiveFrom, note: price.note,
      ...promotionAmounts(histories, effectiveFrom, price.salePriceKrw)
    };
  });
}

// Reports all read product_cost_rules. Refresh those rows in the same locked transaction as the change.
export async function syncPromotionCosts(tx: Prisma.TransactionClient, changedProductId: string, isPromotion: boolean) {
  const promotions = await tx.product.findMany({
    where: {
      isActive: true,
      ...(isPromotion ? { id: changedProductId } : { promotionItems: { some: { productId: changedProductId } } })
    },
    select: {
      id: true, costRules: true, promotionItems: {
        orderBy: { position: "asc" }, select: { product: { select: { costRules: true } } }
      }
    }
  });
  for (const product of promotions) {
    const histories = product.promotionItems.map(item => item.product.costRules);
    const pending = new Map(product.costRules.map(rule => [+rule.effectiveFrom, rule]));
    for (const data of promotionTimeline(histories, product.costRules)) {
      const existing = pending.get(+data.effectiveFrom);
      pending.delete(+data.effectiveFrom);
      if (!existing) {
        await tx.productCostRule.create({ data: { ...data, productId: product.id } });
      } else if (dateValuesDiffer(existing.effectiveTo, data.effectiveTo) || existing.note !== data.note ||
          !existing.salePriceKrw.equals(data.salePriceKrw) || !existing.vatKrw.equals(data.vatKrw) ||
          inheritedFields.some(key => !existing[key].equals(data[key]))) {
        await tx.productCostRule.update({ where: { id: existing.id }, data });
      }
    }
    if (pending.size) await tx.productCostRule.deleteMany({
      where: { productId: product.id, isInherited: true, id: { in: [...pending.values()].map(rule => rule.id) } }
    });
  }
}
